import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'

import type { LoginCredentials } from '../types/index.ts'
import { setting } from '../decorators/index.ts'
import {
  AuthenticationError,
  AuthenticationThrottledError,
  RegistrySyncError,
} from '../errors/index.ts'
import { fireAndForget } from '../fire-and-forget.ts'
import {
  type HttpClient,
  type HttpError,
  type HttpResponse,
  isHttpError,
} from '../http/index.ts'
import { failureCauseChain } from '../observability/failure-log.ts'
import {
  FailureStreaks,
  failureReason,
} from '../observability/failure-streaks.ts'
import {
  type Redaction,
  APICallRequestData,
  APICallResponseData,
  baseRedaction,
  createAPICallErrorData,
  LifecycleEmitter,
  logFailure,
} from '../observability/index.ts'
import { pluralize } from '../observability/pluralize.ts'
import {
  type ResiliencePolicy,
  AuthRetryPolicy,
  CompositePolicy,
  DisposableTimeout,
  RateLimitGate,
  RateLimitPolicy,
  RetryGuard,
  TransientRetryPolicy,
} from '../resilience/index.ts'
import { Temporal } from '../temporal.ts'
import { MS_PER_MINUTE } from '../time-units.ts'
import type {
  LifecycleEvents,
  Logger,
  RequestLifecycleContext,
  SettingManager,
  SyncCallback,
} from './types.ts'
import { SyncManager } from './sync-manager.ts'

/**
 * How long a landed mutation parks the auto-sync tick: the upstream
 * applies a write asynchronously (a Classic unit keeps only the flagged
 * fields a few seconds later; a Gizwits device answers its control over
 * MQTT), so a refresh inside this window reads the device before the
 * write, and would carry the stale value into the registry.
 */
const SYNC_SETTLE_MS = 3000

// The registry cycle is one subject: the whole heartbeat, whatever the
// call inside it that failed.
const SYNC_CYCLE_SUBJECT = 'sync-cycle'

const requestSubject = (method: string, url: string): string =>
  `${method} ${url}`

// Cool-down between consecutive auth-retry consumptions on the same
// RetryGuard. Deliberately not configurable: adjusting it is more
// likely to mask bugs than reflect a real product need.
const DEFAULT_AUTH_RETRY_COOLDOWN_MS = 1000

// Automatic re-login backoff after a REJECTED sign-in: an upstream that
// throttles logins aggressively while staying generous with requests on
// an existing session turns a hammered login endpoint into a live
// lockout. Transport failures do not arm it — a failed AUTOMATIC resume
// arms its own one-minute retry instead (`RESUME_RETRY_AFTER_FAILURE_MS`);
// an explicit `authenticate()` — the user re-submitting
// credentials — bypasses the gate and resets it on success. The
// deadline persists through the SettingManager so host restarts respect
// it too — field diagnostics showed four rejected sign-ins within 70
// seconds across app restarts, each fresh instance re-attempting
// despite the announced pause.
const LOGIN_BACKOFF_FAILURE_MS = 900_000
const LOGIN_BACKOFF_THROTTLE_MS = 7_200_000

// A TRANSIENT resume failure — a transport blip, a server error the wire
// did not word as a refusal — says nothing about the pair, so it is
// retried instead of parked: a minute later, with automatic sign-ins
// gated until then, so a heartbeat that polls every few seconds cannot
// turn an outage into a sign-in per tick. Field report 2026-11-07: one
// server hiccup at heatzy's reactive re-login left the client dormant
// for the life of the process, having told the user to sign in again
// over credentials a restart accepted at once.
const RESUME_RETRY_AFTER_FAILURE_MS = MS_PER_MINUTE

// The automatic resume is one subject: a restore that keeps failing is
// one streak in the log, however many minutes it retries.
const RESUME_SUBJECT = 'session-resume'

/**
 * How long to hold sign-ins after a throttle rejection. The server's own
 * countdown wins when it announced one — waiting past it is downtime the
 * upstream never asked for, and a field report showed exactly that: a
 * 60-minute lockout answered with a 120-minute pause, leaving a heat
 * pump uncontrollable for the extra hour. The constant stays the cap and
 * the fallback, so an absent or absurd window cannot shorten the pause
 * below what a blind caller would have waited.
 * @param error - The throttle rejection that is arming the backoff.
 * @returns Milliseconds to hold automatic sign-ins.
 */
const throttleBackoffMs = (error: AuthenticationThrottledError): number => {
  const { retryAfter } = error
  return retryAfter === null
    ? LOGIN_BACKOFF_THROTTLE_MS
    : Math.min(
        retryAfter.total({ unit: 'milliseconds' }),
        LOGIN_BACKOFF_THROTTLE_MS,
      )
}

const labelLogger = (logger: Logger, label: string): Logger => ({
  error: (...data: unknown[]): void => {
    logger.error(label, ...data)
  },
  log: (...data: unknown[]): void => {
    logger.log(label, ...data)
  },
})

/**
 * User-facing configuration every session-bearing SDK client accepts.
 * A consuming SDK extends it with its own surface (credentials, locale,
 * timezone, transport options, protocol switches).
 * @template TSyncParams - Shape of the consumer-defined parameters the
 * sync notification carries (device ids, type filters…).
 * @category Configuration
 */
export interface SessionAPIConfig<TSyncParams = unknown> {
  /**
   * Optional shutdown signal applied to every outgoing request, and to
   * the transient-retry backoff sleeps.
   */
  readonly abortSignal?: AbortSignal | undefined
  /**
   * Structured-events callbacks invoked around SDK lifecycle moments.
   */
  readonly events?: LifecycleEvents<TSyncParams> | undefined
  /**
   * Custom logger. Defaults to `console`.
   */
  readonly logger?: Logger | undefined
  /**
   * External setting manager for persisting credentials and session data.
   */
  readonly settingManager?: SettingManager | undefined
  /**
   * Auto-sync timer in minutes. `false` disables the timer entirely.
   * Omit to use the subclass default.
   */
  readonly syncIntervalMinutes?: number | false | undefined
}

/**
 * Subclass-internal options injected into the {@link SessionAPI}
 * constructor. Distinct from {@link SessionAPIConfig} (the user-facing
 * surface) — these capture **what the subclass knows** that the user
 * doesn't pick: the built transport, the sync cadence default, the sync
 * runner closure, and the protocol's rate-limit / auth-failure
 * vocabulary.
 * @category Configuration
 */
export interface SessionAPIOptions {
  /**
   * Subclass default for {@link SessionAPIConfig.syncIntervalMinutes}.
   */
  readonly defaultSyncIntervalMinutes: number | false
  /**
   * The transport, ALREADY BUILT by the SDK. Resolving it — deciding
   * whether a host-supplied object is a usable client or a bag of
   * build options — stays in each SDK on purpose: the SDK's own
   * `HttpClient` subclass is what seats its redaction vocabulary, and
   * an `instanceof` check written against the core's base class would
   * accept a bare core client carrying only base redaction where the
   * SDK discards it today.
   */
  readonly transport: HttpClient
  /**
   * Statuses the wire answers an expired or rejected credential with —
   * the ONE spelling of that vocabulary: `AuthRetryPolicy` owns it (the
   * reactive re-auth), and the protected `toAuthFailure` helper (the
   * sign-in normalization) consults the policy rather than a second
   * copy. Defaults to `[401]`; a wire that reports an invalid token as
   * `400` passes both.
   */
  readonly authFailureStatuses?: readonly number[] | undefined
  /**
   * Narrows {@link authFailureStatuses} by the response itself, for a
   * wire that answers several failures with one status — Gizwits
   * answers an invalid token AND a server error with `400`, told apart
   * only by the body's `error_code`, and reading every `400` as an
   * expired token cleared a valid session on a server hiccup (field
   * report 2026-11-07). Consulted wherever the vocabulary is — the
   * reactive re-auth and `toAuthFailure` alike — so it keeps one
   * spelling. Omit it to own every listed status.
   */
  readonly isAuthFailure?: ((error: HttpError) => boolean) | undefined
  /**
   * Label prefixed to every log line (e.g. `[Classic]`). Omit it when a
   * single client per host makes disambiguation pointless — the raw
   * logger is then used unwrapped. Clients that emit identically-worded
   * lifecycle logs ("Session resume failed", "Automatic sign-ins
   * paused") from two dialects need it: without one, a host running
   * both cannot tell which account a diagnostics report is about.
   */
  readonly logLabel?: string | undefined
  /**
   * Sliding-window length the rate-limit gate observes. Omit it to
   * build NO rate-limit rung at all — a wire that has never surfaced a
   * 429 gains nothing from the gate.
   */
  readonly rateLimitHours?: number | undefined
  /**
   * Redaction engine bound to the SDK's sensitive-key vocabulary,
   * applied to every request/response log line this class emits —
   * without it those lines redact through the base vocabulary only, and
   * a protocol credential key (`x-gizwits-user-token`, `contextkey`)
   * prints in clear into the diagnostic reports users paste into
   * issues. Defaults to the base engine, so a forgotten parameter
   * degrades to generic-carrier coverage, never to zero coverage.
   */
  readonly redaction?: Redaction | undefined
}

/**
 * The session lifecycle and request pipeline shared by the SDK API
 * clients: persisted credentials, the login-backoff gate, the
 * logOut-epoch protocol, single-flight session refresh, the resilience
 * pipeline around every request, and the sync-cycle template that keeps
 * the registry and the auto-sync timer honest.
 *
 * Protocol knowledge stays in the subclass, behind the abstract hooks:
 * how to sign in, which headers carry the credential, what "persisted
 * session" means, how the registry is refreshed.
 * @template TSyncParams - Shape of the consumer-defined parameters the
 * sync notification carries.
 * @category API
 */
export abstract class SessionAPI<TSyncParams = unknown> implements Disposable {
  public readonly logger: Logger

  public readonly settingManager?: SettingManager | undefined

  protected readonly abortSignal?: AbortSignal | undefined

  protected readonly events: LifecycleEmitter<TSyncParams>

  /**
   * The rate-limit window tracker, or `undefined` when the subclass
   * built no rate-limit rung. Subclasses that expose an
   * `isRateLimited` surface read it from here.
   */
  protected readonly rateLimitGate: RateLimitGate | undefined

  /**
   * The stored expiry of the session, `''` when there is none. This
   * class only keeps it: a subclass writes it when it signs in and
   * reads it in `needsSessionRefresh`, typically through
   * `isSessionExpired`, which takes an ISO 8601 timestamp.
   */
  @setting
  protected accessor expiry = ''

  // Bumped the instant `doAuthenticate` resolves — the one moment at
  // which the SIGN-IN ROUND-TRIP is known accepted, whatever the
  // enforced post-auth sync goes on to do. `resumeSession` compares it
  // across the call, which is what lets it tell an accepted sign-in
  // from a refused one when BOTH leave a live session behind.
  #acceptedSignIns = 0

  // Policy instances are created once in the constructor and reused
  // for every request. Stateless w.r.t. individual calls — the shared
  // state (rate-limit gate, retry guard) lives in the policy's
  // injected dependencies, not in the policy itself.
  readonly #authRetryPolicy: AuthRetryPolicy

  // The one retry the login-backoff gate owes itself. The gate refuses
  // WITHOUT a wire call, so no sync cycle runs and `planNext()` — the
  // only thing that arms the heartbeat — is never reached. A boot
  // landing inside the window would otherwise stay dormant for the life
  // of the process, having announced a loss it can never retract.
  readonly #backoffRetry = new DisposableTimeout()

  // Per-subject failure streaks (`#shouldReportRequestFailure`).
  readonly #failureStreaks = new FailureStreaks()

  // Cleared by every `logOut`, set by every acceptance. It answers the
  // one question a raced sign-out cannot: has a sign-in CLAIMED the
  // session since the user asked to end it? If one has, a flight that
  // started before that sign-out must not clear — it would destroy what
  // the claimant established.
  #hasAcceptedSinceLogOut = false

  // One event per loss episode: rearmed by any cycle observed
  // authenticated again (including the post-auth sync of a re-login).
  #hasEmittedAuthenticationLost = false

  // Verdict recorded against the STORED credential: the server
  // definitively refused it (a real rejection — never a throttle,
  // whose lockout says nothing about the pair, and never a transport
  // blip) and no sign-in has been accepted since. The stored session
  // deliberately stays — a refusal changes the verdict, never the
  // session — so this record is what lets `#settleSyncCycle` stop
  // serving a session whose account died server-side, where a dialect
  // that never wipes on a refusal keeps `isAuthenticated()` reading
  // `true` indefinitely. In-memory on purpose, like the loss episode
  // marker above: a restart re-witnesses the refusal on its first
  // gated sign-in.
  #isCredentialRefused = false

  // Bumped by every logOut so async work that was in flight when the
  // user signed out (a background resume, a sync cycle) can detect the
  // sign-out on completion and discard what it stored — the explicit
  // sign-out always wins over work it overlapped.
  #logOutEpoch = 0

  readonly #rateLimitPolicy: RateLimitPolicy | undefined

  // The vocabulary every serialization seat in this class forwards to
  // the APICall* shells; never read at log time from anywhere else.
  readonly #redaction: Redaction

  // Single in-flight refresh handle. Set when the first `ensureSession`
  // call detects an expired session, cleared when the refresh resolves
  // (success or failure). Subsequent concurrent callers await the same
  // promise instead of each triggering their own round-trip — prevents
  // the thundering-herd pattern on token expiry.
  #refreshPromise: Promise<void> | null = null

  // The async scope a refresh runs inside, so its OWN descendants can
  // be told apart from a genuinely concurrent caller. Per instance, not
  // per module: two clients share a process, and one's refresh must
  // never excuse the other's requests from their own gate.
  readonly #refreshScope = new AsyncLocalStorage<true>()

  // Baseline of `#acceptedSignIns` when the in-flight resume began:
  // lets a caller joining the flight read the verdict the instant the
  // sign-in round-trip is accepted, without awaiting the enforced
  // registry sync still running behind it (see `resumeSession`).
  #resumeAcceptedBefore = 0

  // Single in-flight resume handle — the `#refreshPromise` pattern
  // one lifecycle layer up: concurrent resume paths share ONE sign-in
  // round-trip and read the shared attempt's verdict.
  #resumePromise: Promise<boolean> | null = null

  // Initialized at the declaration — it depends on nothing the
  // constructor receives, and the constructor's statement budget is
  // spent on the seats that do.
  readonly #retryGuard = new RetryGuard(DEFAULT_AUTH_RETRY_COOLDOWN_MS)

  // Incremented when a sign-in STARTS, so the epilogue can tell whether
  // a more recent intention has been expressed since. Acceptance order
  // cannot answer that: a background resume started first can be
  // accepted after an explicit sign-in, and it is the explicit one that
  // must own the stored pair either way.
  #signInSequence = 0

  readonly #syncManager: SyncManager

  readonly #transport: HttpClient

  // Epoch-ms deadline before which automatic re-logins are refused;
  // `''` means no pause. Persisted like the credentials so the gate
  // survives a host restart.
  @setting
  private accessor loginBackoffUntil = ''

  @setting
  private accessor password = ''

  @setting
  private accessor username = ''

  /**
   * Seats the shared session machinery over the user's configuration
   * and the subclass's own knowledge.
   * @param config - User-facing configuration.
   * @param config.abortSignal - Shutdown signal applied to every request.
   * @param config.events - Lifecycle callbacks.
   * @param config.logger - Custom logger; defaults to `console`.
   * @param config.settingManager - External persistence adapter.
   * @param config.syncIntervalMinutes - Auto-sync cadence override.
   * @param options - Subclass-supplied options.
   * @param options.authFailureStatuses - Statuses that arm the reactive
   * re-auth.
   * @param options.defaultSyncIntervalMinutes - Subclass sync cadence default.
   * @param options.isAuthFailure - Narrows the listed statuses by the response
   * body.
   * @param options.logLabel - Optional label prefixed to every log line.
   * @param options.rateLimitHours - Rate-limit window; omit to build no gate.
   * @param options.redaction - Redaction engine for the emitted log lines;
   * defaults to the base vocabulary.
   * @param options.transport - The already-built HTTP transport.
   */
  protected constructor(
    {
      abortSignal,
      events,
      logger = console,
      settingManager,
      syncIntervalMinutes,
    }: SessionAPIConfig<TSyncParams>,
    {
      authFailureStatuses,
      defaultSyncIntervalMinutes,
      isAuthFailure,
      logLabel,
      rateLimitHours,
      redaction = baseRedaction,
      transport,
    }: SessionAPIOptions,
  ) {
    this.abortSignal = abortSignal
    this.logger =
      logLabel === undefined ? logger : labelLogger(logger, logLabel)
    this.settingManager = settingManager
    this.events = new LifecycleEmitter<TSyncParams>(events, this.logger)
    this.rateLimitGate =
      rateLimitHours === undefined
        ? undefined
        : new RateLimitGate({ hours: rateLimitHours })
    this.#rateLimitPolicy =
      this.rateLimitGate === undefined
        ? undefined
        : new RateLimitPolicy(this.rateLimitGate, this.logger)
    this.#redaction = redaction
    this.#transport = transport
    // The labelled logger, like every other seat: a host running two
    // labelled clients must see which one a diagnostic report's
    // auto-sync line came from (`.claude/decisions/session.md`,
    // reconciliation 2).
    // The auto-timer runs the same best-effort refresh as the reuse
    // probe: `syncRegistry()`, the one registry hook a subclass declares
    // (2.0.0 — until then a `syncCallback` option restated it).
    this.#syncManager = new SyncManager(
      async () => this.syncRegistry(),
      this.logger,
      syncIntervalMinutes ?? defaultSyncIntervalMinutes,
    )
    this.#authRetryPolicy = new AuthRetryPolicy(
      this.#retryGuard,
      async () => this.#recoverRefusedSession(),
      { refine: isAuthFailure, statuses: authFailureStatuses },
    )
  }

  /**
   * Subclass hook: clear every persisted session credential (tokens,
   * context keys, expiry — whatever the API persists). Ownership is
   * deliberately narrow: {@link doAuthenticate} wipes on a SUCCESSFUL
   * explicit login just before storing the fresh artifacts (so a failed
   * attempt leaves the previous session untouched), the reactive
   * auth-failure path ({@link reauthenticate}) MAY wipe once the server
   * rejected the credential, and {@link logOut} wipes on an explicit
   * sign-out. Nothing else may clear — in particular the
   * {@link tryReuseSession} probe, where a transient failure is
   * indistinguishable from a rejection and must leave the session
   * untouched.
   *
   * The reactive wipe is a per-dialect verdict, not a rule: melcloud's
   * Home dialect takes it, because a `401` from its BFF IS the access
   * token being refused. Its Classic dialect does not, because a
   * Classic `401` does not name the session — a zone-level
   * `GetSettings` on a shared building answers `401` while the very
   * same context key is serving `/User/ListDevices`, so wiping there
   * would destroy a working session over an authorization verdict
   * about one endpoint.
   */
  protected abstract clearPersistedSession(): void

  /**
   * Subclass hook: empty the device/building registry so a logged-out
   * instance exposes no stale devices. Implemented by syncing the
   * registry collections with empty data (the upsert + prune removes
   * every entry).
   */
  protected abstract clearRegistry(): void

  /**
   * Subclass hook: one protocol-specific sign-in round-trip. On
   * success it must replace the persisted session WHOLESALE — wipe via
   * {@link clearPersistedSession} before storing the fresh artifacts,
   * or overwrite every session key — so nothing from a previous
   * account survives an accepted login. On failure it must leave every
   * store untouched and throw.
   * @param credentials - The pair the server is asked to accept.
   */
  protected abstract doAuthenticate(
    credentials: LoginCredentials,
  ): Promise<void>

  /**
   * Subclass hook: the same registry refresh with failures
   * PROPAGATING, for the enforced post-auth sync. A permanent registry
   * failure must not let a sign-in resolve over an empty registry.
   */
  protected abstract enforceRegistrySync(): Promise<void>

  /**
   * Subclass hook: the credential headers every request carries.
   * @returns The headers merged into each dispatched request.
   */
  protected abstract getAuthHeaders(): Record<string, string>

  /**
   * Subclass hook: whether any persisted session material exists that
   * makes the {@link tryReuseSession} probe worth attempting (e.g. a
   * non-expired token or a refresh token). A `false` skips the probe
   * without issuing a doomed unauthenticated request.
   * @returns `true` when there is something to reuse.
   */
  protected abstract hasPersistedSession(): boolean

  /**
   * Whether a session is currently usable, from local state alone.
   * @returns `true` while the instance holds a usable credential.
   */
  public abstract isAuthenticated(): boolean

  /**
   * Subclass hook: whether the persisted session needs refreshing
   * before the next request. Implementations typically check
   * `isSessionExpired(this.expiry, aheadMs)` with a non-zero
   * `aheadMs` so refresh fires pre-emptively, keeping the re-auth
   * latency off the request's critical path.
   * @returns `true` when {@link ensureSession} should refresh first.
   */
  protected abstract needsSessionRefresh(): boolean

  /**
   * Subclass hook: perform the actual session refresh. Called by
   * {@link ensureSession} when {@link needsSessionRefresh} returns
   * `true`. Errors propagate — the triggering request fails. Use
   * {@link resumeSession} for best-effort behaviour.
   */
  protected abstract performSessionRefresh(): Promise<void>

  /**
   * Subclass hook: refresh the session after a reactive auth failure,
   * before `AuthRetryPolicy` replays the request. Distinct from
   * {@link performSessionRefresh} — this fires *after* the server
   * rejected the current credential, so implementations typically
   * clear persisted tokens first.
   * @returns `true` when authenticated afterwards.
   */
  protected abstract reauthenticate(): Promise<boolean>

  /**
   * Subclass hook: whether the {@link tryReuseSession} probe left a
   * session to reuse. A `true` tells the {@link initialize} template
   * that no sign-in is owed, and promises nothing of the registry: the
   * probe refreshes it best-effort, so it may still be empty, and the
   * next sync heals it. Answer on the SESSION, never on what the probe
   * could read of the registry. A `false` over a session the server
   * has just accepted spends a full sign-in that buys a second read of
   * the registry and no more, at every start, and with no credentials
   * stored the template reads it as a session that died and announces
   * the loss.
   * How a dialect knows that its session stands is its own (a
   * credential it holds, an identity the server returned), which is
   * why this stays a hook while the probe skeleton lives in
   * {@link tryReuseSession}.
   * @returns `true` when the probe left a usable session.
   */
  protected abstract reuseSucceeded(): boolean

  /**
   * Subclass hook: refresh the registry BEST-EFFORT. Failures are
   * logged and swallowed — {@link tryReuseSession} depends on it.
   */
  protected abstract syncRegistry(): Promise<void>

  /**
   * Sign in with explicit credentials. The server refuses them in
   * protocol-specific ways, which the subclass's `doAuthenticate` hook
   * normalises into {@link AuthenticationError}. Successful return guarantees
   * the registry reflects server state — the post-auth sync is enforced here so
   * subclasses cannot forget it.
   *
   * Use {@link resumeSession} for a best-effort restore from
   * persisted credentials that logs + swallows errors.
   *
   * Credentials are persisted only once the server accepts them: a
   * rejected attempt leaves the stored pair and any live session
   * untouched (the backoff still arms and the error still surfaces).
   *
   * A sign-in that does not complete writes one line naming why, then
   * throws: a host answers its user with a sentence of its own, and the
   * reason would otherwise reach no log.
   * @param credentials - Explicit username/password.
   * @throws An {@link AuthenticationError} when the server refuses the
   * credentials.
   * @throws A {@link RegistrySyncError} when the enforced post-auth sync
   * fails — the sync's own failure (a validation rejection, a
   * transport failure, any registry error) rides its `cause`. The
   * credential check happened FIRST, so the session is left signed in
   * and the credentials persisted: this rejection says "signed in, but
   * the registry could not be verified", never "sign-in refused". The
   * dedicated type is what lets callers branch on that difference
   * without re-deriving it from `isAuthenticated()` — a discriminator
   * that misreads a transport blip during an account switch over a
   * pre-existing live session as "signed in, stale list".
   */
  public async authenticate(credentials: LoginCredentials): Promise<void> {
    try {
      await this.#signIn(credentials)
    } catch (error) {
      logFailure(this.logger, 'Sign-in did not complete:', error)
      throw error
    }
  }

  /**
   * Cancels any pending auto-sync timer; subsequent `setSyncInterval` or sync
   * calls re-arm it.
   */
  public clearSync(): void {
    this.#syncManager.clear()
  }

  /**
   * Post-construction lifecycle hook. Every subclass `create()`
   * factory must delegate to this method — it is the sole path that
   * restores a session at instance-creation time: on return, a
   * persisted session has been probed or the stored credentials tried,
   * and the registry is populated when the server let it be read.
   *
   * Two-branch template:
   * 1. `tryReuseSession` — if the subclass can reuse a persisted
   *    session, we are done: the probe refreshed the registry
   *    best-effort on its way.
   * 2. Otherwise, {@link resumeSession} runs — best-effort restore
   *    from persisted credentials. Does nothing (silently) if no
   *    credentials are persisted, so the "no creds + no session"
   *    case falls through to a documented empty state.
   *
   * Callers should check {@link isAuthenticated} after `create()`
   * returns if they need to distinguish "empty state" from "ready".
   */
  public async initialize(): Promise<void> {
    if (await this.tryReuseSession()) {
      return
    }
    if (!(await this.resumeSession()) && this.#isLossDefinitive()) {
      this.#emitAuthenticationLostOnce()
    }
  }

  /**
   * Log out: the inverse of {@link authenticate}. Clears the persisted
   * session, the stored username/password and the automatic-login
   * backoff, stops the auto-sync timer, and empties the registry — so
   * {@link isAuthenticated} reads `false` and no stale devices linger.
   *
   * User-initiated, so unlike a rejected sign-in it neither arms the
   * backoff nor emits `onAuthenticationLost`. A subsequent
   * {@link authenticate} is the only way back in.
   */
  public logOut(): void {
    this.#logOutEpoch += 1
    this.#hasAcceptedSinceLogOut = false
    this.clearPersistedSession()
    this.username = ''
    this.password = ''
    this.#setLoginBackoffUntil(null)
    this.#backoffRetry.clear()
    this.clearSync()
    this.clearRegistry()
    this.#failureStreaks.clear()
  }

  /**
   * Notify any registered `events.onSyncComplete` observer that a
   * sync just landed. Routed through the lifecycle emitter so a
   * misbehaving callback cannot break the caller.
   * @param args - {@link SyncCallback}-shaped payload.
   */
  public async notifySync(
    ...args: Parameters<SyncCallback<TSyncParams>>
  ): Promise<void> {
    await this.events.emitSyncComplete(...args)
  }

  /**
   * Best-effort session restore from persisted credentials.
   *
   * Reads `username`/`password` from the SettingManager and signs
   * in. Unlike {@link authenticate}, failures are **logged and
   * swallowed** — the method never throws. That covers the enforced
   * post-auth sync too: `authenticate` surfaces what
   * `enforceRegistrySync` raises as a {@link RegistrySyncError}, and
   * this method catches it like any other rejection rather than
   * letting a registry failure reach a lifecycle caller. Use it from
   * lifecycle hooks (init, auth retry, `ensureSession`) where a stale
   * or missing persisted credential must not crash the caller.
   *
   * SINGLE-FLIGHT: concurrent calls share one attempt — the lifecycle
   * paths that race at boot (a background `initialize`, the first
   * request's `ensureSession`, a reactive auth failure) collapse onto
   * ONE sign-in round-trip, and every caller's verdict describes that
   * shared attempt. Without the memo, two callers could both pass the
   * login-backoff gate before either refusal armed it, spending two
   * sign-ins against an upstream whose measured throttle threshold was
   * four in seventy seconds.
   *
   * A refusal it swallows is also RECORDED (a definitive rejection
   * only — never a throttle or a transport failure): the stored
   * session stays untouched, but the sync-cycle epilogue stops
   * reading it as signed-in until a sign-in is accepted again.
   *
   * On success, the registry is populated: the sign-in is the one
   * {@link authenticate} runs.
   * @returns `true` when the sign-in round-trip was ACCEPTED —
   * including one whose enforced post-auth sync then failed, because
   * the session it established stands; `false` for "no persisted
   * credentials", "sign-ins are backed off" and "the server refused the
   * credentials" (indistinguishable by the return value alone — check
   * the logger / `isAuthenticated` if the distinction matters).
   */
  public async resumeSession(): Promise<boolean> {
    if (this.#resumePromise !== null) {
      // Joining a flight whose sign-in round-trip is ALREADY accepted
      // (the counter moved past the flight's baseline): the verdict is
      // determined — an accepted sign-in stays a resume whatever its
      // enforced registry sync goes on to do — so answer it without
      // awaiting. The one caller that arrives here DURING that sync is
      // the reactive auth-failure path the sync itself triggered, and
      // awaiting the shared promise would have it wait on its own
      // caller.
      return (
        this.#acceptedSignIns !== this.#resumeAcceptedBefore ||
        this.#resumePromise
      )
    }
    this.#resumeAcceptedBefore = this.#acceptedSignIns
    this.#resumePromise = this.#attemptResumeSession()
    try {
      return await this.#resumePromise
    } finally {
      this.#resumePromise = null
    }
  }

  /**
   * Releases the auto-sync timer and any retry-guard window; the instance must
   * not be reused after disposal.
   */
  public [Symbol.dispose](): void {
    this.#failureStreaks.clear()
    this.#backoffRetry[Symbol.dispose]()
    this.#syncManager[Symbol.dispose]()
    this.#retryGuard[Symbol.dispose]()
  }

  /**
   * Reschedules the auto-sync timer.
   *
   * The timer is `unref`'d, so it never keeps the Node event loop alive
   * on its own — auto-sync still fires on cadence whenever the host
   * application has another reason to stay running (HTTP server, other
   * timers, open streams). Apps that must run indefinitely should
   * provide their own keep-alive rather than relying on this timer.
   * @param minutes - Cadence in minutes; pass `false` to disable.
   */
  public setSyncInterval(minutes: number | false): void {
    this.#syncManager.setInterval(minutes)
  }

  /**
   * Run the initial session restore, honoring the configured mode.
   * {@link initialize} never rejects by design (probe and resume
   * failures are swallowed and surfaced through the lifecycle events),
   * so the background variant only needs the fire-and-forget form.
   * @param shouldResumeInBackground - When `true`, the restore runs off
   * the caller's critical path and `create()` resolves immediately.
   */
  public async start(shouldResumeInBackground = false): Promise<void> {
    if (shouldResumeInBackground) {
      fireAndForget(
        this.initialize(),
        this.logger,
        'Background session resume failed:',
      )
      return
    }
    await this.initialize()
  }

  /**
   * Stores the credentials a later sign-in uses, without signing in:
   * a subclass seeds the pair its host configured, and this class
   * stores the pair a server has just accepted. A value left out
   * keeps the stored one.
   * @param username - The account's username, when it is given.
   * @param password - The account's password, when it is given.
   */
  protected applyCredentials(username?: string, password?: string): void {
    if (username !== undefined) {
      this.username = username
    }
    if (password !== undefined) {
      this.password = password
    }
  }

  /**
   * The one door to the transport: the auth headers merged over the
   * call's own, the request and its response logged, redacted. A
   * sign-in passes `authenticated: false` — the flag is consumed here
   * and never reaches the transport — so the stored session's headers
   * stay off it: Gizwits checks a user token BEFORE the credentials and
   * refuses a login that carries a stale one with "token invalid"
   * (measured 2026-11-07), however valid the credentials.
   * @template T - Type of the parsed response body.
   * @param method - HTTP method.
   * @param url - Request URL, relative to the base URL.
   * @param config - Transport config, plus the optional `authenticated`.
   * @returns The HTTP response.
   */
  protected async dispatch<T = unknown>(
    method: string,
    url: string,
    config: Record<string, unknown> = {},
  ): Promise<HttpResponse<T>> {
    const { authenticated = true, headers: configHeaders, ...rest } = config
    const requestConfig = {
      ...rest,
      headers: {
        ...(typeof configHeaders === 'object' && configHeaders),
        ...(authenticated !== false && this.getAuthHeaders()),
      },
      method,
      ...(this.abortSignal !== undefined && { signal: this.abortSignal }),
      url,
    }
    this.logger.log(
      String(new APICallRequestData(requestConfig, this.#redaction)),
    )
    const response = await this.#transport.request<T>(requestConfig)
    this.logger.log(
      String(new APICallResponseData(response, requestConfig, this.#redaction)),
    )
    return response
  }

  /**
   * Ensure the persisted session is fresh before letting a request
   * hit the transport. Template method — subclasses do **not**
   * override; they provide {@link needsSessionRefresh} and
   * {@link performSessionRefresh} hooks instead.
   *
   * Two guarantees this method enforces on top of the hooks:
   * 1. **Pre-emptive refresh** — subclass `needsSessionRefresh`
   *    should check expiry with a forward window (`aheadMs`), so the
   *    refresh fires before the token actually expires and no request
   *    ever pays the full re-auth round-trip on its critical path.
   * 2. **Concurrent-refresh deduplication** — the single in-flight
   *    refresh handle prevents the thundering-herd pattern where N
   *    concurrent requests each trigger their own refresh. Only the
   *    first caller kicks off the hook; the rest await the same
   *    promise.
   */
  protected async ensureSession(): Promise<void> {
    // A refresh's OWN traffic re-enters here: `performSessionRefresh`
    // signs in, and the enforced post-auth registry sync that follows
    // issues requests, each of which passes through this gate. Joining
    // the in-flight handle there awaits the very promise that is
    // waiting on it — every request on the client then hangs forever,
    // with nothing logged and no timeout to end it. Descendants of the
    // refresh therefore skip the join; a genuinely concurrent caller,
    // outside that scope, still shares the single flight.
    if (!this.needsSessionRefresh() || this.#refreshScope.getStore() === true) {
      return
    }
    this.#refreshPromise ??= this.#refresh()
    await this.#refreshPromise
  }

  /**
   * The composite verdict every loss-surfacing path consults: a session
   * stands AND the stored credential has not been definitively refused
   * since a sign-in was last accepted. `isAuthenticated()` alone cannot
   * say that on a dialect whose refusal deliberately leaves the session
   * material in place — the session answers "a session stands", never
   * "the credential does". Protected so a subclass surface that must
   * judge the RECORDED verdict (melcloud's `ensureAuthenticated`) reads
   * this record instead of mirroring it; the record's writes stay this
   * class's alone.
   * @returns `true` while the session is servable.
   */
  protected isSessionServable(): boolean {
    return this.isAuthenticated() && !this.#isCredentialRefused
  }

  /**
   * Logs a failed request: the redacted call, when the failure is an
   * `HttpError`. A subclass overrides it to keep an expected failure
   * out of the log; the line that reports the endpoint answering again
   * is written all the same.
   * @param error - What the request rejected with.
   */
  protected logError(error: unknown): void {
    if (isHttpError(error)) {
      this.logger.error(String(createAPICallErrorData(error, this.#redaction)))
    }
  }

  /**
   * Runs one request through the session gate and the resilience
   * pipeline. `config.idempotent` declares a POST that READS — some
   * wires serve their reports over POST — so it is treated as a GET:
   * retried on a transient failure, and holding no sync tick. The
   * flag is consumed here and never reaches the transport.
   * @template T - Type of the parsed response body.
   * @param method - HTTP method.
   * @param url - Request URL, relative to the base URL.
   * @param config - Transport config, plus the optional `idempotent`.
   * @returns The HTTP response.
   */
  protected async request<T = unknown>(
    method: string,
    url: string,
    config: Record<string, unknown> = {},
  ): Promise<HttpResponse<T>> {
    await this.ensureSession()
    const { idempotent = false, ...requestConfig } = config
    const context = {
      correlationId: randomUUID(),
      method: method.toUpperCase(),
      url,
    }
    const isRead = context.method === 'GET' || idempotent === true
    const policy = this.#buildPolicy(context, isRead)
    const attempt = async (): Promise<HttpResponse<T>> => {
      try {
        const response = await this.dispatch<T>(method, url, requestConfig)
        this.#closeRequestStreak(context.method, url)
        return response
      } catch (error) {
        // One line per FAILURE, not per attempt: a host that polls —
        // every five seconds on heatzy's registry cycle — turns an
        // endpoint that keeps refusing into tens of thousands of
        // entries a day, exactly when the diagnostic report a user
        // pastes into an issue must stay readable. Both ends of the
        // streak are keyed HERE, off the request context through this
        // instance's own redaction, never off the error's snapshot,
        // which the transport redacted with whatever engine it was
        // built with.
        if (this.#shouldReportRequestFailure(context.method, url, error)) {
          this.logError(error)
        }
        throw error
      }
    }
    const run = async (): Promise<HttpResponse<T>> =>
      this.#runWithEvents(context, async () => policy.run(attempt))
    return isRead ? run() : this.#holdingSync(run)
  }

  /**
   * The heartbeat's guard around {@link runSyncCycle}: a flaky periodic
   * refresh must not crash the host, so the failure is logged — through
   * {@link logFailure}: one line naming its cause chain when it is a
   * failure this package has a class for, the error object otherwise —
   * and the caller reads an empty list; the next cycle retries.
   *
   * The ENFORCED post-auth sync deliberately does not come through
   * here. A permanent registry failure — a validation rejection, a
   * device type this SDK predates — cannot be cleared by retrying, so
   * swallowing it would let `authenticate()` resolve over an empty
   * registry, which consumers read as "this account has no devices".
   * @template T - The list type the cycle resolves to.
   * @param cycle - The registry cycle to run best-effort.
   * @returns The fetched entries, or an empty array on failure.
   */
  protected async runBestEffortSyncCycle<T extends readonly unknown[]>(
    cycle: () => Promise<T>,
  ): Promise<T | []> {
    try {
      return await this.#runCycleAndCloseStreak(cycle)
    } catch (error) {
      // The cadence is the host's, so the same cycle can fail 17,280
      // times a day: the failure is one streak, not one line per tick.
      if (
        this.#failureStreaks.shouldReport(
          SYNC_CYCLE_SUBJECT,
          failureReason(error),
        )
      ) {
        logFailure(this.logger, 'Failed to fetch devices:', error)
      }
      return []
    }
  }

  /**
   * Template for the registry-refresh heartbeat: pause the auto-sync
   * timer, run the subclass work, and always settle the cycle —
   * rescheduling the next sync, re-applying a raced sign-out, or
   * surfacing a lost session.
   * @template T - Whatever the subclass work resolves to.
   * @param work - Subclass closure that fetches and syncs the registry.
   * @returns The work's resolved value.
   * @throws Whatever `work` raises — see {@link runBestEffortSyncCycle}
   * for the swallowing variant.
   */
  protected async runSyncCycle<T>(work: () => Promise<T>): Promise<T> {
    const epoch = this.#logOutEpoch
    this.clearSync()
    try {
      return await work()
    } finally {
      this.#settleSyncCycle(epoch)
    }
  }

  /**
   * Narrow a rejection the transport surfaced into the shared
   * {@link AuthenticationError} where the wire means one: an
   * `HttpError` whose status is in the auth-failure vocabulary this
   * instance was built with (`authFailureStatuses` — the set the
   * auth-retry rung owns, consulted here rather than copied) becomes an
   * `AuthenticationError` carrying `message`, the original error
   * preserved as `cause`; anything else answers `null` so the caller
   * rethrows its original error — as a bare `throw error` in a second
   * statement, never `throw this.toAuthFailure(…) ?? error`: the
   * family's `only-throw-error` rule admits a catch-clause variable
   * rethrown bare and refuses the `??` expression, which is typed
   * `unknown`. Subclass {@link doAuthenticate} implementations call it so
   * {@link authenticate} callers get a stable error shape whatever the
   * sign-in flow (a cookie, a bearer token…) — and so the login-backoff
   * gate, which judges by `instanceof`, sees the refusal it guards
   * against.
   * @param error - The rejection to inspect.
   * @param message - The `AuthenticationError` message, the protocol's
   * own wording (`"<Vendor> rejected the credentials"`).
   * @returns The narrowed error, or `null` when the rejection is not an
   * auth failure on this wire.
   */
  protected toAuthFailure(
    error: unknown,
    message: string,
  ): AuthenticationError | null {
    return this.#authRetryPolicy.isAuthFailure(error)
      ? new AuthenticationError(message, { cause: error })
      : null
  }

  /**
   * Try to reuse a persisted session without a full re-authentication:
   * skip when nothing is persisted, otherwise run one registry sync
   * and let {@link reuseSucceeded} judge the outcome. Returning
   * `false` falls through to a full {@link authenticate}.
   *
   * The probe is strictly non-destructive: {@link syncRegistry}
   * swallows transient failures, which are indistinguishable here from
   * a credential rejection, so clearing persisted state from this path
   * would destroy valid sessions on a boot-time network blip. Clearing
   * is owned by {@link clearPersistedSession}'s callers only.
   * @returns `true` when the persisted session is reused, whatever the
   * probe could read of the registry; `false` otherwise.
   */
  protected async tryReuseSession(): Promise<boolean> {
    if (!this.hasPersistedSession()) {
      return false
    }
    await this.syncRegistry()
    return this.reuseSucceeded()
  }

  // The epilogue of a sign-in this client still owns — split out so
  // `authenticate` stays within its statement budget while keeping the
  // supersession guard above it, where the decision belongs.
  async #applyAcceptedLogin(credentials: LoginCredentials): Promise<void> {
    // An accepted pair also closes any recorded refusal episode: the
    // stored credential is the one the server just took.
    this.#isCredentialRefused = false
    // Only a server-accepted pair reaches the settings store: writing
    // it earlier would let a mistyped attempt overwrite working
    // credentials. The session store needs no touch here — the
    // `doAuthenticate` contract replaces it wholesale on success.
    this.applyCredentials(credentials.username, credentials.password)
    await this.#finishLogin()
  }

  #armLoginBackoff(error: unknown): void {
    if (!(error instanceof AuthenticationError)) {
      // A transport failure is not a rejected login: the normal retry
      // paths own those, and pausing sign-ins would mask a mere blip.
      return
    }
    const backoffMs =
      error instanceof AuthenticationThrottledError
        ? throttleBackoffMs(error)
        : LOGIN_BACKOFF_FAILURE_MS
    this.#setLoginBackoffUntil(
      Temporal.Now.instant().epochMilliseconds + backoffMs,
    )
    this.logger.error(
      `Automatic sign-ins paused for ${String(Math.round(backoffMs / MS_PER_MINUTE))} minutes after a rejected login`,
    )
  }

  // The resume attempt proper — `resumeSession` memoizes it so that
  // concurrent lifecycle paths share one sign-in round-trip instead of
  // racing the login-backoff gate.
  async #attemptResumeSession(): Promise<boolean> {
    // The pair before the gate: with none stored there is nothing to
    // defer, and a restore announced for later would name one.
    const credentials = this.#resolvePersistedCredentials()
    if (credentials === null) {
      return false
    }
    if (this.#isLoginBackedOff()) {
      this.#deferResumeToBackoffDeadline()
      return false
    }
    return this.#runStoredSignIn(credentials)
  }

  /**
   * Build the per-request resilience pipeline. Order matters — outer
   * policies see the attempt first: the optional rate-limit rung
   * guards the entry point, auth-retry handles credential failures
   * after the inner retries give up, and the optional transient retry
   * (reads only) is the innermost wrapper around the raw
   * {@link dispatch}.
   * @param context - Per-request correlation context used by the
   * transient-retry telemetry when it fires.
   * @param context.correlationId - UUID for cross-emission linkage.
   * @param context.method - HTTP method (uppercased) of the request.
   * @param context.url - URL of the request being dispatched.
   * @param isRead - Whether a retry would re-send a read: a GET, or a
   * POST the caller declared idempotent.
   * @returns The composite policy ready to run the attempt.
   */
  #buildPolicy(
    context: RequestLifecycleContext,
    isRead: boolean,
  ): ResiliencePolicy {
    const policies: ResiliencePolicy[] = [
      ...(this.#rateLimitPolicy === undefined ? [] : [this.#rateLimitPolicy]),
      this.#authRetryPolicy,
      ...(isRead ? [this.#transientRetryPolicy(context)] : []),
    ]
    return new CompositePolicy(policies)
  }

  // A subject that answers again closes its streak with ONE line, so a
  // reader sees where the episode ended without diffing timestamps.
  // The subject rides the REDACTED url, so a credential in a query
  // string never reaches the log through this key either.
  #closeRequestStreak(method: string, url: string): void {
    const redactedUrl = this.#redaction.redactUrl(url)
    const failures = this.#failureStreaks.close(
      requestSubject(method, redactedUrl),
    )
    if (failures !== null) {
      this.logger.log(
        `${method} ${redactedUrl} answered again after ${pluralize(failures, 'failed attempt')}`,
      )
    }
  }

  // Schedule the single retry the gate's own deadline is already known
  // for, and say in the log why nothing was attempted — a silence a
  // diagnostic report cannot explain is half the defect. Idempotent: a
  // window is deferred once, and a deadline that is not armed schedules
  // nothing.
  #deferResumeToBackoffDeadline(): void {
    if (this.#backoffRetry.isActive || !this.#isLoginBackedOff()) {
      return
    }
    const remainingMs =
      Number(this.loginBackoffUntil) - Temporal.Now.instant().epochMilliseconds
    // `setTimeout` clamps a delay above 2^31-1 ms to ONE tick, so a
    // corrupt persisted deadline far enough in the future would fire
    // the retry immediately, find the gate still shut and re-schedule —
    // a hot loop. The longest pause this code can legitimately arm is
    // the throttle cap, so an absurd deadline is re-checked at that
    // horizon rather than trusted whole. Same principle as reading a
    // non-numeric deadline as no pause: never let bad data drive.
    const delayMs = Math.min(remainingMs, LOGIN_BACKOFF_THROTTLE_MS)
    // The figure is the DELAY, not the remaining pause: the two differ
    // whenever the deadline is absurd and the cap bites, and a line
    // promising a horizon the timer will not honour is worse than none.
    // `min` rather than `minutes` so the line needs no pluralisation.
    this.logger.log(
      `Automatic sign-ins are paused — the session restore is deferred for ${String(Math.ceil(delayMs / MS_PER_MINUTE))} min`,
    )
    this.#backoffRetry.schedule(() => {
      fireAndForget(
        this.resumeSession(),
        this.logger,
        'Session restore after the login backoff failed:',
      )
    }, delayMs)
  }

  // Everything a sign-out leaves behind when the sign-in it raced was
  // the only one to claim the session since.
  #discardRacedSignIn(): void {
    this.clearPersistedSession()
    this.username = ''
    this.password = ''
  }

  #emitAuthenticationLostOnce(): void {
    if (this.#hasEmittedAuthenticationLost) {
      return
    }

    this.#hasEmittedAuthenticationLost = true
    this.events.emitAuthenticationLost()
  }

  // Epilogue of an accepted sign-in this client still owns: the backoff
  // gate and the retry it deferred are cleared, the resume streak
  // closes, and the enforced post-auth sync runs. A sign-out that
  // landed during the round-trip never reaches this point:
  // `#settleAcceptedSignIn` settles it on the logOut epoch.
  async #finishLogin(): Promise<void> {
    this.#setLoginBackoffUntil(null)
    // The pause is over, so the retry it was deferred to has nothing
    // left to do — letting it fire would spend a sign-in round-trip
    // against the endpoint the upstream throttles hardest.
    this.#backoffRetry.clear()
    const failures = this.#failureStreaks.close(RESUME_SUBJECT)
    if (failures !== null) {
      this.logger.log(
        `Signed in again after ${pluralize(failures, 'failed attempt')}`,
      )
    }
    try {
      await this.enforceRegistrySync()
    } catch (error) {
      // The credential check succeeded FIRST, so this rejection must
      // stay distinguishable BY TYPE from a refused sign-in — the
      // wrap is what spares consumers the judge-by-the-session
      // fallback (`isAuthenticated()`), whose false positive is a
      // transport blip during an account switch over a pre-existing
      // live session.
      throw new RegistrySyncError(
        'Signed in, but the registry could not be verified',
        { cause: error },
      )
    }
  }

  // A loss is only a loss when there was something to restore — a
  // persisted session or persisted credentials. Probing an API that was
  // never configured must neither notify nor look like an expiry.
  #hasRecoverableState(): boolean {
    return (
      this.hasPersistedSession() || this.#resolvePersistedCredentials() !== null
    )
  }

  // A mutation parks the auto-sync tick for its duration and for the
  // settle window after it: a refresh overlapping the write reads the
  // pre-write state back into the registry, and one that follows it
  // too closely reads a device that has not applied it yet. Reads
  // hold nothing — the heartbeat's own traffic must not defer itself.
  async #holdingSync<T>(work: () => Promise<T>): Promise<T> {
    this.#syncManager.hold()
    try {
      return await work()
    } finally {
      this.#syncManager.release(SYNC_SETTLE_MS)
    }
  }

  // A corrupt persisted value reads as "no pause" — never lock the
  // user out on bad data.
  #isLoginBackedOff(): boolean {
    const raw = this.loginBackoffUntil
    if (raw === '') {
      return false
    }
    const until = Number(raw)
    return (
      Number.isFinite(until) && Temporal.Now.instant().epochMilliseconds < until
    )
  }

  // A loss is DEFINITIVE when nothing automatic can end it: the stored
  // credential was refused, or a persisted session died with no
  // credential to sign back in with. Anything else has a retry planned,
  // or the next cycle makes one, and announcing it would tell the user to
  // sign in again over credentials that still work.
  #isLossDefinitive(): boolean {
    return (
      this.#hasRecoverableState() &&
      (this.#isCredentialRefused ||
        this.#resolvePersistedCredentials() === null)
    )
  }

  // A live session marks any earlier loss episode as recovered —
  // announced once per episode, so the two events always alternate.
  #markLossRecovered(): void {
    if (!this.#hasEmittedAuthenticationLost) {
      return
    }

    this.#hasEmittedAuthenticationLost = false
    this.events.emitAuthenticationRestored()
  }

  // The START stamp a sign-in carries through its own epilogue. Bumped
  // on entry, never on acceptance: the epilogue's question is whether a
  // more recent INTENTION has been expressed since, and a resume that
  // began first can be answered last.
  #nextSignInTicket(): number {
    this.#signInSequence += 1
    return this.#signInSequence
  }

  // The reactive recovery, and the one loss only this moment can see. A
  // dialect may clear the session the server just refused
  // (`reauthenticate`'s licence): with no stored credential behind it,
  // that session is gone for good, and the clearing leaves the cycle's
  // epilogue nothing to tell this client from one that never signed in.
  // A sign-out that lands meanwhile is the user's own doing, and
  // announces nothing.
  async #recoverRefusedSession(): Promise<boolean> {
    const epoch = this.#logOutEpoch
    const wasSessionPersisted = this.hasPersistedSession()
    const isRecovered = await this.reauthenticate()
    if (
      !isRecovered &&
      wasSessionPersisted &&
      !this.#hasRecoverableState() &&
      this.#logOutEpoch === epoch
    ) {
      this.#emitAuthenticationLostOnce()
    }
    return isRecovered
  }

  // The memoized body behind `ensureSession`'s single-flight handle.
  // The clean-up is a `try`/`finally` rather than a `.finally()` on the
  // hook's promise: the handle must be released exactly when the shared
  // refresh settles, and the statement form keeps the family's
  // no-`.finally()` rule intact.
  async #refresh(): Promise<void> {
    try {
      await this.#refreshScope.run(true, async () =>
        this.performSessionRefresh(),
      )
    } finally {
      this.#refreshPromise = null
    }
  }

  // The verdict `resumeSession` puts on a rejection it swallowed:
  // judged by the SIGN-IN ROUND-TRIP — not by the throw, and not by
  // the session either, because BOTH failures can leave a live session
  // standing and only the round-trip separates them.
  // - ACCEPTED, then the enforced registry sync threw: the session was
  //   established, so a `false` here would have `initialize()` emit a
  //   spurious `onAuthenticationLost`, prompting the user to sign in
  //   again over credentials that had just worked.
  // - REFUSED, over a session that predates the attempt: nothing was
  //   refreshed, so a `true` here hands the caller the credential the
  //   server has just rejected. When a dialect wires the reactive
  //   auth-failure path (`reauthenticate`) through this method, the
  //   `AuthRetryPolicy` replay then spends its one guarded round-trip
  //   re-sending the very credential the server refused.
  #reportResumeFailure(error: unknown, acceptedBefore: number): boolean {
    if (this.#acceptedSignIns !== acceptedBefore) {
      logFailure(this.logger, 'Session resume failed:', error)
      return true
    }
    if (!(error instanceof AuthenticationError)) {
      this.#retryAfterTransientFailure(error)
      return false
    }
    logFailure(this.logger, 'Session resume failed:', error)
    this.#settleRefusedResume(error)
    return false
  }

  #resolvePersistedCredentials(): LoginCredentials | null {
    const { password, username } = this
    return username === '' || password === '' ? null : { password, username }
  }

  // The transient half of a failed resume: retried a minute later, with
  // automatic sign-ins gated until then (`RESUME_RETRY_AFTER_FAILURE_MS`),
  // and one log line per streak — the window would otherwise write one a
  // minute for as long as the outage lasts. Nothing is recorded on the
  // pair and no loss is announced: the credential was never refused.
  #retryAfterTransientFailure(error: unknown): void {
    if (
      this.#failureStreaks.shouldReport(RESUME_SUBJECT, failureReason(error))
    ) {
      logFailure(
        this.logger,
        'Session resume failed, retried every minute:',
        error,
      )
    }
    this.#setLoginBackoffUntil(
      Temporal.Now.instant().epochMilliseconds + RESUME_RETRY_AFTER_FAILURE_MS,
    )
    this.#backoffRetry.schedule(() => {
      fireAndForget(
        this.resumeSession(),
        this.logger,
        'Session restore after a transient failure failed:',
      )
    }, RESUME_RETRY_AFTER_FAILURE_MS)
  }

  async #runCycleAndCloseStreak<T extends readonly unknown[]>(
    cycle: () => Promise<T>,
  ): Promise<T> {
    const entries = await cycle()
    const failures = this.#failureStreaks.close(SYNC_CYCLE_SUBJECT)
    if (failures !== null) {
      this.logger.log(
        `Fetching devices succeeded again after ${pluralize(failures, 'failed cycle')}`,
      )
    }
    return entries
  }

  // The sign-in half of a resume, split out so the gate and the
  // credential check stay a readable preamble rather than one function
  // doing both.
  async #runStoredSignIn(credentials: LoginCredentials): Promise<boolean> {
    const acceptedBefore = this.#acceptedSignIns
    try {
      await this.#signIn(credentials)
      return true
    } catch (error) {
      return this.#reportResumeFailure(error, acceptedBefore)
    }
  }

  // The duration clock is `performance.now()`, not the wall clock: a
  // system-clock adjustment mid-request would otherwise report a
  // negative or wildly inflated `durationMs` to every observer. Same
  // verdict, same reason as `RetryGuard`'s window.
  async #runWithEvents<T>(
    context: { correlationId: string; method: string; url: string },
    runner: () => Promise<HttpResponse<T>>,
  ): Promise<HttpResponse<T>> {
    const startedAt = performance.now()
    this.events.emitStart(context)
    try {
      const response = await runner()
      this.events.emitComplete({
        ...context,
        durationMs: performance.now() - startedAt,
        status: response.status,
      })
      return response
    } catch (error) {
      this.events.emitError({
        ...context,
        durationMs: performance.now() - startedAt,
        error,
      })
      throw error
    }
  }

  // `''` is the cleared sentinel: the `@setting` accessor persists the
  // value and deletes the key outright when the host delegates `unset`.
  #setLoginBackoffUntil(until: number | null): void {
    this.loginBackoffUntil = until === null ? '' : String(until)
  }

  // The ONE place that decides what an accepted sign-in is still
  // entitled to do, on two independent questions.
  //
  // A SIGN-OUT landed while this one was in flight: `doAuthenticate` has
  // just re-established a session the user asked to end, so it is
  // cleared — UNLESS a sign-in has claimed the session since that
  // sign-out, in which case clearing would destroy what the claimant
  // established after its own `authenticate` reported success. Nothing
  // below runs either way: the stored pair is not this flight's to
  // write.
  //
  // A later sign-in STARTED: it is the user's more recent intention and
  // owns the stored pair, whichever of the two the server answered
  // first. Start order, never acceptance order — a background resume
  // that began first can be answered last, and counting acceptances
  // would suppress the explicit sign-in's epilogue instead of the
  // resume's.
  //
  // A superseded flight still RESOLVES: the server accepted its pair and
  // nothing failed. What no epilogue can undo is the session store —
  // `doAuthenticate` replaces it wholesale — so the next request settles
  // it, serving or answering 401 and re-authenticating over the stored
  // pair, which these two guards keep as the newer one.
  async #settleAcceptedSignIn(
    credentials: LoginCredentials,
    epoch: number,
    sequence: number,
  ): Promise<void> {
    if (this.#logOutEpoch !== epoch) {
      // Started BEFORE the sign-out: whatever its own doAuthenticate
      // wrote is a session the user asked to end, and this flight never
      // claims — so two of them in the air both clear their material,
      // the first one's discard excusing nothing for the second.
      if (!this.#hasAcceptedSinceLogOut) {
        this.#discardRacedSignIn()
      }
      return
    }
    // Began after the last sign-out and was accepted: a claim, whether
    // or not a later sign-in supersedes it just below.
    this.#hasAcceptedSinceLogOut = true
    if (this.#signInSequence !== sequence) {
      return
    }
    await this.#applyAcceptedLogin(credentials)
  }

  // A refusal the wire worded — a throttle or a definitive one. A
  // throttle says nothing about the pair, so its window keeps the
  // retry: the deferred retry can itself be throttled, and without this
  // the client would go dormant the moment it fires and fails. A
  // DEFINITIVE refusal is recorded as a verdict on the stored
  // credential — what lets the loss-surfacing paths see a dead
  // credential behind a session the refusal deliberately did not clear;
  // the next ACCEPTED sign-in lifts it — and PARKS the pair: replaying it
  // every window for the life of the process is the hammering the
  // disarm-on-refusal verdict exists to prevent. No retry, and the loss
  // is announced HERE: a refusal found by a deferred retry has no sync
  // cycle after it to settle on, since the heartbeat was never armed.
  #settleRefusedResume(error: AuthenticationError): void {
    if (error instanceof AuthenticationThrottledError) {
      this.#deferResumeToBackoffDeadline()
      return
    }
    this.#isCredentialRefused = true
    this.#emitAuthenticationLostOnce()
  }

  // Sync-cycle epilogue, split on the logOut epoch. A logOut that
  // landed while the cycle was in flight: its request completed with
  // the pre-sign-out session and repopulated the registry — re-run the
  // wipe so the sign-out sticks, and leave the timer disarmed.
  // Unauthenticated with nothing to recover from (e.g. a settings page
  // probing a never-configured API) stays silent AND disarmed. The
  // signed-in read is the RECORDED verdict, not the bare session: a
  // stored credential the server has definitively refused falls
  // through to the loss branch even while a stale session keeps
  // `isAuthenticated()` reading `true`.
  #settleSyncCycle(epoch: number): void {
    if (this.#logOutEpoch !== epoch) {
      this.clearPersistedSession()
      this.clearRegistry()
      return
    }
    if (this.isSessionServable()) {
      this.#markLossRecovered()
      this.#syncManager.planNext()
      return
    }
    this.#settleUnservableCycle()
  }

  // The epilogue of a cycle that ended without a servable session.
  // Definitive: rescheduling would hammer the account with a doomed
  // sign-in every cycle, so stay disarmed and surface the loss instead —
  // a successful authenticate() re-arms the sync through its enforced
  // post-auth registry sync. Not definitive: a retry is scheduled (a
  // transient failure's minute, a throttle's window) and owns the
  // recovery, or nothing has tried yet and the heartbeat must — never a
  // silent dormancy, never a loss announced over credentials nobody
  // refused. Nothing to recover from (an unconfigured instance probed by
  // a settings page) stays silent AND disarmed.
  #settleUnservableCycle(): void {
    if (this.#isLossDefinitive()) {
      this.#emitAuthenticationLostOnce()
      return
    }
    if (this.#hasRecoverableState() && !this.#backoffRetry.isActive) {
      this.#syncManager.planNext()
    }
  }

  // The same subject the recovery closes, built from the request
  // context rather than from the error's own snapshot: the transport
  // redacts that snapshot with whatever engine it was built with, and
  // two spellings of one url would open a streak that never closes.
  #shouldReportRequestFailure(
    method: string,
    url: string,
    error: unknown,
  ): boolean {
    // Only what the pipeline REPORTS is streaked: a transport rejection
    // it stays quiet about would otherwise open a silent streak and
    // earn a recovery line for failures the log never showed. A
    // subclass that silences an endpoint inside `logError` is judged
    // here as an `HttpError` all the same — its recovery line still
    // lands, the honest limit of that override.
    return (
      isHttpError(error) &&
      this.#failureStreaks.shouldReport(
        requestSubject(method, this.#redaction.redactUrl(url)),
        failureReason(error),
      )
    )
  }

  // The sign-in round-trip and what follows an accepted one, for both
  // callers: a sign-in the user asked for and the restore of a stored
  // pair. Each writes its own line on a failure.
  async #signIn(credentials: LoginCredentials): Promise<void> {
    const epoch = this.#logOutEpoch
    const sequence = this.#nextSignInTicket()
    try {
      await this.doAuthenticate(credentials)
    } catch (error) {
      this.#armLoginBackoff(error)
      throw error
    }
    // The sign-in round-trip is ACCEPTED from here on, and nothing
    // below can un-accept it: `#finishLogin` may still reject, but on
    // the registry, never on the credential.
    this.#acceptedSignIns += 1
    await this.#settleAcceptedSignIn(credentials, epoch, sequence)
  }

  // The innermost wrapper around the raw dispatch, on reads only (a
  // GET, or a POST the caller declared idempotent): a retry re-sends a
  // read, never a write.
  #transientRetryPolicy(context: RequestLifecycleContext): ResiliencePolicy {
    return new TransientRetryPolicy(
      {
        onRetry: (
          retryAttempt: number,
          error: unknown,
          delayMs: number,
        ): void => {
          // The URL is request material like any other: a token can
          // ride inline in its query (`?code=…`), so it goes through
          // the vocabulary before reaching the log line. The cause is
          // named: a retried read is as often a transport failure as
          // a server status, and a host never reached is no server
          // error.
          this.logger.log(
            `Transient failure on ${this.#redaction.redactUrl(context.url)} (${failureCauseChain(error)}): retry ${String(retryAttempt)} in ${String(Math.round(delayMs))} ms`,
          )
          this.events.emitRetry({
            ...context,
            attempt: retryAttempt,
            delayMs,
            error,
          })
        },
      },
      this.abortSignal,
    )
  }
}
