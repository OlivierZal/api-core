import {
  type Mock,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'

import type { Logger, SettingManager } from '../../src/api/types.ts'
import type { LoginCredentials } from '../../src/types/index.ts'
import {
  type SessionAPIConfig,
  type SessionAPIOptions,
  SessionAPI,
} from '../../src/api/session-api.ts'
import {
  AuthenticationError,
  AuthenticationThrottledError,
  RegistrySyncError,
} from '../../src/errors/index.ts'
import {
  type HttpResponse,
  HttpClient,
  HttpError,
} from '../../src/http/index.ts'
import { FAILURE_REMINDER_INTERVAL_MS } from '../../src/observability/failure-streaks.ts'
import { createRedaction, REDACTED } from '../../src/observability/index.ts'
import { Temporal } from '../../src/temporal.ts'
import {
  cast,
  createHttpError,
  createLogger,
  createServerError,
  createUnauthorizedError,
  mockFetchResponse,
  mockTemporalNowInstant,
} from '../../src/testing/index.ts'
import { MS_PER_MINUTE, MS_PER_SECOND } from '../../src/time-units.ts'

// The throttle cap `session-api.ts` bounds a deferred retry by.
const THROTTLE_CAP_MINUTES = 120

type FetchInit = NonNullable<Parameters<typeof fetch>[1]>

interface Store {
  readonly get: Mock<(key: string) => string | null | undefined>
  readonly manager: SettingManager
  readonly set: Mock<(key: string, value: string) => void>
  readonly unset: Mock<(key: string) => void>
  readonly values: Map<string, string>
}

/**
 * Consumer-defined sync payload, standing in for the SDKs' own.
 */
interface SyncParams {
  readonly ids?: string[] | undefined
}

const BASE_URL = 'https://session.test/api'

const EXPIRY = '2030-01-01T00:00:00Z'

const CLOCK_BEFORE = '2026-01-01T00:00:00Z'
const CLOCK_AFTER = '2025-01-01T00:00:00Z'

const CREDENTIALS: LoginCredentials = {
  password: 'secret',
  username: 'user@example.test',
}

const HTTP_OK = 200
const HTTP_BAD_REQUEST = 400
const HTTP_UNAUTHORIZED = 401
const HTTP_TOO_MANY_REQUESTS = 429
const HTTP_NOT_FOUND = 404

const HTTP_SERVER_ERROR = 500
// A 5xx outside the read-retry set (500/502/503/504): one response is
// the whole exchange of a GET, which these suites count on.
const HTTP_NOT_IMPLEMENTED = 501
const HTTP_BAD_GATEWAY = 502

// An SDK-style credential key and its value, standing in for the
// consuming SDKs' own (`x-gizwits-user-token`, `contextkey`): outside
// the base vocabulary on purpose, so only the injected engine can mask
// it.
const VENDOR_TOKEN_KEY = 'x-vendor-token'
const VENDOR_SECRET = 'vendor-secret-value'

// An SDK-style personal-data key and its value, standing in for the
// consuming SDKs' own (`givenDisplayName`, `dev_alias`): a string the
// user typed, which names no credential and so passes every tier but
// the one the SDK declares.
const DISPLAY_NAME_KEY = 'givenDisplayName'
const DISPLAY_NAME = 'Living room'

const REJECTED_MESSAGE = 'Vendor rejected the credentials'

const CONCURRENT_CALLERS = 4
const RATE_LIMIT_HOURS = 2
const BACKOFF_FAILURE_MS = 900_000
const BACKOFF_THROTTLE_MS = 7_200_000
const RETRY_WINDOW_MS = 2000
const ANNOUNCED_MINUTES = 60
const ABSURD_HOURS = 9

const mockFetch = vi.fn<typeof fetch>()
vi.stubGlobal('fetch', mockFetch)

const respondWith = (status: number): void => {
  mockFetch.mockResolvedValueOnce(mockFetchResponse({ ok: true }, {}, status))
}

// An explicit list NARROWS the default fake set (which already fakes
// `performance`, `hrtime`, and `Temporal` where the runtime has one) to
// the clocks the hold clauses read: the timers, `Date`, and the
// monotonic `performance` the sync manager keeps its deadlines on.
const fakeClocks: Parameters<typeof vi.useFakeTimers>[0] = {
  toFake: [
    'setTimeout',
    'clearTimeout',
    'setImmediate',
    'clearImmediate',
    'setInterval',
    'clearInterval',
    'Date',
    'performance',
  ],
}

// A response that lands only when the test says so, to hold a request
// in flight across a timer deadline.
const gateFetch = (): PromiseWithResolvers<undefined> => {
  const gate = Promise.withResolvers<undefined>()
  mockFetch.mockImplementationOnce(async () => {
    await gate.promise
    return mockFetchResponse({ ok: true }, {}, HTTP_OK)
  })
  return gate
}

const createStore = (hasUnset = true): Store => {
  const values = new Map<string, string>()
  const get = vi.fn<(key: string) => string | null | undefined>((key) =>
    values.get(key),
  )
  const set = vi.fn<(key: string, value: string) => void>((key, value) => {
    values.set(key, value)
  })
  const unset = vi.fn<(key: string) => void>((key) => {
    values.delete(key)
  })
  return {
    get,
    manager: hasUnset ? { get, set, unset } : { get, set },
    set,
    unset,
    values,
  }
}

const withCredentials = (store: Store): Store => {
  store.values.set('username', CREDENTIALS.username)
  store.values.set('password', CREDENTIALS.password)
  return store
}

const sortedKeys = (calls: [string, ...unknown[]][]): string[] =>
  [...new Set(calls.map(([key]) => key))].toSorted((left, right) =>
    left.localeCompare(right),
  )

/**
 * Concrete stand-in for a consuming SDK: it implements the thirteen
 * seam members over a minimal in-memory protocol (a token, an expiry, a
 * registry) and re-exposes the protected template members so the suite
 * can drive them exactly as a subclass does.
 */
class Harness extends SessionAPI<SyncParams> {
  public authError?: Error | undefined

  public authGate?: Promise<void> | undefined

  public autoSyncError?: Error | undefined

  // Every config that crossed the transport boundary, so a suite can
  // prove what never did.
  public readonly dispatched: Record<string, unknown>[] = []

  public enforceError?: Error | undefined

  public enforceGate?: Promise<void> | undefined

  public isReauthenticated = false

  public onDoAuthenticate?: (() => void) | undefined

  public onEnforceRegistrySync?: (() => void) | undefined

  public onPerformSessionRefresh?: (() => Promise<void>) | undefined

  public onReauthenticate?: (() => void) | undefined

  public onReuseSucceeded?: (() => void) | undefined

  public refreshError?: Error | undefined

  public readonly registry: string[] = []

  public requiresSessionRefresh = false

  // Ordered trace of the hooks the template actually called.
  public readonly seen: string[] = []

  // Heatzy's and `melcloud` Home's wiring: the session the server just
  // refused is cleared before the reactive recovery runs.
  public shouldClearRefusedSession = false

  // The SDKs' `doAuthenticate` wiring: the rejection is narrowed through
  // the protected `toAuthFailure` where the wire means an auth failure,
  // and rethrown verbatim otherwise.
  public shouldNarrowAuthFailures = false

  // `melcloud` Classic's wiring: its reactive recovery IS
  // `resumeSession`, taken with the rejected credential still standing.
  public shouldReauthenticateViaResume = false

  public shouldReuseSucceed = true

  public syncRegistryGate?: Promise<void> | undefined

  public token = ''

  // The one boot-time wire failure both registry hooks meet — the
  // enforced sync propagates it, the probe swallows it.
  public wireError?: Error | undefined

  public get isRateLimited(): boolean {
    return this.rateLimitGate?.isPaused === true
  }

  public constructor(
    config: SessionAPIConfig<SyncParams> = {},
    options: Partial<SessionAPIOptions> = {},
  ) {
    super(config, {
      defaultSyncIntervalMinutes: false,
      transport: new HttpClient({ baseURL: BASE_URL, timeout: 0 }),
      ...options,
    })
  }

  public applyNoCredentials(): void {
    this.applyCredentials()
  }

  public async bestEffortCycle(error: Error): Promise<string[]> {
    return this.runBestEffortSyncCycle(async () => this.strictCycle(error))
  }

  public async callDispatch(
    method: string,
    url: string,
    config?: Record<string, unknown>,
  ): Promise<void> {
    await this.dispatch(method, url, config)
  }

  public async callEnsureSession(): Promise<void> {
    await this.ensureSession()
  }

  public callIsSessionServable(): boolean {
    return this.isSessionServable()
  }

  public callLogError(error: unknown): void {
    this.logError(error)
  }

  public async callRequest(
    method: string,
    url: string,
    config?: Record<string, unknown>,
  ): Promise<number> {
    const { status } = await this.request(method, url, config)
    return status
  }

  public async callTryReuseSession(): Promise<boolean> {
    return this.tryReuseSession()
  }

  // Mutable-array shape (melcloud's `fetch()`): the element type must
  // survive the best-effort wrapper's empty fallback unchanged.
  public async fetchMutable(): Promise<string[]> {
    return this.runBestEffortSyncCycle(async () =>
      this.runSyncCycle(async () => {
        await Promise.resolve()
        return [...this.registry]
      }),
    )
  }

  // Readonly-array shape (heatzy's `fetch()`): same two templates, same
  // call sites, a stricter element type.
  public async fetchReadonly(): Promise<readonly string[]> {
    return this.runBestEffortSyncCycle(async () =>
      this.runSyncCycle(async (): Promise<readonly string[]> => {
        await Promise.resolve()
        return this.registry
      }),
    )
  }

  public isAuthenticated(): boolean {
    return this.token !== ''
  }

  public normalizeFailure(
    error: unknown,
    message: string,
  ): AuthenticationError | null {
    return this.toAuthFailure(error, message)
  }

  public readExpiry(): string {
    return this.expiry
  }

  public storeCredentials(username?: string, password?: string): void {
    this.applyCredentials(username, password)
  }

  public async strictCycle(error: Error): Promise<string[]> {
    return this.runSyncCycle(async (): Promise<string[]> => {
      await Promise.resolve()
      throw error
    })
  }

  public writeExpiry(value: string): void {
    this.expiry = value
  }

  protected clearPersistedSession(): void {
    this.seen.push('clearPersistedSession')
    this.token = ''
    this.expiry = ''
  }

  protected clearRegistry(): void {
    this.seen.push('clearRegistry')
    this.registry.length = 0
  }

  protected override async dispatch<T = unknown>(
    method: string,
    url: string,
    config: Record<string, unknown> = {},
  ): Promise<HttpResponse<T>> {
    this.dispatched.push(config)
    return super.dispatch<T>(method, url, config)
  }

  protected async doAuthenticate(credentials: LoginCredentials): Promise<void> {
    this.seen.push('doAuthenticate')
    await (this.authGate ?? Promise.resolve())
    this.onDoAuthenticate?.()
    if (this.authError !== undefined) {
      // The prescribed consumer shape: the narrowed error where the
      // wire means an auth failure, the original rethrown BARE
      // otherwise — never `?? error` (CLAUDE.md, the seam paragraph).
      const authError = this.shouldNarrowAuthFailures
        ? this.toAuthFailure(this.authError, REJECTED_MESSAGE)
        : null
      if (authError !== null) {
        throw authError
      }
      throw this.authError
    }
    this.token = `token:${credentials.username}`
    this.expiry = EXPIRY
  }

  // Failures PROPAGATE by contract: a sign-in must not resolve over an
  // empty registry.
  protected async enforceRegistrySync(): Promise<void> {
    this.seen.push('enforceRegistrySync')
    this.onEnforceRegistrySync?.()
    await (this.enforceGate ?? Promise.resolve())
    const failure = this.enforceError ?? this.wireError
    if (failure !== undefined) {
      throw failure
    }
    this.registry.push('device')
  }

  protected getAuthHeaders(): Record<string, string> {
    return this.token === '' ? {} : { 'x-session-token': this.token }
  }

  protected hasPersistedSession(): boolean {
    return this.token !== ''
  }

  protected needsSessionRefresh(): boolean {
    return this.requiresSessionRefresh
  }

  protected async performSessionRefresh(): Promise<void> {
    this.seen.push('performSessionRefresh')
    await (this.onPerformSessionRefresh?.() ?? Promise.resolve())
    if (this.refreshError !== undefined) {
      throw this.refreshError
    }
  }

  protected async reauthenticate(): Promise<boolean> {
    this.seen.push('reauthenticate')
    if (this.shouldClearRefusedSession) {
      this.clearPersistedSession()
    }
    this.onReauthenticate?.()
    if (this.shouldReauthenticateViaResume) {
      return this.resumeSession()
    }
    await Promise.resolve()
    return this.isReauthenticated
  }

  protected reuseSucceeded(): boolean {
    this.seen.push('reuseSucceeded')
    this.onReuseSucceeded?.()
    return this.shouldReuseSucceed
  }

  // Failures are LOGGED AND SWALLOWED by contract: the probe runs on
  // the boot path, where a network blip must degrade to "not
  // authenticated yet", never to a rejected `create()`. The auto-timer
  // drives this same hook (2.0.0); `autoSyncError` makes a tick throw so
  // the suite can watch the manager's own failure line.
  protected async syncRegistry(): Promise<void> {
    this.seen.push('syncRegistry')
    await (this.syncRegistryGate ?? Promise.resolve())
    if (this.wireError !== undefined) {
      this.logger.error('Failed to fetch devices:', this.wireError)
    }
    if (this.autoSyncError !== undefined) {
      throw this.autoSyncError
    }
  }
}

const seedSession = (harness: Harness): void => {
  harness.token = 'token:seeded'
}

// A signed-in client the server refuses, wired as heatzy and melcloud
// Home are: the refused session is cleared, then the reactive recovery
// runs, with whatever credentials the harness holds.
const refuseSession = async (harness: Harness): Promise<void> => {
  seedSession(harness)
  harness.shouldClearRefusedSession = true
  harness.shouldReauthenticateViaResume = true
  respondWith(HTTP_UNAUTHORIZED)

  await expect(harness.callRequest('get', '/devices')).rejects.toThrow(
    'Request failed with status code 401',
  )
}

const lastInit = (): FetchInit => {
  const init = mockFetch.mock.lastCall?.[1]
  if (init === undefined) {
    throw new TypeError('fetch was not called')
  }
  return init
}

const lastHeaders = (): Record<string, string> => cast(lastInit().headers)

const loggedLines = (logger: Logger): string[] =>
  vi.mocked(logger.log).mock.calls.map(([line]) => String(line))

describe(SessionAPI, () => {
  afterEach(() => {
    mockFetch.mockReset()
  })

  describe('construction', () => {
    it('defaults the logger to console when the host supplies none', () => {
      using harness = new Harness()

      expect(harness.logger).toBe(console)
    })

    it('leaves the logger unwrapped when no label is configured', () => {
      const logger = createLogger()
      using harness = new Harness({ logger })

      expect(harness.logger).toBe(logger)
    })

    it('prefixes every log line with the configured label', () => {
      const logger = createLogger()
      using harness = new Harness({ logger }, { logLabel: '[Test]' })

      harness.logger.log('hello')
      harness.logger.error('boom')

      expect(logger.log).toHaveBeenCalledWith('[Test]', 'hello')
      expect(logger.error).toHaveBeenCalledWith('[Test]', 'boom')
    })

    // The sync manager is a seat like any other: it receives the SAME
    // labelled logger, so a host running two labelled clients can tell
    // which one a diagnostic report's auto-sync line came from. (The
    // manager kept the RAW logger until 2026-09-05 — a deliberate
    // asymmetry preserved through the extraction's neutrality proof,
    // whose recorded deferral expired when both adoptions landed.)
    it('hands the auto-sync manager the labelled logger, like every other seat', async () => {
      const logger = createLogger()
      using harness = new Harness({ logger }, { logLabel: '[Test]' })
      const error = new Error('auto-sync broke')
      harness.autoSyncError = error
      vi.useFakeTimers()

      harness.setSyncInterval(1)
      await vi.advanceTimersByTimeAsync(MS_PER_MINUTE)
      vi.useRealTimers()

      expect(logger.error).toHaveBeenCalledWith(
        '[Test]',
        'Auto-sync failed:',
        error,
      )
    })

    // The no-label half of the same contract: a host that configures no
    // label (heatzy's shape) gets the raw logger unwrapped, so its
    // auto-sync failure line stays byte-identical to what it emitted
    // before the manager joined the labelled seats.
    it('keeps the auto-sync failure line unprefixed when no label is configured', async () => {
      const logger = createLogger()
      using harness = new Harness({ logger })
      const error = new Error('auto-sync broke')
      harness.autoSyncError = error
      vi.useFakeTimers()

      harness.setSyncInterval(1)
      await vi.advanceTimersByTimeAsync(MS_PER_MINUTE)
      vi.useRealTimers()

      expect(logger.error).toHaveBeenCalledWith('Auto-sync failed:', error)
    })

    it('builds no rate-limit rung when no window is configured', () => {
      using harness = new Harness()

      expect(harness.isRateLimited).toBe(false)
    })

    it('honours the caller sync interval over the subclass default', async () => {
      using harness = new Harness(
        { syncIntervalMinutes: 1 },
        { defaultSyncIntervalMinutes: false },
      )
      vi.useFakeTimers()
      seedSession(harness)

      await harness.fetchMutable()
      await vi.advanceTimersByTimeAsync(MS_PER_MINUTE)
      vi.useRealTimers()

      expect(harness.seen).toContain('syncRegistry')
    })
  })

  describe('persisted keys', () => {
    // The storage key IS the accessor name, resolved once at decoration
    // time. Hosts already hold values under these four strings, so a
    // rename here strands every installed user's credentials and their
    // login backoff.
    it('writes the four session fields under exactly their accessor names', async () => {
      const store = createStore()
      using harness = new Harness({ settingManager: store.manager })
      harness.authError = new AuthenticationError('rejected')

      harness.storeCredentials(CREDENTIALS.username, CREDENTIALS.password)
      harness.writeExpiry(EXPIRY)

      await expect(harness.authenticate(CREDENTIALS)).rejects.toThrow(
        'rejected',
      )

      expect(sortedKeys(store.set.mock.calls)).toStrictEqual([
        'expiry',
        'loginBackoffUntil',
        'password',
        'username',
      ])
      expect(store.values.get('username')).toBe(CREDENTIALS.username)
      expect(store.values.get('password')).toBe(CREDENTIALS.password)
      expect(store.values.get('expiry')).toBe(EXPIRY)
    })

    it('reads the same names back from the host store', () => {
      const store = createStore()
      store.values.set('expiry', EXPIRY)
      using harness = new Harness({ settingManager: store.manager })

      expect(harness.readExpiry()).toBe(EXPIRY)
      expect(store.get).toHaveBeenCalledWith('expiry')
    })

    it('deletes those names on sign-out when the host delegates unset', () => {
      const store = createStore()
      using harness = new Harness({ settingManager: store.manager })

      harness.storeCredentials(CREDENTIALS.username, CREDENTIALS.password)
      harness.writeExpiry(EXPIRY)
      harness.logOut()

      expect(sortedKeys(store.unset.mock.calls)).toStrictEqual([
        'expiry',
        'loginBackoffUntil',
        'password',
        'username',
      ])
      expect(store.values.size).toBe(0)
    })

    it('falls back to an empty string when the host cannot unset', () => {
      const store = createStore(false)
      using harness = new Harness({ settingManager: store.manager })

      harness.storeCredentials(CREDENTIALS.username, CREDENTIALS.password)
      harness.logOut()

      expect(store.values.get('username')).toBe('')
      expect(store.values.get('password')).toBe('')
    })

    it('keeps the in-memory field when no store is configured', () => {
      using harness = new Harness()

      harness.writeExpiry(EXPIRY)

      expect(harness.readExpiry()).toBe(EXPIRY)
    })

    it('leaves a field untouched when its argument is omitted', () => {
      const store = createStore()
      using harness = new Harness({ settingManager: store.manager })

      harness.applyNoCredentials()

      expect(store.set).not.toHaveBeenCalled()
    })
  })

  describe('login backoff', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      mockTemporalNowInstant()
    })

    afterEach(() => {
      vi.mocked(Temporal.Now.instant).mockRestore()
      vi.useRealTimers()
    })

    it('arms the backoff on a rejected sign-in', async () => {
      const store = createStore()
      const logger = createLogger()
      using harness = new Harness({ logger, settingManager: store.manager })
      harness.authError = new AuthenticationError('rejected')

      await expect(harness.authenticate(CREDENTIALS)).rejects.toThrow(
        'rejected',
      )

      expect(store.values.get('loginBackoffUntil')).toBe(
        String(Date.now() + BACKOFF_FAILURE_MS),
      )
      expect(logger.error).toHaveBeenCalledWith(
        'Automatic sign-ins paused for 15 minutes after a rejected login',
      )
    })

    it('does not arm the backoff on a transport failure', async () => {
      const store = createStore()
      using harness = new Harness({ settingManager: store.manager })
      harness.authError = new TypeError('fetch failed')

      await expect(harness.authenticate(CREDENTIALS)).rejects.toThrow(
        'fetch failed',
      )

      expect(store.values.has('loginBackoffUntil')).toBe(false)
    })

    // The gate guards the LOGIN, not the sync that follows it: the
    // server already accepted the credentials, so pausing sign-ins
    // would lock the user out over a registry problem.
    it('does not arm the backoff when the post-auth registry sync fails', async () => {
      const store = createStore()
      using harness = new Harness({ settingManager: store.manager })
      harness.enforceError = new AuthenticationError('registry refused')

      await expect(harness.authenticate(CREDENTIALS)).rejects.toThrow(
        RegistrySyncError,
      )

      expect(store.values.has('loginBackoffUntil')).toBe(false)
      expect(harness.isAuthenticated()).toBe(true)
    })

    it('widens the pause to the announced window on a throttle', async () => {
      const store = createStore()
      const logger = createLogger()
      using harness = new Harness({ logger, settingManager: store.manager })
      harness.authError = new AuthenticationThrottledError('throttled', {
        retryAfter: Temporal.Duration.from({ minutes: ANNOUNCED_MINUTES }),
      })

      await expect(harness.authenticate(CREDENTIALS)).rejects.toThrow(
        'throttled',
      )

      expect(store.values.get('loginBackoffUntil')).toBe(
        String(Date.now() + ANNOUNCED_MINUTES * MS_PER_MINUTE),
      )
      expect(logger.error).toHaveBeenCalledWith(
        'Automatic sign-ins paused for 60 minutes after a rejected login',
      )
    })

    it('caps an absurd announced window at the throttle ceiling', async () => {
      const store = createStore()
      using harness = new Harness({ settingManager: store.manager })
      harness.authError = new AuthenticationThrottledError('throttled', {
        retryAfter: Temporal.Duration.from({ hours: ABSURD_HOURS }),
      })

      await expect(harness.authenticate(CREDENTIALS)).rejects.toThrow(
        'throttled',
      )

      expect(store.values.get('loginBackoffUntil')).toBe(
        String(Date.now() + BACKOFF_THROTTLE_MS),
      )
    })

    it('falls back to the ceiling when the upstream announced no window', async () => {
      const store = createStore()
      using harness = new Harness({ settingManager: store.manager })
      harness.authError = new AuthenticationThrottledError('throttled')

      await expect(harness.authenticate(CREDENTIALS)).rejects.toThrow(
        'throttled',
      )

      expect(store.values.get('loginBackoffUntil')).toBe(
        String(Date.now() + BACKOFF_THROTTLE_MS),
      )
    })

    it('refuses an automatic resume while the pause holds', async () => {
      const store = withCredentials(createStore())
      store.values.set('loginBackoffUntil', String(Date.now() + MS_PER_MINUTE))
      using harness = new Harness({ settingManager: store.manager })

      await expect(harness.resumeSession()).resolves.toBe(false)
      expect(harness.seen).not.toContain('doAuthenticate')
    })

    // The gate refuses WITHOUT a wire call, so no sync cycle runs and
    // `planNext()` — the only thing that arms the heartbeat — is never
    // reached. A boot landing inside the window used to stay dormant
    // for the life of the process, having announced a loss it could
    // never retract, with nothing in the log to explain the silence.
    it('defers one restore to the deadline instead of going dormant', async () => {
      const store = withCredentials(createStore())
      const logger = createLogger()
      store.values.set('loginBackoffUntil', String(Date.now() + MS_PER_MINUTE))
      using harness = new Harness({ logger, settingManager: store.manager })

      await expect(harness.resumeSession()).resolves.toBe(false)

      expect(harness.seen).not.toContain('doAuthenticate')
      expect(logger.log).toHaveBeenCalledWith(
        expect.stringContaining('deferred for 1 min'),
      )

      await vi.advanceTimersByTimeAsync(MS_PER_MINUTE)

      expect(harness.seen).toContain('doAuthenticate')
    })

    // Nothing is stored after a refused first sign-in, so there is no
    // session to restore: announcing a deferred restore there sent a
    // diagnostic report's reader after a pair that did not exist, and
    // held a timer that could only fire on nothing.
    it('defers nothing when no pair is stored', async () => {
      const store = createStore()
      const logger = createLogger()
      store.values.set('loginBackoffUntil', String(Date.now() + MS_PER_MINUTE))
      using harness = new Harness({ logger, settingManager: store.manager })

      await expect(harness.resumeSession()).resolves.toBe(false)

      expect(logger.log).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    })

    it('defers a window once, however many resumes are refused', async () => {
      const store = withCredentials(createStore())
      const logger = createLogger()
      store.values.set('loginBackoffUntil', String(Date.now() + MS_PER_MINUTE))
      using harness = new Harness({ logger, settingManager: store.manager })

      await expect(harness.resumeSession()).resolves.toBe(false)
      await expect(harness.resumeSession()).resolves.toBe(false)

      expect(logger.log).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('Automatic sign-ins are paused'),
      )
    })

    // The deferred retry can itself be rejected, arming a fresh window.
    // Without a rearm there the client goes dormant again the moment
    // that one retry fires and fails — so the whole cycle is driven:
    // deferred, fired, rejected, deferred again.
    // A DEFINITIVE refusal parks the pair until the user signs in again:
    // replaying it every window for the life of the process is exactly
    // the hammering the disarm-on-refusal verdict exists to prevent.
    it('parks the pair after a definitive refusal instead of deferring a retry', async () => {
      const store = withCredentials(createStore())
      const logger = createLogger()
      using harness = new Harness({ logger, settingManager: store.manager })
      harness.authError = new AuthenticationError('rejected')

      await expect(harness.resumeSession()).resolves.toBe(false)

      expect(logger.log).not.toHaveBeenCalledWith(
        expect.stringContaining('Automatic sign-ins are paused'),
      )
    })

    // A throttle says nothing about the pair, so its window keeps the
    // retry — and the deferred retry can itself be throttled again.
    it('defers again when the deferred retry is itself throttled', async () => {
      const store = withCredentials(createStore())
      const logger = createLogger()
      store.values.set('loginBackoffUntil', String(Date.now() + MS_PER_MINUTE))
      using harness = new Harness({ logger, settingManager: store.manager })
      harness.authError = new AuthenticationThrottledError('throttled')

      await expect(harness.resumeSession()).resolves.toBe(false)

      expect(harness.seen).not.toContain('doAuthenticate')

      await vi.advanceTimersByTimeAsync(MS_PER_MINUTE)

      expect(harness.seen).toContain('doAuthenticate')
      expect(logger.log).toHaveBeenCalledTimes(2)
    })

    // `setTimeout` clamps a delay above 2^31-1 ms to ONE tick, so a
    // corrupt deadline far enough out would fire the retry immediately,
    // find the gate still shut and re-schedule — a hot loop. The delay
    // is bounded by the longest pause the code can legitimately arm.
    it('bounds an absurd deadline instead of firing at once', async () => {
      const store = withCredentials(createStore())
      store.values.set('loginBackoffUntil', String(Date.now() + 2 ** 40))
      using harness = new Harness({ settingManager: store.manager })

      await expect(harness.resumeSession()).resolves.toBe(false)

      await vi.advanceTimersByTimeAsync(MS_PER_MINUTE)

      expect(harness.seen).not.toContain('doAuthenticate')

      await vi.advanceTimersByTimeAsync(THROTTLE_CAP_MINUTES * MS_PER_MINUTE)

      expect(harness.seen).not.toContain('doAuthenticate')
    })

    // A transient failure — a transport blip, a server error the wire did
    // not word as a refusal — says nothing about the pair: it is retried
    // a minute later instead of parked, and no loss is announced. Until
    // 2.4.0 it scheduled nothing, and the cycle after it announced a loss
    // and disarmed for the life of the process (field report 2026-11-07).
    it('retries a transient resume failure a minute later, announcing nothing', async () => {
      const store = withCredentials(createStore())
      const onAuthenticationLost = vi.fn<() => void>()
      using harness = new Harness({
        events: { onAuthenticationLost },
        settingManager: store.manager,
      })
      harness.authError = new TypeError('fetch failed')

      await expect(harness.resumeSession()).resolves.toBe(false)

      expect(store.values.get('loginBackoffUntil')).toBe(
        String(Date.now() + MS_PER_MINUTE),
      )
      expect(onAuthenticationLost).not.toHaveBeenCalled()

      harness.authError = undefined
      await vi.advanceTimersByTimeAsync(MS_PER_MINUTE)

      expect(
        harness.seen.filter((hook) => hook === 'doAuthenticate'),
      ).toHaveLength(2)
      expect(harness.isAuthenticated()).toBe(true)
    })

    // The window would otherwise write a line a minute for as long as
    // the outage lasts: the episode is one streak, closed by the sign-in
    // that ends it.
    it('logs a failing restore once per streak and closes it on the accepted sign-in', async () => {
      const store = withCredentials(createStore())
      const logger = createLogger()
      using harness = new Harness({ logger, settingManager: store.manager })
      harness.authError = new TypeError('fetch failed')

      await harness.resumeSession()
      await vi.advanceTimersByTimeAsync(MS_PER_MINUTE)
      harness.authError = undefined
      await vi.advanceTimersByTimeAsync(MS_PER_MINUTE)

      expect(
        vi
          .mocked(logger.error)
          .mock.calls.filter(([label]) =>
            String(label).startsWith(
              'Session resume failed, retried every minute:',
            ),
          ),
      ).toHaveLength(1)
      expect(logger.log).toHaveBeenCalledWith(
        'Signed in again after 2 failed attempts',
      )
    })

    // A refusal found by a deferred retry has no sync cycle after it —
    // the heartbeat was never armed — so the refusal announces itself.
    // A boot inside the window announces nothing: a retry is planned.
    it('announces a refusal that a deferred retry finds', async () => {
      const store = withCredentials(createStore())
      store.values.set('loginBackoffUntil', String(Date.now() + MS_PER_MINUTE))
      const onAuthenticationLost = vi.fn<() => void>()
      using harness = new Harness({
        events: { onAuthenticationLost },
        settingManager: store.manager,
      })

      await harness.initialize()

      expect(onAuthenticationLost).not.toHaveBeenCalled()

      harness.authError = new AuthenticationError('rejected')
      await vi.advanceTimersByTimeAsync(MS_PER_MINUTE)

      expect(onAuthenticationLost).toHaveBeenCalledTimes(1)
    })

    // A scheduled retry owns the recovery: the cycle that ends
    // unauthenticated meanwhile does not re-arm the heartbeat as well.
    it('leaves the recovery to the scheduled retry instead of re-arming the heartbeat', async () => {
      const store = withCredentials(createStore())
      using harness = new Harness({
        settingManager: store.manager,
        syncIntervalMinutes: 1,
      })
      harness.authError = new TypeError('fetch failed')
      await harness.resumeSession()

      await harness.fetchMutable()
      await vi.advanceTimersByTimeAsync(MS_PER_MINUTE)

      expect(harness.seen).not.toContain('syncRegistry')
    })

    // The pause is over, so the retry has nothing left to do — letting
    // it fire would spend a sign-in round-trip against the endpoint the
    // upstream throttles hardest.
    it('drops the deferred restore once a sign-in is accepted', async () => {
      const store = withCredentials(createStore())
      store.values.set('loginBackoffUntil', String(Date.now() + MS_PER_MINUTE))
      using harness = new Harness({ settingManager: store.manager })

      await expect(harness.resumeSession()).resolves.toBe(false)

      await harness.authenticate(CREDENTIALS)
      const signIns = harness.seen.filter((step) => step === 'doAuthenticate')

      await vi.advanceTimersByTimeAsync(MS_PER_MINUTE)

      expect(
        harness.seen.filter((step) => step === 'doAuthenticate'),
      ).toStrictEqual(signIns)
    })

    it('drops the deferred restore on an explicit sign-out', async () => {
      const store = withCredentials(createStore())
      store.values.set('loginBackoffUntil', String(Date.now() + MS_PER_MINUTE))
      using harness = new Harness({ settingManager: store.manager })

      await expect(harness.resumeSession()).resolves.toBe(false)

      harness.logOut()

      await vi.advanceTimersByTimeAsync(MS_PER_MINUTE)

      expect(harness.seen).not.toContain('doAuthenticate')
    })

    it('drops the deferred restore on disposal', async () => {
      const store = withCredentials(createStore())
      store.values.set('loginBackoffUntil', String(Date.now() + MS_PER_MINUTE))
      const harness = new Harness({ settingManager: store.manager })

      await expect(harness.resumeSession()).resolves.toBe(false)

      harness[Symbol.dispose]()

      await vi.advanceTimersByTimeAsync(MS_PER_MINUTE)

      expect(harness.seen).not.toContain('doAuthenticate')
    })

    it('resumes once the pause has elapsed', async () => {
      const store = withCredentials(createStore())
      store.values.set('loginBackoffUntil', String(Date.now() - 1))
      using harness = new Harness({ settingManager: store.manager })

      await expect(harness.resumeSession()).resolves.toBe(true)
    })

    it('reads a corrupt deadline as no pause at all', async () => {
      const store = withCredentials(createStore())
      store.values.set('loginBackoffUntil', 'not-a-number')
      using harness = new Harness({ settingManager: store.manager })

      await expect(harness.resumeSession()).resolves.toBe(true)
    })

    it('clears the pause once a sign-in is accepted', async () => {
      const store = createStore()
      store.values.set('loginBackoffUntil', String(Date.now() + MS_PER_MINUTE))
      using harness = new Harness({ settingManager: store.manager })

      await harness.authenticate(CREDENTIALS)

      expect(store.values.has('loginBackoffUntil')).toBe(false)
    })
  })

  describe('a superseded sign-in', () => {
    // `#finishLogin` asked "did a logOut land after me?" and used the
    // answer for "is what I stored still current?". The two diverge the
    // moment ANOTHER sign-in is accepted after this one started, and
    // there is no mutual exclusion between an explicit `authenticate`
    // and the memoized resume.
    it('does not wipe the session a newer sign-in established', async () => {
      const store = createStore()
      using harness = new Harness({ settingManager: store.manager })
      const gate = Promise.withResolvers<undefined>()
      harness.authGate = gate.promise
      const stale = harness.authenticate({
        password: 'pwA',
        username: 'a@example.com',
      })
      await Promise.resolve()
      harness.authGate = undefined
      harness.logOut()
      await harness.authenticate({ password: 'pwB', username: 'b@example.com' })
      gate.resolve(undefined)
      await stale

      expect(store.values.get('username')).toBe('b@example.com')
      expect(store.values.get('password')).toBe('pwB')
    })

    // The inverse ordering, and the one a count-based guard suppresses:
    // the later-STARTED sign-in is answered second. It is still the
    // user's more recent intention, so it must own the stored pair and
    // run its epilogue — a background resume that began first and was
    // accepted last must not take the result from it.
    // A sign-out lands, then a later sign-in STARTS and is refused. The
    // superseded flight is the only one to have claimed the session
    // since, so its own `doAuthenticate` must not leave a live session
    // standing behind an explicit sign-out.
    it('clears a session re-established behind a sign-out nothing newer claimed', async () => {
      const store = withCredentials(createStore())
      using harness = new Harness({ settingManager: store.manager })
      const gate = Promise.withResolvers<undefined>()
      harness.authGate = gate.promise
      const stale = harness.authenticate({
        password: 'pwA',
        username: 'a@example.com',
      })
      await Promise.resolve()
      harness.logOut()
      harness.authGate = undefined
      harness.authError = new AuthenticationError('rejected')

      await expect(
        harness.authenticate({ password: 'pwB', username: 'b@example.com' }),
      ).rejects.toThrow('rejected')

      harness.authError = undefined
      gate.resolve(undefined)
      await stale

      expect(harness.isAuthenticated()).toBe(false)
      // Twice: the sign-out itself, then the raced flight discarding the
      // session its own `doAuthenticate` had just re-established.
      expect(
        harness.seen.filter((step) => step === 'clearPersistedSession'),
      ).toHaveLength(2)
      expect(store.values.has('username')).toBe(false)
    })

    // Two sign-ins in the air when the sign-out lands, both answered
    // after it. Neither claimed the session SINCE the sign-out, so each
    // must clear what its own doAuthenticate re-established — the flag
    // the first, losing flight sets must not excuse the second.
    it('clears every session re-established behind a sign-out when none claimed it since', async () => {
      const store = withCredentials(createStore())
      using harness = new Harness({ settingManager: store.manager })
      // Two gates, released one after the other: the second flight must
      // be answered AFTER the first one's epilogue has run, or both
      // session writes land before either epilogue and the first clear
      // wipes both — the shape a single gate produces, which hides the
      // gap.
      const firstGate = Promise.withResolvers<undefined>()
      const secondGate = Promise.withResolvers<undefined>()
      harness.authGate = firstGate.promise
      const first = harness.authenticate({
        password: 'pwA',
        username: 'a@example.com',
      })
      harness.authGate = secondGate.promise
      const second = harness.authenticate({
        password: 'pwB',
        username: 'b@example.com',
      })
      await Promise.resolve()
      harness.logOut()

      firstGate.resolve(undefined)
      await first
      secondGate.resolve(undefined)
      await second

      expect(harness.isAuthenticated()).toBe(false)
    })

    it('lets the later sign-in win even when it is answered second', async () => {
      const store = createStore()
      using harness = new Harness({ settingManager: store.manager })
      const gate = Promise.withResolvers<undefined>()
      const earlier = harness.authenticate({
        password: 'pwA',
        username: 'a@example.com',
      })
      await Promise.resolve()
      harness.authGate = gate.promise
      const later = harness.authenticate({
        password: 'pwB',
        username: 'b@example.com',
      })

      await earlier

      gate.resolve(undefined)
      await later

      expect(store.values.get('username')).toBe('b@example.com')
      expect(store.values.get('password')).toBe('pwB')
    })

    it('does not restore the pair a newer sign-in replaced', async () => {
      const store = createStore()
      using harness = new Harness({ settingManager: store.manager })
      const gate = Promise.withResolvers<undefined>()
      harness.authGate = gate.promise
      const stale = harness.authenticate({
        password: 'pwA',
        username: 'a@example.com',
      })
      await Promise.resolve()
      harness.authGate = undefined
      await harness.authenticate({ password: 'pwB', username: 'b@example.com' })
      gate.resolve(undefined)
      await stale

      expect(store.values.get('username')).toBe('b@example.com')
      expect(store.values.get('password')).toBe('pwB')
    })
  })

  describe('authenticate', () => {
    it('persists the pair and enforces the post-auth sync', async () => {
      const store = createStore()
      using harness = new Harness({ settingManager: store.manager })

      await harness.authenticate(CREDENTIALS)

      expect(harness.seen).toStrictEqual([
        'doAuthenticate',
        'enforceRegistrySync',
      ])
      expect(store.values.get('username')).toBe(CREDENTIALS.username)
      expect(harness.registry).toStrictEqual(['device'])
    })

    it('leaves the stored pair untouched when the server refuses', async () => {
      const store = createStore()
      store.values.set('username', 'previous@example.test')
      store.values.set('password', 'previous')
      using harness = new Harness({ settingManager: store.manager })
      harness.authError = new AuthenticationError('rejected')

      await expect(harness.authenticate(CREDENTIALS)).rejects.toThrow(
        'rejected',
      )

      expect(store.values.get('username')).toBe('previous@example.test')
      expect(store.values.get('password')).toBe('previous')
    })

    // A host shows its user a sentence of its own and drops the error, so
    // the reason reaches a diagnostic report here or nowhere: a refused
    // sign-in used to leave the pause line alone, which reads the same
    // whatever the server said.
    it.each([
      {
        line: 'Sign-in did not complete: AuthenticationError: Wrong password.',
        scenario: 'the server refused',
        fail: (harness: Harness): void => {
          harness.authError = new AuthenticationError('Wrong password.')
        },
      },
      {
        line: 'Sign-in did not complete: TypeError: fetch failed',
        scenario: 'no server answered',
        fail: (harness: Harness): void => {
          harness.authError = new TypeError('fetch failed')
        },
      },
      {
        line: 'Sign-in did not complete: RegistrySyncError: Signed in, but the registry could not be verified — caused by HttpError: Status 503',
        scenario: 'the server took, its registry then unread',
        fail: (harness: Harness): void => {
          harness.enforceError = createServerError(503)
        },
      },
    ])('writes one line on a sign-in $scenario', async ({ fail, line }) => {
      const logger = createLogger()
      using harness = new Harness({
        logger,
        settingManager: createStore().manager,
      })
      fail(harness)

      await expect(harness.authenticate(CREDENTIALS)).rejects.toThrow(Error)

      expect(
        vi
          .mocked(logger.error)
          .mock.calls.filter(([label]) =>
            String(label).startsWith('Sign-in did not complete:'),
          ),
      ).toStrictEqual([[line]])
    })

    it('keeps the error object of a sign-in that broke on a programming error', async () => {
      const logger = createLogger()
      using harness = new Harness({
        logger,
        settingManager: createStore().manager,
      })
      const error = new Error('login code broke')
      harness.authError = error

      await expect(harness.authenticate(CREDENTIALS)).rejects.toThrow(error)

      expect(logger.error).toHaveBeenCalledWith(
        'Sign-in did not complete:',
        error,
      )
    })

    // The explicit sign-out always wins over the work it overlapped.
    it('discards a sign-in that a sign-out raced', async () => {
      const store = createStore()
      using harness = new Harness({ settingManager: store.manager })
      harness.onDoAuthenticate = (): void => {
        harness.logOut()
      }

      await harness.authenticate(CREDENTIALS)

      expect(harness.isAuthenticated()).toBe(false)
      expect(harness.seen).not.toContain('enforceRegistrySync')
      expect(store.values.size).toBe(0)
    })
  })

  describe('resumeSession', () => {
    it('reports no persisted credentials as a silent false', async () => {
      using harness = new Harness()

      await expect(harness.resumeSession()).resolves.toBe(false)
      expect(harness.seen).not.toContain('doAuthenticate')
    })

    it('reports a missing password as no credentials', async () => {
      const store = createStore()
      store.values.set('username', CREDENTIALS.username)
      using harness = new Harness({ settingManager: store.manager })

      await expect(harness.resumeSession()).resolves.toBe(false)
    })

    it('reports a missing username as no credentials', async () => {
      const store = createStore()
      store.values.set('password', CREDENTIALS.password)
      using harness = new Harness({ settingManager: store.manager })

      await expect(harness.resumeSession()).resolves.toBe(false)
    })

    it('logs and swallows a rejected sign-in', async () => {
      const store = withCredentials(createStore())
      const logger = createLogger()
      using harness = new Harness({ logger, settingManager: store.manager })
      harness.authError = new AuthenticationError('rejected')

      await expect(harness.resumeSession()).resolves.toBe(false)
      expect(logger.error).toHaveBeenCalledWith(
        'Session resume failed: AuthenticationError: rejected',
      )
      // The restore words its own failure: the line of a sign-in the
      // user asked for would say the same thing twice.
      expect(logger.error).not.toHaveBeenCalledWith(
        expect.stringContaining('Sign-in did not complete'),
      )
    })

    // A refused credential is a failure this package has a class for,
    // so its line names the cause chain and carries no stack; a sign-in
    // that threw a programming error keeps the error object, whose
    // stack is the one thing that locates the bug — and, being no
    // refusal, is retried every minute rather than parked.
    it('keeps the error object when the sign-in failed on a programming error', async () => {
      const store = withCredentials(createStore())
      const logger = createLogger()
      using harness = new Harness({ logger, settingManager: store.manager })
      const error = new Error('login code broke')
      harness.authError = error

      await expect(harness.resumeSession()).resolves.toBe(false)
      expect(logger.error).toHaveBeenCalledWith(
        'Session resume failed, retried every minute:',
        error,
      )
    })

    // One of the two shapes the catch judges — by the SIGN-IN
    // ROUND-TRIP, not by the throw: an ACCEPTED credential whose
    // enforced registry cycle then threw IS a resume, because the
    // session it established stands. A `false` here would have
    // `initialize()` emit a spurious `onAuthenticationLost`, prompting
    // the user to re-enter credentials that had just worked.
    it('reports an accepted sign-in as a resume even when the enforced sync throws', async () => {
      const store = withCredentials(createStore())
      using harness = new Harness({ settingManager: store.manager })
      harness.enforceError = new Error('registry broke')

      await expect(harness.resumeSession()).resolves.toBe(true)
    })

    // The wrap adds the verdict's type, not the bug's location: an
    // enforced sync that threw a programming error is logged as the
    // object, so the stack under its cause locates the bug.
    it('keeps the error object when the enforced sync failed on a programming error', async () => {
      const store = withCredentials(createStore())
      const logger = createLogger()
      using harness = new Harness({ logger, settingManager: store.manager })
      const bug = new TypeError(
        "Cannot read properties of undefined (reading 'Devices')",
      )
      harness.enforceError = bug

      await expect(harness.resumeSession()).resolves.toBe(true)
      expect(logger.error).toHaveBeenCalledWith(
        'Session resume failed:',
        expect.objectContaining({ cause: bug, name: 'RegistrySyncError' }),
      )
    })

    // An enforced sync the server refused is a condition the wrap
    // carries: one line, the refusal named under it.
    it('logs an enforced sync the server refused as one line naming the refusal', async () => {
      const store = withCredentials(createStore())
      const logger = createLogger()
      using harness = new Harness({ logger, settingManager: store.manager })
      harness.enforceError = createServerError(503)

      await expect(harness.resumeSession()).resolves.toBe(true)
      expect(logger.error).toHaveBeenCalledWith(
        'Session resume failed: RegistrySyncError: Signed in, but the registry could not be verified — caused by HttpError: Status 503',
      )
    })

    // The other shape, and the one a session cannot judge: the server
    // REFUSED the credentials while a session established before the
    // attempt is still standing. A `true` there reports a re-sign-in
    // that never happened, and the caller spends the credential the
    // server has just rejected — when that caller is the reactive
    // auth-failure path, the replay clause under "resilience rungs" is
    // what it costs. The session itself is untouched: only the VERDICT
    // is at stake, which is what makes the two shapes distinguishable
    // by the sign-in round-trip alone.
    it('reports a refused re-sign-in as a failed resume, standing session or not', async () => {
      const store = withCredentials(createStore())
      const logger = createLogger()
      using harness = new Harness({ logger, settingManager: store.manager })
      seedSession(harness)
      harness.authError = new AuthenticationError('rejected')

      await expect(harness.resumeSession()).resolves.toBe(false)

      // The refusal left the previous session alone — this clause is
      // about the verdict, never about clearing.
      expect(harness.isAuthenticated()).toBe(true)
      expect(logger.error).toHaveBeenCalledWith(
        'Session resume failed: AuthenticationError: rejected',
      )
    })
  })

  // `resumeSession` is single-flight, one lifecycle layer above the
  // refresh handle: the paths that race at boot (a background
  // `initialize`, the first request's `ensureSession`, a reactive
  // auth failure) collapse onto ONE sign-in round-trip — without the
  // memo, two callers could both pass the login-backoff gate before
  // either refusal armed it, against an upstream whose measured
  // throttle threshold was four sign-ins in seventy seconds. Every
  // caller's verdict describes the one shared attempt.
  describe('resumeSession single-flight', () => {
    it.each([
      {
        error: undefined,
        expectedHooks: ['doAuthenticate', 'enforceRegistrySync'],
        isResumed: true,
        label: 'accepted',
      },
      {
        error: new AuthenticationError('rejected'),
        expectedHooks: ['doAuthenticate'],
        isResumed: false,
        label: 'refused',
      },
    ])(
      'collapses concurrent callers onto one $label sign-in round-trip',
      async ({ error, expectedHooks, isResumed }) => {
        const store = withCredentials(createStore())
        using harness = new Harness({ settingManager: store.manager })
        harness.authError = error

        const verdicts = await Promise.all(
          Array.from({ length: CONCURRENT_CALLERS }, async () =>
            harness.resumeSession(),
          ),
        )

        expect(verdicts).toStrictEqual(
          Array.from({ length: CONCURRENT_CALLERS }, () => isResumed),
        )
        expect(harness.seen).toStrictEqual(expectedHooks)
      },
    )

    it('releases the in-flight handle once the attempt settles', async () => {
      const store = withCredentials(createStore())
      using harness = new Harness({ settingManager: store.manager })

      await expect(harness.resumeSession()).resolves.toBe(true)
      await expect(harness.resumeSession()).resolves.toBe(true)

      expect(harness.seen).toStrictEqual([
        'doAuthenticate',
        'enforceRegistrySync',
        'doAuthenticate',
        'enforceRegistrySync',
      ])
    })

    // The branch the concurrent clauses cannot reach: a caller joining
    // AFTER the sign-in verdict, while the enforced registry sync
    // still runs — it must read the determined verdict instead of
    // awaiting the shared promise, because the one real caller in that
    // window is the reactive auth-failure path the enforced sync
    // itself triggered, and awaiting there would wait on its own
    // caller.
    it('answers a caller joining after the sign-in verdict without awaiting the enforced sync', async () => {
      const gate = Promise.withResolvers<undefined>()
      const syncStarted = Promise.withResolvers<undefined>()
      const store = withCredentials(createStore())
      using harness = new Harness({ settingManager: store.manager })
      harness.enforceGate = gate.promise
      harness.onEnforceRegistrySync = (): void => {
        syncStarted.resolve(undefined)
      }

      const shared = harness.resumeSession()
      // Let the sign-in round-trip resolve and the enforced sync
      // start; the flight is still open when the second caller joins.
      await syncStarted.promise

      await expect(harness.resumeSession()).resolves.toBe(true)

      gate.resolve(undefined)

      await expect(shared).resolves.toBe(true)

      expect(harness.seen).toStrictEqual([
        'doAuthenticate',
        'enforceRegistrySync',
      ])
    })
  })

  // The refusal is RECORDED even though the stored session is not
  // cleared (a refusal changes the verdict, never the session):
  // without the record, the loss-surfacing epilogue keyed on
  // `isAuthenticated()` alone, so a server-side password change left
  // the host reading "signed in" over a dead account indefinitely —
  // `onAuthenticationLost` could never fire while the stale session
  // stood.
  describe('credential-refusal verdict', () => {
    it('surfaces onAuthenticationLost once per episode on a refused credential over a standing session', async () => {
      const store = withCredentials(createStore())
      const onAuthenticationLost = vi.fn<() => void>()
      using harness = new Harness({
        events: { onAuthenticationLost },
        settingManager: store.manager,
      })
      await harness.authenticate(CREDENTIALS)
      harness.authError = new AuthenticationError('rejected')

      await expect(harness.resumeSession()).resolves.toBe(false)

      // The refusal announces the loss at once — one a deferred retry
      // finds has no cycle after it to settle on — and the session
      // itself still stands: the verdict, not the store, changed.
      expect(onAuthenticationLost).toHaveBeenCalledTimes(1)
      expect(harness.isAuthenticated()).toBe(true)

      await harness.fetchMutable()
      await harness.fetchMutable()

      // Once per episode: the cycles settling on the refusal add nothing.
      expect(onAuthenticationLost).toHaveBeenCalledTimes(1)
    })

    it('serves the session again and announces the recovery once a sign-in is accepted after a refusal', async () => {
      const store = withCredentials(createStore())
      const onAuthenticationLost = vi.fn<() => void>()
      const onAuthenticationRestored = vi.fn<() => void>()
      using harness = new Harness({
        events: { onAuthenticationLost, onAuthenticationRestored },
        settingManager: store.manager,
      })
      await harness.authenticate(CREDENTIALS)
      harness.authError = new AuthenticationError('rejected')

      await expect(harness.resumeSession()).resolves.toBe(false)

      await harness.fetchMutable()
      harness.authError = undefined

      await harness.authenticate(CREDENTIALS)
      await harness.fetchMutable()

      expect(onAuthenticationLost).toHaveBeenCalledTimes(1)
      expect(onAuthenticationRestored).toHaveBeenCalledTimes(1)
    })

    // Neither shape is a verdict on the pair: a throttle refuses the
    // ATTEMPT while saying nothing about the credentials (asking the
    // user to re-log would keep the lockout alive), and a transport
    // failure says nothing at all.
    it.each([
      {
        error: new AuthenticationThrottledError('throttled'),
        label: 'throttled',
      },
      { error: new TypeError('fetch failed'), label: 'failed at transport' },
    ])(
      'keeps serving the standing session when a re-sign-in merely $label',
      async ({ error }) => {
        const store = withCredentials(createStore())
        const onAuthenticationLost = vi.fn<() => void>()
        using harness = new Harness({
          events: { onAuthenticationLost },
          settingManager: store.manager,
        })
        await harness.authenticate(CREDENTIALS)
        harness.authError = error

        await expect(harness.resumeSession()).resolves.toBe(false)

        await harness.fetchMutable()

        expect(onAuthenticationLost).not.toHaveBeenCalled()
      },
    )
  })

  // The protected read a subclass surface consumes (melcloud's
  // `ensureAuthenticated` gates on the RECORDED verdict, which
  // `isAuthenticated()` alone cannot answer on a dialect whose refusal
  // deliberately leaves the session material in place): pinned here so
  // the seam has a contract of its own instead of one inferred from
  // the sync-cycle epilogue. The record's writes stay the core's alone.
  describe('the protected servability read', () => {
    it('answers the recorded verdict, not the bare session, across a refusal episode', async () => {
      const store = withCredentials(createStore())
      using harness = new Harness({ settingManager: store.manager })

      await harness.authenticate(CREDENTIALS)

      expect(harness.callIsSessionServable()).toBe(true)

      harness.authError = new AuthenticationError('rejected')

      await expect(harness.resumeSession()).resolves.toBe(false)

      // The refusal left the session standing; only the verdict moved.
      expect(harness.isAuthenticated()).toBe(true)
      expect(harness.callIsSessionServable()).toBe(false)

      harness.authError = undefined

      await harness.authenticate(CREDENTIALS)

      expect(harness.callIsSessionServable()).toBe(true)
    })

    it('answers false while no session stands at all', () => {
      using harness = new Harness()

      expect(harness.callIsSessionServable()).toBe(false)
    })
  })

  describe('initialize and start', () => {
    it('stops after a successful session reuse', async () => {
      using harness = new Harness()
      seedSession(harness)

      await harness.initialize()

      expect(harness.seen).toStrictEqual(['syncRegistry', 'reuseSucceeded'])
    })

    it('falls through to a full resume when the probe fails', async () => {
      const store = withCredentials(createStore())
      using harness = new Harness({ settingManager: store.manager })
      seedSession(harness)
      harness.shouldReuseSucceed = false

      await harness.initialize()

      expect(harness.seen).toStrictEqual([
        'syncRegistry',
        'reuseSucceeded',
        'doAuthenticate',
        'enforceRegistrySync',
      ])
    })

    it('skips the probe when nothing is persisted', async () => {
      using harness = new Harness()

      await expect(harness.callTryReuseSession()).resolves.toBe(false)
      expect(harness.seen).toStrictEqual([])
    })

    it('announces the loss when a recoverable restore fails', async () => {
      const store = withCredentials(createStore())
      const onAuthenticationLost = vi.fn<() => void>()
      using harness = new Harness({
        events: { onAuthenticationLost },
        settingManager: store.manager,
      })
      harness.authError = new AuthenticationError('rejected')

      await harness.initialize()

      expect(onAuthenticationLost).toHaveBeenCalledTimes(1)
    })

    it('stays silent when there was nothing to recover', async () => {
      const onAuthenticationLost = vi.fn<() => void>()
      using harness = new Harness({ events: { onAuthenticationLost } })

      await harness.initialize()

      expect(onAuthenticationLost).not.toHaveBeenCalled()
    })

    it('awaits the restore in the foreground', async () => {
      using harness = new Harness()
      seedSession(harness)

      await harness.start()

      expect(harness.seen).toStrictEqual(['syncRegistry', 'reuseSucceeded'])
    })

    it('detaches the restore in the background', async () => {
      const gate = Promise.withResolvers<undefined>()
      const settled = Promise.withResolvers<undefined>()
      using harness = new Harness()
      seedSession(harness)
      harness.syncRegistryGate = gate.promise
      harness.onReuseSucceeded = (): void => {
        settled.resolve(undefined)
      }

      await harness.start(true)

      expect(harness.seen).toStrictEqual(['syncRegistry'])

      gate.resolve(undefined)
      await settled.promise

      expect(harness.seen).toStrictEqual(['syncRegistry', 'reuseSucceeded'])
    })
  })

  // The two registry hooks are NOT interchangeable, and the split is
  // load-bearing in both directions. `tryReuseSession` calls the
  // BEST-EFFORT `syncRegistry` because `initialize()` has no try/catch
  // and every `create()` factory awaits it: a propagating probe would
  // turn a boot-time blip into an app that refuses to start. The
  // enforced post-auth sync is the opposite — it must propagate, or a
  // sign-in resolves over an empty registry.
  describe('probe versus enforced sync', () => {
    it('keeps a boot-time probe failure off the caller and off the session', async () => {
      const logger = createLogger()
      using harness = new Harness({ logger })
      seedSession(harness)
      harness.wireError = new Error('offline')
      harness.shouldReuseSucceed = false

      await expect(harness.start()).resolves.toBeUndefined()

      expect(harness.token).toBe('token:seeded')
      expect(harness.seen).toContain('syncRegistry')
      expect(harness.seen).not.toContain('enforceRegistrySync')
      expect(harness.seen).not.toContain('clearPersistedSession')
    })

    it('propagates an enforced post-auth sync failure out of authenticate', async () => {
      using harness = new Harness()
      harness.wireError = new Error('offline')

      await expect(harness.authenticate(CREDENTIALS)).rejects.toThrow(
        RegistrySyncError,
      )

      expect(harness.seen).toStrictEqual([
        'doAuthenticate',
        'enforceRegistrySync',
      ])
      expect(harness.registry).toStrictEqual([])
    })

    // The enforced-sync failure carries its own TYPE because consumers
    // could not tell it from a refused credential without re-deriving
    // the verdict from `isAuthenticated()` — the judge-by-the-session
    // discriminator this mechanism already retired once, with a real
    // false positive: a transport failure during a sign-in over a
    // PRE-EXISTING live session (a user switching accounts) reads
    // "signed in, stale list" while the new pair was never accepted.
    it('wraps an enforced-sync failure in RegistrySyncError, the sync failure preserved as its cause', async () => {
      using harness = new Harness()
      const failure = new Error('registry broke')
      harness.enforceError = failure

      const signIn = harness.authenticate(CREDENTIALS)

      await expect(signIn).rejects.toBeInstanceOf(RegistrySyncError)
      // The wrap adds the type without eating the evidence: the sync's
      // own failure stays readable on `cause`.
      await expect(signIn).rejects.toMatchObject({ cause: failure })
    })

    it('never wraps a refused credential in RegistrySyncError', async () => {
      using harness = new Harness()
      harness.authError = new AuthenticationError('rejected')

      const signIn = harness.authenticate(CREDENTIALS)

      await expect(signIn).rejects.toBeInstanceOf(AuthenticationError)
      await expect(signIn).rejects.not.toBeInstanceOf(RegistrySyncError)
    })
  })

  describe('logOut', () => {
    it('clears the session, the pair, the backoff, the timer and the registry', () => {
      const store = createStore()
      store.values.set('loginBackoffUntil', String(Number.MAX_SAFE_INTEGER))
      using harness = new Harness({ settingManager: store.manager })
      seedSession(harness)
      harness.registry.push('device')

      harness.logOut()

      expect(harness.isAuthenticated()).toBe(false)
      expect(harness.registry).toStrictEqual([])
      expect(store.values.has('loginBackoffUntil')).toBe(false)
      expect(harness.seen).toStrictEqual([
        'clearPersistedSession',
        'clearRegistry',
      ])
    })
  })

  describe('notifySync', () => {
    it('routes the payload through the lifecycle emitter', async () => {
      const onSyncComplete = vi.fn<(params?: SyncParams) => Promise<void>>()
      onSyncComplete.mockResolvedValue()
      using harness = new Harness({ events: { onSyncComplete } })

      await harness.notifySync({ ids: ['a'] })

      expect(onSyncComplete).toHaveBeenCalledWith({ ids: ['a'] })
    })
  })

  // The normalization both SDKs carried as module-level twins
  // (`normalizeUnauthorized`, `toAuthFailure`), differing only by data:
  // the status set — spelled ONCE now, as `authFailureStatuses` — and
  // the message.
  describe('toAuthFailure', () => {
    // The refinement is part of the vocabulary, so the sign-in
    // normalization reads it too: the vocabulary keeps one spelling.
    it('honours the injected refinement of the auth-failure statuses', () => {
      using harness = new Harness(
        {},
        {
          authFailureStatuses: [400],
          isAuthFailure: (error): boolean => error.message === 'token invalid',
        },
      )

      expect(
        harness.normalizeFailure(createServerError(400), REJECTED_MESSAGE),
      ).toBeNull()
      expect(
        harness.normalizeFailure(
          createHttpError({ message: 'token invalid', status: 400, url: '/x' }),
          REJECTED_MESSAGE,
        ),
      ).toBeInstanceOf(AuthenticationError)
    })

    it('narrows an HttpError on the default vocabulary into an AuthenticationError carrying the cause', () => {
      using harness = new Harness()
      const rejection = createUnauthorizedError('/login')

      const failure = harness.normalizeFailure(rejection, REJECTED_MESSAGE)

      expect(failure).toBeInstanceOf(AuthenticationError)
      expect(failure?.message).toBe(REJECTED_MESSAGE)
      expect(failure?.cause).toBe(rejection)
    })

    it('answers null for a status outside the vocabulary', () => {
      using harness = new Harness()

      expect(
        harness.normalizeFailure(
          createServerError(HTTP_SERVER_ERROR, '/login'),
          REJECTED_MESSAGE,
        ),
      ).toBeNull()
      expect(
        harness.normalizeFailure(
          createServerError(HTTP_BAD_REQUEST, '/login'),
          REJECTED_MESSAGE,
        ),
      ).toBeNull()
    })

    it('answers null for anything that is not an HttpError', () => {
      using harness = new Harness()

      expect(
        harness.normalizeFailure(
          new TypeError('fetch failed'),
          REJECTED_MESSAGE,
        ),
      ).toBeNull()
      expect(harness.normalizeFailure('boom', REJECTED_MESSAGE)).toBeNull()
    })

    it('reads the vocabulary the subclass injected', () => {
      using harness = new Harness(
        {},
        { authFailureStatuses: [HTTP_UNAUTHORIZED, HTTP_BAD_REQUEST] },
      )

      expect(
        harness.normalizeFailure(
          createServerError(HTTP_BAD_REQUEST, '/login'),
          REJECTED_MESSAGE,
        ),
      ).toBeInstanceOf(AuthenticationError)
    })

    // The seam's point: thrown from `doAuthenticate`, the narrowed
    // error is what the login-backoff gate judges by `instanceof` — a
    // rejection outside the wire's vocabulary arms nothing.
    describe('thrown from doAuthenticate', () => {
      beforeEach(() => {
        vi.useFakeTimers()
        mockTemporalNowInstant()
      })

      afterEach(() => {
        vi.mocked(Temporal.Now.instant).mockRestore()
        vi.useRealTimers()
      })

      it('arms the login backoff with the narrowed error', async () => {
        const store = createStore()
        using harness = new Harness({ settingManager: store.manager })
        harness.shouldNarrowAuthFailures = true
        harness.authError = createUnauthorizedError('/login')

        await expect(harness.authenticate(CREDENTIALS)).rejects.toBeInstanceOf(
          AuthenticationError,
        )

        expect(store.values.get('loginBackoffUntil')).toBe(
          String(Date.now() + BACKOFF_FAILURE_MS),
        )
      })

      it('leaves the backoff alone when the rejection is off the vocabulary', async () => {
        const store = createStore()
        using harness = new Harness({ settingManager: store.manager })
        harness.shouldNarrowAuthFailures = true
        harness.authError = createServerError(HTTP_SERVER_ERROR, '/login')

        await expect(harness.authenticate(CREDENTIALS)).rejects.toThrow(
          'Status 500',
        )

        expect(store.values.has('loginBackoffUntil')).toBe(false)
      })
    })
  })

  describe('ensureSession', () => {
    it('skips the refresh when the session is fresh', async () => {
      using harness = new Harness()

      await harness.callEnsureSession()

      expect(harness.seen).toStrictEqual([])
    })

    it('deduplicates concurrent refreshes behind one round-trip', async () => {
      using harness = new Harness()
      harness.requiresSessionRefresh = true

      await Promise.all([
        harness.callEnsureSession(),
        harness.callEnsureSession(),
      ])

      expect(harness.seen).toStrictEqual(['performSessionRefresh'])
    })

    // The refresh's OWN traffic re-enters here: `performSessionRefresh`
    // signs in, and the enforced post-auth registry sync it triggers
    // issues requests, each of which calls `ensureSession`. Joining the
    // in-flight handle there awaits the promise that is waiting on it,
    // and every request on the client hangs forever with nothing
    // logged. Without the scope guard this clause never settles.
    it('does not deadlock when the refresh re-enters it', async () => {
      using harness = new Harness()
      // The real chain signs in over the wire before its enforced
      // registry sync issues a request, so the handle is already
      // assigned when the nested call lands — it joins rather than
      // recursing.
      const reenter = async (): Promise<void> => {
        await Promise.resolve()
        await harness.callEnsureSession()
      }
      harness.requiresSessionRefresh = true
      harness.onPerformSessionRefresh = reenter

      await expect(harness.callEnsureSession()).resolves.toBeUndefined()
      expect(harness.seen).toStrictEqual(['performSessionRefresh'])
    })

    it('releases the handle once the refresh settles', async () => {
      using harness = new Harness()
      harness.requiresSessionRefresh = true

      await harness.callEnsureSession()
      await harness.callEnsureSession()

      expect(harness.seen).toStrictEqual([
        'performSessionRefresh',
        'performSessionRefresh',
      ])
    })

    it('releases the handle when the refresh rejects', async () => {
      using harness = new Harness()
      harness.requiresSessionRefresh = true
      harness.refreshError = new Error('refresh broke')

      await expect(harness.callEnsureSession()).rejects.toThrow('refresh broke')
      await expect(harness.callEnsureSession()).rejects.toThrow('refresh broke')

      expect(harness.seen).toStrictEqual([
        'performSessionRefresh',
        'performSessionRefresh',
      ])
    })
  })

  describe('dispatch', () => {
    it('merges the per-call headers under the auth headers', async () => {
      using harness = new Harness()
      seedSession(harness)
      respondWith(HTTP_OK)

      await harness.callDispatch('post', '/control', {
        data: { power: true },
        headers: { 'x-trace': 'abc' },
      })

      expect(lastHeaders()['x-trace']).toBe('abc')
      expect(lastHeaders()['x-session-token']).toBe('token:seeded')
    })

    // The auth headers are the client's own: a per-call header may not
    // displace the credential the request rides on.
    it('lets the auth headers win over a colliding per-call header', async () => {
      using harness = new Harness()
      seedSession(harness)
      respondWith(HTTP_OK)

      await harness.callDispatch('get', '/devices', {
        headers: { 'x-session-token': 'forged' },
      })

      expect(lastHeaders()['x-session-token']).toBe('token:seeded')
    })

    // A sign-in rides no stored session: the flag keeps the auth
    // headers off it and never reaches the transport itself.
    it('leaves the auth headers off a call declared unauthenticated', async () => {
      using harness = new Harness()
      seedSession(harness)
      respondWith(HTTP_OK)

      await harness.callDispatch('post', '/login', {
        authenticated: false,
        headers: { 'x-trace': 'abc' },
      })

      expect(lastHeaders()).toStrictEqual({ 'x-trace': 'abc' })
      expect(lastInit()).not.toHaveProperty('authenticated')
    })

    it('sends the auth headers alone when the call supplies none', async () => {
      using harness = new Harness()
      seedSession(harness)
      respondWith(HTTP_OK)

      await harness.callDispatch('get', '/devices')

      expect(lastHeaders()).toStrictEqual({ 'x-session-token': 'token:seeded' })
    })

    it('attaches the configured shutdown signal to every request', async () => {
      const controller = new AbortController()
      using harness = new Harness({ abortSignal: controller.signal })
      respondWith(HTTP_OK)

      await harness.callDispatch('get', '/devices')

      expect(lastInit().signal).toBe(controller.signal)
    })

    it('sends no signal when the host configured none', async () => {
      using harness = new Harness()
      respondWith(HTTP_OK)

      await harness.callDispatch('get', '/devices')

      expect(lastInit().signal).toBeUndefined()
    })

    it('traces the request and the response through the logger', async () => {
      const logger = createLogger()
      using harness = new Harness({ logger })
      respondWith(HTTP_OK)

      await harness.callDispatch('get', '/devices')

      expect(logger.log).toHaveBeenCalledTimes(2)
    })
  })

  // The dispatch log lines are a redaction seat like any other: they
  // land verbatim in the diagnostic reports users paste into issues,
  // so the SDK's injected vocabulary must reach them. Serializing them
  // through the base engine while the SDK's engine sat one layer away
  // is exactly the 2026-08-21 leak class — reproduced empirically
  // against 1.1.0 with a protocol token header printing in clear.
  describe('dispatch-log redaction', () => {
    const vendorRedaction = createRedaction([VENDOR_TOKEN_KEY])

    it('masks the injected vocabulary and the base carriers in both dispatch lines', async () => {
      const logger = createLogger()
      using harness = new Harness({ logger }, { redaction: vendorRedaction })
      mockFetch.mockResolvedValueOnce(
        mockFetchResponse(
          { ok: true },
          { [VENDOR_TOKEN_KEY]: VENDOR_SECRET },
          HTTP_OK,
        ),
      )

      await harness.callDispatch('post', '/login', {
        data: { password: 'hunter2' },
        headers: {
          [VENDOR_TOKEN_KEY]: VENDOR_SECRET,
          authorization: 'Bearer base-secret',
        },
      })

      const [requestLine = '', responseLine = ''] = loggedLines(logger)

      expect(requestLine).toContain(`"${VENDOR_TOKEN_KEY}":"${REDACTED}"`)
      expect(requestLine).toContain(`"authorization":"${REDACTED}"`)
      expect(requestLine).toContain(`"password":"${REDACTED}"`)
      expect(requestLine).not.toContain(VENDOR_SECRET)
      expect(requestLine).not.toContain('base-secret')
      expect(responseLine).toContain(`"${VENDOR_TOKEN_KEY}":"${REDACTED}"`)
      expect(responseLine).not.toContain(VENDOR_SECRET)
    })

    // The degraded mode the non-negotiable promises: a forgotten
    // parameter falls back to generic-carrier coverage, never to zero
    // coverage — and not to vendor coverage either, which is what makes
    // the clause above meaningful: the injected vocabulary, not the
    // base, is what masked the vendor key there.
    it('keeps the base carriers masked when no engine is injected', async () => {
      const logger = createLogger()
      using harness = new Harness({ logger })
      respondWith(HTTP_OK)

      await harness.callDispatch('get', '/devices', {
        headers: {
          [VENDOR_TOKEN_KEY]: VENDOR_SECRET,
          authorization: 'Bearer base-secret',
        },
      })

      const [requestLine = ''] = loggedLines(logger)

      expect(requestLine).toContain(`"authorization":"${REDACTED}"`)
      expect(requestLine).not.toContain('base-secret')
      expect(requestLine).toContain(`"${VENDOR_TOKEN_KEY}":"${VENDOR_SECRET}"`)
    })

    // The transport's construction-time redaction normally covers the
    // error path — but the transport is host-suppliable, and a bare
    // core client carries only the base vocabulary. The engine
    // forwarded to `createAPICallErrorData` is what keeps the logged
    // error line covered even then.
    it('masks the injected vocabulary in the error line even when the transport missed it', async () => {
      const logger = createLogger()
      using harness = new Harness({ logger }, { redaction: vendorRedaction })
      mockFetch.mockResolvedValueOnce(
        mockFetchResponse(
          { [VENDOR_TOKEN_KEY]: VENDOR_SECRET },
          {},
          HTTP_SERVER_ERROR,
        ),
      )

      await expect(harness.callRequest('post', '/control')).rejects.toThrow(
        'Request failed with status code 500',
      )

      const errorLine = String(vi.mocked(logger.error).mock.lastCall?.[0])

      expect(errorLine).toContain(`"${VENDOR_TOKEN_KEY}":"${REDACTED}"`)
      expect(errorLine).not.toContain(VENDOR_SECRET)
    })

    // The personal-data tier (api-core#50) reaches the same three lines
    // through the same engine: the response dump prints the whole body
    // on purpose, so the display name a `/context` body carries for
    // every unit stays out of a pasted report only because the SDK
    // declared its key. The credential tier is asserted beside it: the
    // second tier adds, never replaces.
    it('blanks the declared personal-data key in both dispatch lines beside the credentials', async () => {
      const logger = createLogger()
      using harness = new Harness(
        { logger },
        {
          redaction: createRedaction([VENDOR_TOKEN_KEY], {
            personalDataKeys: [DISPLAY_NAME_KEY],
          }),
        },
      )
      mockFetch.mockResolvedValueOnce(
        mockFetchResponse(
          {
            buildings: [
              {
                airToAirUnits: [
                  { [DISPLAY_NAME_KEY]: DISPLAY_NAME, id: 'unit-1' },
                ],
              },
            ],
          },
          {},
          HTTP_OK,
        ),
      )

      await harness.callDispatch('post', '/context', {
        data: { [DISPLAY_NAME_KEY]: DISPLAY_NAME, id: 'unit-1' },
        headers: { [VENDOR_TOKEN_KEY]: VENDOR_SECRET },
      })

      const [requestLine = '', responseLine = ''] = loggedLines(logger)

      expect(requestLine).toContain(`"${DISPLAY_NAME_KEY}":"${REDACTED}"`)
      expect(requestLine).toContain(`"${VENDOR_TOKEN_KEY}":"${REDACTED}"`)
      expect(requestLine).not.toContain(DISPLAY_NAME)
      expect(responseLine).toContain(`"${DISPLAY_NAME_KEY}":"${REDACTED}"`)
      expect(responseLine).toContain('"id":"unit-1"')
      expect(responseLine).not.toContain(DISPLAY_NAME)
    })

    it('blanks the declared personal-data key in the error line even when the transport missed it', async () => {
      const logger = createLogger()
      using harness = new Harness(
        { logger },
        {
          redaction: createRedaction([], {
            personalDataKeys: [DISPLAY_NAME_KEY],
          }),
        },
      )
      mockFetch.mockResolvedValueOnce(
        mockFetchResponse(
          { [DISPLAY_NAME_KEY]: DISPLAY_NAME, id: 'unit-1' },
          {},
          HTTP_NOT_IMPLEMENTED,
        ),
      )

      await expect(harness.callRequest('get', '/context')).rejects.toThrow(
        'Request failed with status code 501',
      )

      const errorLine = String(vi.mocked(logger.error).mock.lastCall?.[0])

      expect(errorLine).toContain(`"${DISPLAY_NAME_KEY}":"${REDACTED}"`)
      expect(errorLine).toContain('"id":"unit-1"')
      expect(errorLine).not.toContain(DISPLAY_NAME)
    })

    // An SDK that declares nothing keeps today's dump byte for byte: the
    // field prints, as the issue observed, until the SDK names it.
    it('leaves an undeclared personal-data key verbatim in the response line', async () => {
      const logger = createLogger()
      using harness = new Harness({ logger }, { redaction: vendorRedaction })
      mockFetch.mockResolvedValueOnce(
        mockFetchResponse(
          { [DISPLAY_NAME_KEY]: DISPLAY_NAME, id: 'unit-1' },
          {},
          HTTP_OK,
        ),
      )

      await harness.callDispatch('get', '/context')

      const [, responseLine = ''] = loggedLines(logger)

      expect(responseLine).toContain(`"${DISPLAY_NAME_KEY}":"${DISPLAY_NAME}"`)
    })

    // The URL is request material too: a credential can ride inline in
    // its query (`?token=…`), and the URL reaches the log through two
    // routes — the dispatch lines' `url` field and the transient-retry
    // line's interpolation.
    it('masks an inline query credential on every line that carries the url', async () => {
      const logger = createLogger()
      using harness = new Harness({ logger })
      vi.useFakeTimers()
      respondWith(HTTP_BAD_GATEWAY)
      respondWith(HTTP_OK)

      const pending = harness.callRequest(
        'get',
        `/callback?token=${VENDOR_SECRET}`,
      )
      await vi.advanceTimersByTimeAsync(RETRY_WINDOW_MS)

      await expect(pending).resolves.toBe(HTTP_OK)

      vi.useRealTimers()

      expect(logger.log).toHaveBeenCalledWith(
        expect.stringContaining(
          `Transient failure on /callback?token=${REDACTED} (`,
        ),
      )
      expect(loggedLines(logger).join('\n')).not.toContain(VENDOR_SECRET)
    })
  })

  describe('request pipeline', () => {
    it('emits start and completion around a successful call', async () => {
      const onRequestComplete = vi.fn<(event: { status: number }) => void>()
      const onRequestStart = vi.fn<() => void>()
      using harness = new Harness({
        events: { onRequestComplete, onRequestStart },
      })
      respondWith(HTTP_OK)

      await expect(harness.callRequest('get', '/devices')).resolves.toBe(
        HTTP_OK,
      )

      expect(onRequestStart).toHaveBeenCalledTimes(1)
      expect(onRequestComplete).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'GET', status: HTTP_OK }),
      )
    })

    it('emits the error event and logs the call before rethrowing', async () => {
      const logger = createLogger()
      const onRequestError = vi.fn<() => void>()
      using harness = new Harness({ events: { onRequestError }, logger })
      respondWith(HTTP_SERVER_ERROR)

      await expect(harness.callRequest('post', '/control')).rejects.toThrow(
        'Request failed with status code 500',
      )

      expect(onRequestError).toHaveBeenCalledTimes(1)
      expect(logger.error).toHaveBeenCalledTimes(1)
    })

    // One line per FAILURE, not per attempt: the SDKs poll on their own
    // cadence — every five seconds on heatzy's registry — so an endpoint
    // that keeps refusing would fill a diagnostic report on its own.
    it('logs a repeated identical call failure once per reminder window', async () => {
      const logger = createLogger()
      vi.useFakeTimers(fakeClocks)
      using harness = new Harness({ logger })

      respondWith(HTTP_SERVER_ERROR)

      await expect(harness.callRequest('post', '/control')).rejects.toThrow(
        'status code 500',
      )

      respondWith(HTTP_SERVER_ERROR)

      await expect(harness.callRequest('post', '/control')).rejects.toThrow(
        'status code 500',
      )

      respondWith(HTTP_SERVER_ERROR)

      await expect(harness.callRequest('post', '/control')).rejects.toThrow(
        'status code 500',
      )

      expect(logger.error).toHaveBeenCalledTimes(1)

      vi.advanceTimersByTime(FAILURE_REMINDER_INTERVAL_MS)
      respondWith(HTTP_SERVER_ERROR)

      await expect(harness.callRequest('post', '/control')).rejects.toThrow(
        'status code 500',
      )

      expect(logger.error).toHaveBeenCalledTimes(2)

      vi.useRealTimers()
    })

    it('logs the failure again when the same call fails differently', async () => {
      const logger = createLogger()
      using harness = new Harness({ logger })
      respondWith(HTTP_SERVER_ERROR)

      await expect(harness.callRequest('post', '/control')).rejects.toThrow(
        'status code 500',
      )

      respondWith(HTTP_NOT_FOUND)

      await expect(harness.callRequest('post', '/control')).rejects.toThrow(
        'status code 404',
      )

      expect(logger.error).toHaveBeenCalledTimes(2)
    })

    it('announces the recovery of a call that had a streak, once', async () => {
      const logger = createLogger()
      using harness = new Harness({ logger })
      respondWith(HTTP_SERVER_ERROR)

      await expect(harness.callRequest('post', '/control')).rejects.toThrow(
        'status code 500',
      )

      respondWith(HTTP_OK)
      await harness.callRequest('post', '/control')
      respondWith(HTTP_OK)
      await harness.callRequest('post', '/control')

      expect(
        loggedLines(logger).filter((line) => line.includes('answered again')),
      ).toStrictEqual(['POST /control answered again after 1 failed attempt'])
    })

    // `HttpError` redacts its snapshot in its constructor, so a url
    // carrying a credential in its query opens the streak under its
    // REDACTED spelling. Closing it with the raw url would leave the
    // streak standing and hold back the failures that follow it.
    it('closes the streak of a url whose query carries a credential', async () => {
      const logger = createLogger()
      using harness = new Harness({ logger })
      const url = '/devices?token=base-secret'
      respondWith(HTTP_NOT_IMPLEMENTED)

      await expect(harness.callRequest('get', url)).rejects.toThrow(
        'status code 501',
      )

      respondWith(HTTP_OK)
      await harness.callRequest('get', url)
      respondWith(HTTP_NOT_IMPLEMENTED)

      await expect(harness.callRequest('get', url)).rejects.toThrow(
        'status code 501',
      )

      const recovery = loggedLines(logger).filter((line) =>
        line.includes('answered again'),
      )

      expect(recovery).toStrictEqual([
        `GET /devices?token=${REDACTED} answered again after 1 failed attempt`,
      ])
      expect(logger.error).toHaveBeenCalledTimes(2)
    })

    // A rejection `logError` stays quiet about must not earn a recovery
    // line either: what is not reported is not streaked.
    it('announces no recovery after a failure it never reported', async () => {
      const logger = createLogger()
      using harness = new Harness({ logger })
      mockFetch.mockRejectedValueOnce(new TypeError('offline'))

      await expect(harness.callRequest('get', '/devices')).rejects.toThrow(
        'offline',
      )

      respondWith(HTTP_OK)
      await harness.callRequest('get', '/devices')

      expect(logger.error).not.toHaveBeenCalled()
      expect(
        loggedLines(logger).filter((line) => line.includes('answered again')),
      ).toStrictEqual([])
    })

    it('stays quiet in the call log for a non-HTTP failure', async () => {
      const logger = createLogger()
      using harness = new Harness({ logger })
      mockFetch.mockRejectedValueOnce(new TypeError('offline'))

      await expect(harness.callRequest('get', '/devices')).rejects.toThrow(
        'offline',
      )

      expect(logger.error).not.toHaveBeenCalled()
    })

    // The line is written from the error alone: the streak decides
    // WHETHER `logError` is called, never what it can serialize.
    it('logs an HTTP failure whose snapshot carries no request', () => {
      const logger = createLogger()
      using harness = new Harness({ logger })

      harness.callLogError(
        new HttpError('Request failed', {
          response: { data: {}, headers: {}, status: HTTP_SERVER_ERROR },
        }),
      )

      expect(logger.error).toHaveBeenCalledTimes(1)
    })

    it('logs nothing for a value that is not an HTTP error', () => {
      const logger = createLogger()
      using harness = new Harness({ logger })

      harness.callLogError(new Error('plain'))

      expect(logger.error).not.toHaveBeenCalled()
    })

    it('refreshes the session before the request leaves', async () => {
      using harness = new Harness()
      harness.requiresSessionRefresh = true
      respondWith(HTTP_OK)

      await harness.callRequest('get', '/devices')

      expect(harness.seen[0]).toBe('performSessionRefresh')
    })

    // The duration clock is monotonic: a system-clock jump mid-request
    // must not hand every observer a negative `durationMs`. Fake timers
    // move `Date.now()` and leave `performance.now()` alone, which is
    // exactly the divergence under test.
    it('measures the duration on a clock a system-time jump cannot move', async () => {
      const onRequestComplete = vi.fn<(event: { durationMs: number }) => void>()
      using harness = new Harness({ events: { onRequestComplete } })
      vi.useFakeTimers()
      vi.setSystemTime(Temporal.Instant.from(CLOCK_BEFORE).epochMilliseconds)
      mockFetch.mockImplementationOnce(async (): Promise<Response> => {
        await Promise.resolve()
        vi.setSystemTime(Temporal.Instant.from(CLOCK_AFTER).epochMilliseconds)
        return mockFetchResponse({ ok: true }, {}, HTTP_OK)
      })

      await harness.callRequest('get', '/devices')
      vi.useRealTimers()

      expect(onRequestComplete).toHaveBeenCalledWith(
        expect.objectContaining({ durationMs: 0 }),
      )
    })
  })

  describe('resilience rungs', () => {
    it('replays a GET once after a successful reactive re-auth', async () => {
      using harness = new Harness()
      harness.isReauthenticated = true
      respondWith(HTTP_UNAUTHORIZED)
      respondWith(HTTP_OK)

      await expect(harness.callRequest('get', '/devices')).resolves.toBe(
        HTTP_OK,
      )

      expect(harness.seen).toStrictEqual(['reauthenticate'])
    })

    // The same rung when the recovery FAILS. `AuthRetryPolicy` replays
    // on the strength of `reauthenticate()` alone, so a hook that
    // answers `true` over a refused re-sign-in replays the request with
    // the very credential the server just rejected — one
    // guaranteed-auth-failure round-trip against an upstream that may
    // throttle, and the retry guard makes it exactly one, which is how
    // it stayed invisible. Wired as melcloud Classic wires it: its
    // `reauthenticate()` IS `resumeSession`, and it deliberately does
    // not clear first, so the rejected credential is still standing
    // when the verdict is taken.
    it('never replays a 401 when the re-sign-in was refused', async () => {
      const store = withCredentials(createStore())
      using harness = new Harness({ settingManager: store.manager })
      seedSession(harness)
      harness.shouldReauthenticateViaResume = true
      harness.authError = new AuthenticationError('rejected')
      respondWith(HTTP_UNAUTHORIZED)
      respondWith(HTTP_UNAUTHORIZED)

      await expect(harness.callRequest('get', '/devices')).rejects.toThrow(
        'Request failed with status code 401',
      )

      // The rejected round-trip, and nothing after it.
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(harness.seen).toStrictEqual(['reauthenticate', 'doAuthenticate'])
    })

    // A dialect may clear the session the server just refused before it
    // tries to sign back in (heatzy, melcloud Home). With no stored
    // credential behind it, that session is gone for good — and the
    // clearing leaves the cycle's epilogue nothing to tell this client
    // from one that never signed in, so the loss went unannounced.
    describe('a session the server refuses with no credential behind it', () => {
      it('announces the loss once, when the dialect clears the session', async () => {
        const onAuthenticationLost = vi.fn<() => void>()
        using harness = new Harness({ events: { onAuthenticationLost } })

        await refuseSession(harness)

        expect(harness.isAuthenticated()).toBe(false)
        expect(onAuthenticationLost).toHaveBeenCalledTimes(1)

        await harness.fetchMutable()

        expect(onAuthenticationLost).toHaveBeenCalledTimes(1)
      })

      it('announces the recovery once a sign-in is accepted', async () => {
        const onAuthenticationRestored = vi.fn<() => void>()
        using harness = new Harness({ events: { onAuthenticationRestored } })
        await refuseSession(harness)

        await harness.authenticate(CREDENTIALS)
        await harness.fetchMutable()

        expect(onAuthenticationRestored).toHaveBeenCalledTimes(1)
      })

      // A sign-out is the user's own doing: one that lands while the
      // recovery is in flight announces nothing.
      it('stays silent when a sign-out lands during the recovery', async () => {
        const onAuthenticationLost = vi.fn<() => void>()
        using harness = new Harness({ events: { onAuthenticationLost } })
        harness.onReauthenticate = (): void => {
          harness.logOut()
        }

        await refuseSession(harness)

        expect(onAuthenticationLost).not.toHaveBeenCalled()
      })
    })

    it('takes the auth-failure statuses the subclass declares', async () => {
      using harness = new Harness(
        {},
        { authFailureStatuses: [HTTP_UNAUTHORIZED, HTTP_BAD_REQUEST] },
      )
      harness.isReauthenticated = true
      respondWith(HTTP_BAD_REQUEST)
      respondWith(HTTP_OK)

      await expect(harness.callRequest('get', '/devices')).resolves.toBe(
        HTTP_OK,
      )
    })

    it('leaves a 400 alone under the default status set', async () => {
      using harness = new Harness()
      harness.isReauthenticated = true
      respondWith(HTTP_BAD_REQUEST)

      await expect(harness.callRequest('get', '/devices')).rejects.toThrow(
        'Request failed with status code 400',
      )

      expect(harness.seen).toStrictEqual([])
    })

    it('retries a transient GET and reports the retry', async () => {
      const logger = createLogger()
      const onRequestRetry = vi.fn<() => void>()
      using harness = new Harness({ events: { onRequestRetry }, logger })
      vi.useFakeTimers()
      respondWith(HTTP_BAD_GATEWAY)
      respondWith(HTTP_OK)

      const pending = harness.callRequest('get', '/devices')
      await vi.advanceTimersByTimeAsync(RETRY_WINDOW_MS)

      await expect(pending).resolves.toBe(HTTP_OK)

      vi.useRealTimers()

      expect(onRequestRetry).toHaveBeenCalledTimes(1)
      // The line names what is retried and why, the delay in whole
      // milliseconds: the backoff draws a jittered fraction.
      expect(logger.log).toHaveBeenCalledWith(
        expect.stringMatching(
          /^Transient failure on \/devices \(HttpError: Request failed with status code 502\): retry 1 in \d+ ms$/v,
        ),
      )
    })

    // A retried read is as often a host never reached as a server
    // status: the line says which.
    it('names the transport failure a retried read met', async () => {
      const logger = createLogger()
      using harness = new Harness({ logger })
      vi.useFakeTimers()
      mockFetch.mockRejectedValueOnce(
        new TypeError('fetch failed', {
          cause: Object.assign(
            new Error('getaddrinfo EAI_AGAIN api.example.com'),
            { code: 'EAI_AGAIN' },
          ),
        }),
      )
      respondWith(HTTP_OK)

      const pending = harness.callRequest('get', '/devices')
      await vi.advanceTimersByTimeAsync(RETRY_WINDOW_MS)

      await expect(pending).resolves.toBe(HTTP_OK)

      vi.useRealTimers()

      expect(logger.log).toHaveBeenCalledWith(
        expect.stringMatching(
          /^Transient failure on \/devices \(TypeError: fetch failed — caused by Error: getaddrinfo EAI_AGAIN api\.example\.com \(EAI_AGAIN\)\): retry 1 in \d+ ms$/v,
        ),
      )
    })

    it('never retries a transient failure on a mutation', async () => {
      using harness = new Harness()
      respondWith(HTTP_BAD_GATEWAY)

      await expect(harness.callRequest('post', '/control')).rejects.toThrow(
        'Request failed with status code 502',
      )

      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    // Some wires serve their reports over POST: a POST the caller
    // declares idempotent is a read, retried like a GET, and the flag
    // itself never reaches the transport.
    it('retries a transient POST the caller declared idempotent', async () => {
      const onRequestRetry = vi.fn<() => void>()
      using harness = new Harness({ events: { onRequestRetry } })
      vi.useFakeTimers()
      respondWith(HTTP_BAD_GATEWAY)
      respondWith(HTTP_OK)

      const pending = harness.callRequest('post', '/report', {
        idempotent: true,
      })
      await vi.advanceTimersByTimeAsync(RETRY_WINDOW_MS)

      await expect(pending).resolves.toBe(HTTP_OK)

      vi.useRealTimers()

      expect(onRequestRetry).toHaveBeenCalledTimes(1)
      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(harness.dispatched).not.toContainEqual(
        expect.objectContaining({ idempotent: true }),
      )
    })

    it('arms the rate-limit gate on a 429 and then refuses fast', async () => {
      using harness = new Harness({}, { rateLimitHours: RATE_LIMIT_HOURS })
      respondWith(HTTP_TOO_MANY_REQUESTS)

      await expect(harness.callRequest('post', '/control')).rejects.toThrow(
        'Request failed with status code 429',
      )

      expect(harness.isRateLimited).toBe(true)

      await expect(harness.callRequest('post', '/control')).rejects.toThrow(
        'API requests are on hold for',
      )
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('lets a 429 through untouched when no rung was built', async () => {
      using harness = new Harness()
      respondWith(HTTP_TOO_MANY_REQUESTS)

      await expect(harness.callRequest('post', '/control')).rejects.toThrow(
        'Request failed with status code 429',
      )

      expect(harness.isRateLimited).toBe(false)
    })
  })

  describe('auto-sync hold', () => {
    // The settle window `session-api.ts` parks a landed mutation for.
    const SETTLE_MS = 3 * MS_PER_SECOND

    // A refresh overlapping a write reads the pre-write state back into
    // the registry, and one following it too closely reads a device
    // that has not applied it yet: the tick due during the write fires
    // only once the write has landed AND the settle window has run.
    it('parks the tick while a mutation is in flight and for the settle window after it', async () => {
      const harness = new Harness({ syncIntervalMinutes: 1 })
      vi.useFakeTimers(fakeClocks)
      seedSession(harness)
      await harness.fetchMutable()
      await vi.advanceTimersByTimeAsync(MS_PER_MINUTE - MS_PER_SECOND)
      const gate = gateFetch()
      const write = harness.callRequest('post', '/devices')
      await vi.advanceTimersByTimeAsync(2 * MS_PER_SECOND)

      expect(harness.seen).not.toContain('syncRegistry')

      gate.resolve(undefined)
      await write
      await vi.advanceTimersByTimeAsync(SETTLE_MS - 1)

      expect(harness.seen).not.toContain('syncRegistry')

      await vi.advanceTimersByTimeAsync(1)
      vi.useRealTimers()
      harness[Symbol.dispose]()

      expect(harness.seen).toContain('syncRegistry')
    })

    // The heartbeat's own traffic is reads: a read holding the tick
    // would defer the heartbeat by itself.
    it('holds nothing for a read', async () => {
      const harness = new Harness({ syncIntervalMinutes: 1 })
      vi.useFakeTimers(fakeClocks)
      seedSession(harness)
      await harness.fetchMutable()
      await vi.advanceTimersByTimeAsync(MS_PER_MINUTE - MS_PER_SECOND)
      const gate = gateFetch()
      const read = harness.callRequest('get', '/devices')
      await vi.advanceTimersByTimeAsync(2 * MS_PER_SECOND)

      expect(harness.seen).toContain('syncRegistry')

      gate.resolve(undefined)
      await read
      vi.useRealTimers()
      harness[Symbol.dispose]()
    })

    // The other half of a read over POST: it holds nothing either.
    it('holds nothing for a POST declared idempotent', async () => {
      const harness = new Harness({ syncIntervalMinutes: 1 })
      vi.useFakeTimers(fakeClocks)
      seedSession(harness)
      await harness.fetchMutable()
      await vi.advanceTimersByTimeAsync(MS_PER_MINUTE - MS_PER_SECOND)
      const gate = gateFetch()
      const read = harness.callRequest('post', '/report', { idempotent: true })
      await vi.advanceTimersByTimeAsync(2 * MS_PER_SECOND)

      expect(harness.seen).toContain('syncRegistry')

      gate.resolve(undefined)
      await read
      vi.useRealTimers()
      harness[Symbol.dispose]()
    })

    // A hold delays; it never advances. A write early in the interval
    // leaves the deadline exactly where it was.
    it('never advances the tick after a mutation', async () => {
      const harness = new Harness({ syncIntervalMinutes: 1 })
      vi.useFakeTimers(fakeClocks)
      seedSession(harness)
      await harness.fetchMutable()
      await vi.advanceTimersByTimeAsync(10 * MS_PER_SECOND)
      respondWith(HTTP_OK)
      await harness.callRequest('post', '/devices')
      await vi.advanceTimersByTimeAsync(MS_PER_MINUTE - 10 * MS_PER_SECOND - 1)

      expect(harness.seen).not.toContain('syncRegistry')

      await vi.advanceTimersByTimeAsync(1)
      vi.useRealTimers()
      harness[Symbol.dispose]()

      expect(harness.seen).toContain('syncRegistry')
    })
  })

  describe('sync cycle', () => {
    it('returns the work verbatim through both array shapes', async () => {
      using harness = new Harness()
      seedSession(harness)
      harness.registry.push('device')

      await expect(harness.fetchMutable()).resolves.toStrictEqual(['device'])
      await expect(harness.fetchReadonly()).resolves.toStrictEqual(['device'])
    })

    it('propagates a failure out of the strict cycle', async () => {
      using harness = new Harness()

      await expect(harness.strictCycle(new Error('boom'))).rejects.toThrow(
        'boom',
      )
    })

    // A plain `Error` is no failure this package has a class for — a
    // programming error, logged as the object so its stack locates it.
    it('downgrades the same failure to an empty list best-effort', async () => {
      const logger = createLogger()
      using harness = new Harness({ logger })
      const error = new Error('boom')

      await expect(harness.bestEffortCycle(error)).resolves.toStrictEqual([])
      expect(logger.error).toHaveBeenCalledWith(
        'Failed to fetch devices:',
        error,
      )
    })

    // A transient's stack names only the transport and this package, so
    // a known cycle failure is one line naming its cause chain — a
    // report reads a condition, not a crash.
    it('logs a known cycle failure as one line naming its cause, without its stack', async () => {
      const logger = createLogger()
      using harness = new Harness({ logger })

      await expect(
        harness.bestEffortCycle(
          new DOMException(
            'The operation was aborted due to timeout',
            'TimeoutError',
          ),
        ),
      ).resolves.toStrictEqual([])
      expect(logger.error).toHaveBeenCalledWith(
        'Failed to fetch devices: TimeoutError: The operation was aborted due to timeout',
      )
    })

    // The host's cadence decides how often the cycle runs, so the same
    // failure can recur 17,280 times a day: it is one streak in the log.
    it('reports a repeating cycle failure once per reminder window', async () => {
      const logger = createLogger()
      vi.useFakeTimers(fakeClocks)
      using harness = new Harness({ logger })
      const error = new Error('boom')

      await harness.bestEffortCycle(error)
      await harness.bestEffortCycle(error)

      expect(logger.error).toHaveBeenCalledTimes(1)

      vi.advanceTimersByTime(FAILURE_REMINDER_INTERVAL_MS)
      await harness.bestEffortCycle(error)

      expect(logger.error).toHaveBeenCalledTimes(2)

      vi.useRealTimers()
    })

    it('reports the cycle failure in full again when its reason changes', async () => {
      const logger = createLogger()
      using harness = new Harness({ logger })

      await harness.bestEffortCycle(new Error('boom'))
      await harness.bestEffortCycle(new TypeError('offline'))

      expect(logger.error).toHaveBeenCalledTimes(2)
    })

    it('keys the cycle streak on a thrown non-Error by its own value', async () => {
      const logger = createLogger()
      using harness = new Harness({ logger })

      await harness.bestEffortCycle(cast('offline'))
      await harness.bestEffortCycle(cast('offline'))
      await harness.bestEffortCycle(cast(7))
      await harness.bestEffortCycle(cast(42))

      expect(logger.error).toHaveBeenCalledTimes(3)
    })

    // An object says nothing under default stringification, and walking
    // it could print a credential: its TYPE is the identity.
    it('keys a thrown object on its type alone', async () => {
      const logger = createLogger()
      using harness = new Harness({ logger })

      await harness.bestEffortCycle(cast({ code: 1 }))
      await harness.bestEffortCycle(cast({ code: 2 }))

      expect(logger.error).toHaveBeenCalledTimes(1)
    })

    it('closes the cycle streak with one recovery line', async () => {
      const logger = createLogger()
      using harness = new Harness({ logger })
      seedSession(harness)
      await harness.bestEffortCycle(new Error('boom'))
      await harness.bestEffortCycle(new Error('boom'))

      await harness.fetchMutable()
      await harness.fetchMutable()

      expect(
        loggedLines(logger).filter((line) => line.includes('succeeded again')),
      ).toStrictEqual([
        'Fetching devices succeeded again after 2 failed cycles',
      ])
    })

    it('starts a new streak after a sign-out', async () => {
      const logger = createLogger()
      using harness = new Harness({ logger })
      const error = new Error('boom')

      await harness.bestEffortCycle(error)
      harness.logOut()
      await harness.bestEffortCycle(error)

      expect(logger.error).toHaveBeenCalledTimes(2)
    })

    it('re-applies a sign-out that the cycle raced', async () => {
      using harness = new Harness()
      seedSession(harness)
      harness.registry.push('device')

      const pending = harness.fetchMutable()
      harness.logOut()
      await pending

      expect(harness.registry).toStrictEqual([])
      expect(harness.isAuthenticated()).toBe(false)
    })

    // Unauthenticated over credentials nobody refused is no loss: the
    // next cycle signs in again, so the heartbeat stays armed and nothing
    // tells the user to re-enter credentials that still work. Until
    // 2.4.0 this announced the loss and disarmed — one server hiccup at
    // heatzy's reactive re-login left it dormant for good (field report
    // 2026-11-07).
    it('keeps the heartbeat, announcing nothing, when a recoverable cycle ends unauthenticated', async () => {
      const store = withCredentials(createStore())
      const onAuthenticationLost = vi.fn<() => void>()
      using harness = new Harness({
        events: { onAuthenticationLost },
        settingManager: store.manager,
        syncIntervalMinutes: 1,
      })
      vi.useFakeTimers()

      await harness.fetchMutable()
      await vi.advanceTimersByTimeAsync(MS_PER_MINUTE)
      vi.useRealTimers()

      expect(onAuthenticationLost).not.toHaveBeenCalled()
      expect(harness.seen).toContain('syncRegistry')
    })

    it('stays silent when an unconfigured instance is probed', async () => {
      const onAuthenticationLost = vi.fn<() => void>()
      using harness = new Harness({ events: { onAuthenticationLost } })

      await harness.fetchMutable()

      expect(onAuthenticationLost).not.toHaveBeenCalled()
    })

    // The two events always alternate, one pair per DEFINITIVE episode:
    // a cycle that ended unauthenticated without a refusal announced
    // nothing, so the cycle authenticated again announces nothing
    // either. The refused episode's pair is pinned in the
    // credential-refusal verdict.
    it('announces neither event across an unauthenticated cycle nobody refused', async () => {
      const store = withCredentials(createStore())
      const onAuthenticationLost = vi.fn<() => void>()
      const onAuthenticationRestored = vi.fn<() => void>()
      using harness = new Harness({
        events: { onAuthenticationLost, onAuthenticationRestored },
        settingManager: store.manager,
      })

      await harness.fetchMutable()
      seedSession(harness)
      await harness.fetchMutable()

      expect(onAuthenticationLost).not.toHaveBeenCalled()
      expect(onAuthenticationRestored).not.toHaveBeenCalled()
    })
  })

  describe('disposal', () => {
    it('stops the auto-sync timer', async () => {
      const harness = new Harness({ syncIntervalMinutes: 1 })
      vi.useFakeTimers()
      seedSession(harness)
      await harness.fetchMutable()

      harness[Symbol.dispose]()
      await vi.advanceTimersByTimeAsync(MS_PER_MINUTE)
      vi.useRealTimers()

      expect(harness.seen).not.toContain('syncRegistry')
    })

    it('releases the retry-guard window', async () => {
      const harness = new Harness()
      respondWith(HTTP_UNAUTHORIZED)

      await expect(harness.callRequest('get', '/devices')).rejects.toThrow(
        'Request failed with status code 401',
      )

      respondWith(HTTP_UNAUTHORIZED)

      await expect(harness.callRequest('get', '/devices')).rejects.toThrow(
        'Request failed with status code 401',
      )

      expect(harness.seen).toStrictEqual(['reauthenticate'])

      harness[Symbol.dispose]()
      respondWith(HTTP_UNAUTHORIZED)

      await expect(harness.callRequest('get', '/devices')).rejects.toThrow(
        'Request failed with status code 401',
      )

      expect(harness.seen).toStrictEqual(['reauthenticate', 'reauthenticate'])
    })
  })
})
