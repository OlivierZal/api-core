# The session mechanism: the record

The dated record behind `.claude/rules/session.md`. A rule says what holds
now; an entry here says what was measured, and what was refused, on its
day. When the two disagree, the rule is right and this file is history.

## Reconciliations — settled, not silent

Where the twins had drifted, this package settles the difference once:

- `AuthRetryPolicy` takes the auth-failure statuses as a parameter
  (default `[401]`; heatzy passes `[401, 400]` for Gizwits).
- `RetryGuard` keeps heatzy's monotonic `performance.now()` deadline
  (immune to clock jumps, no timer to leak) AND melcloud's
  `Disposable` surface — dispose resets the window.
- `isSessionExpired` keeps melcloud's optional IANA `zone` parameter
  for offset-less inputs; zone-less callers are unaffected.
- `createAPICallErrorData` accepts any `Error` (melcloud's shape) —
  heatzy's `HttpError`-only narrowing widens compatibly.
- `HttpStatus` is the union table (400/401/404/429/502/503/504) with
  protocol-neutral docs.
- `parseBody` uses heatzy's single emptiness check (a 204 and a
  `content-length: 0` body both read back as empty text).
- `CompositePolicy` stays, and the composition lives HERE now:
  `SessionAPI`'s per-request pipeline composes it, and both SDKs —
  subclasses of `SessionAPI` since their 2026-09-04 adoptions — reach
  it without importing it. (Pre-extraction, melcloud composed with it
  and heatzy hand-nested `run` calls; reconciliation 6 under
  `SessionAPI` below verifies the equivalence byte for byte.)
- `AuthenticationError`'s doc is the protocol-neutral union of the
  twins' (melcloud named the 401 path, heatzy named Gizwits' 400/401);
  which statuses count is `AuthRetryPolicy`'s parameter, not the
  class's business. Its `name` stays typed `string`, not a literal —
  that is what lets `AuthenticationThrottledError` narrow it. The doc
  names that subclass in code font, never `{@link}`: heatzy re-exports
  the class WITHOUT the subclass, so a hard link cannot resolve in its
  `.d.ts` — the code-font name is what lets its shim stay a plain
  re-export.
- `AuthenticationThrottledError` was melcloud-only (heatzy's ledger
  said "No AuthenticationThrottledError"). It came here anyway: the
  session mechanism gates its login backoff on the distinction between
  "password rejected" and "sign-ins refused", so the mechanism could
  not be extracted without it. heatzy simply never
  constructs it — an unconstructed export costs a consumer nothing.
- The session mechanism's own six reconciliations are listed with it,
  under `SessionAPI` below — they belong to that move, not to this
  list.

## The session mechanism — `SessionAPI`

`SessionAPI` is the session lifecycle and the request pipeline both
SDKs carried: the persisted credentials and the login-backoff gate, the
logOut-epoch protocol, the auth-lost / auth-restored episode tracking,
single-flight `ensureSession`, `request` / `dispatch` and the policy
composition around them, the sync-cycle trio (strict `runSyncCycle`,
best-effort `runBestEffortSyncCycle`, and the epilogue that reschedules,
re-applies a raced sign-out, or surfaces a loss), and the public
lifecycle `authenticate` / `resumeSession` / `initialize` / `logOut` /
`start` / `notifySync` / `clearSync` / `setSyncInterval` /
`[Symbol.dispose]`. It arrived as melcloud-api's `BaseAPI` (54.0.0) and
heatzy-api's inline copy inside `HeatzyAPI` (14.1.x) — the same
machinery, one of the two spelled with `#private` members — and now
carries melcloud's AMENDED 55.0.0 shape (next two paragraphs). Since
2026-09-04 BOTH SDKs subclass it: melcloud's `BaseAPI` and heatzy's
`HeatzyAPI` extend `SessionAPI`, and the machinery below has no other
copy anywhere in the family.

**The mechanism diverged from its source the day it was documented,
which is why the catch-up must precede any adoption.** melcloud shipped
55.0.0 while this section still said "as melcloud-api's `BaseAPI`
(54.0.0)", and what 55.0.0 fixed was a defect the extraction had
carried across: the 54.0.0 `resumeSession` read its verdict off
`isAuthenticated()`, which reported a REFUSED re-sign-in over a live
session as a successful resume — feeding the reactive auth-failure
replay the very credential the server had just refused (on melcloud
Classic, `reauthenticate()` IS `resumeSession`, and it deliberately
does not clear first). The 55.0.0 shape judges by the SIGN-IN
ROUND-TRIP instead: an `#acceptedSignIns` counter bumped the instant
`doAuthenticate` resolves ("nothing below can un-accept it"), compared
across the call by `#reportResumeFailure`. This package carries that
mechanism, the per-dialect MAY on the reactive `clearPersistedSession`
wipe (Classic's measured counter-example: a zone-level `GetSettings`
on a shared building answers `401` while the same context key serves
`/User/ListDevices` — 2026-08-26), and the enforced-sync `@throws` on
`authenticate`. Both halves of the verdict are pinned in
`session-api.test.ts` — "reports a refused re-sign-in as a failed
resume, standing session or not" and "never replays a 401 when the
re-sign-in was refused", mirroring melcloud's kernel clauses — and
mutation-proved: reverting the verdict to `isAuthenticated()` fails
exactly those two. Never restate the verdict as "judge by the
session": that shorthand is HOW the defect happened, and
melcloud-api's session rules now forbid it. The standing rule this episode leaves: an
extraction is not done when it lands — every source release cut after
the move is reconciled HERE before any SDK adopts the core.

**The supersession recurred within 24 hours, which makes that rule
load-bearing, not commemorative.** The day after the 55.0.0 catch-up
landed (#9), melcloud amended its still-unreleased 55.0.0 with three
more session-mechanism fixes (melcloud-api #1759), and SessionAPI
carried all three before any adoption. (1) The `#isCredentialRefused`
record: armed in the resume-failure path by a DEFINITIVE
`AuthenticationError` only — never `AuthenticationThrottledError`,
whose lockout says nothing about the pair, and never a transport blip
— lifted by the next accepted sign-in, and consulted by the sync-cycle
epilogue through `isSessionServable()` (`isAuthenticated() &&
!refused`), so a server-side password change surfaces
`onAuthenticationLost` once per episode while the stale session
deliberately stays stored. Since 2.4.0 the record also announces the
loss itself, when it is written: a refusal found by a deferred retry
has no sync cycle after it to settle on (the heartbeat was never
armed); the epilogue's emission stays, idempotent within the episode.
`isSessionServable()` is the record's ONE
protected read — promoted from `#private` when melcloud's adoption
showed `ensureAuthenticated` (a melcloud-only surface this package
does not carry) must judge the RECORDED verdict on every rung, and
without a seam it had mirrored the record in ~60 local lines that
could diverge from the core's in extreme races. The record's writes
stay this class's alone (`#isCredentialRefused` remains private), and
the read's contract — true over a live unrefused session, false once
refused, true again after the next accepted sign-in — is pinned in
`session-api.test.ts` ("the protected servability read"). (2) `RegistrySyncError`
(`src/errors/registry-sync.ts`, extending `APIError`, exported through
both barrels): `authenticate()` wraps whatever `enforceRegistrySync()`
propagates, the sync's own failure preserved as `cause`; a refused
credential is NEVER wrapped — it stays `AuthenticationError`. (3) The
`resumeSession` single-flight: the `#resumePromise` memo with the
`#resumeAcceptedBefore` counter snapshot, so N concurrent lifecycle
callers share ONE `doAuthenticate` and a caller joining after the
accepted verdict answers without awaiting the enforced sync still
running behind it (the one real caller in that window is the reactive
auth-failure path that sync itself triggered — do not "simplify" that
branch into an await). All three are pinned in `session-api.test.ts`
(the arm/clear/consult triangle with the throttle and transport
exclusions, the wrap-with-cause + never-wraps-refusal pair, N
concurrent resumes → one `doAuthenticate`) and mutation-proved:
eleven mutations, each killed by its named clause. Twice in 24 hours
is a pattern, not an accident — reconcile every melcloud release here
BEFORE any SDK adopts the core.

**The seam is thirteen members, verified against BOTH SDKs before the
move, and BOTH SDKs implement it through `extends SessionAPI` since
their 2026-09-04 adoptions**: twelve abstract hooks —
`clearPersistedSession`,
`clearRegistry`, `doAuthenticate`, `enforceRegistrySync`,
`getAuthHeaders`, `hasPersistedSession`, `isAuthenticated` (the one
PUBLIC abstract), `needsSessionRefresh`, `performSessionRefresh`,
`reauthenticate`, `reuseSucceeded`, `syncRegistry` — plus the virtual
`logError` (melcloud Home overrides it to keep its `/context` 404 out of
the call log). melcloud declared all thirteen already, so its adoption
was a re-point. heatzy's pre-adoption shape was LOOSER than this section
claimed until 2026-08-30, and the difference is the part of the move
worth recording — measured against heatzy-api 15.0.0, the last release
before its adoption, whose `HeatzyAPI` extended nothing and carried no
`override` at all. Of the twelve abstract hooks,
SEVEN were `#private` methods (`clearPersistedSession`, `clearRegistry`,
`doAuthenticate`, `getAuthHeaders`, `needsSessionRefresh`,
`performSessionRefresh`, `reauthenticate`), ONE was a public method
(`isAuthenticated` — public there as it is here), and FOUR had no
method of their own at all: they were inline expressions inside two
OTHER methods. `enforceRegistrySync` was the bare `await
this.#syncCycle()` that closed `#finishLogin`, while
`hasPersistedSession`, `syncRegistry` and `reuseSucceeded` were the
three
successive statements of `#tryReuseSession` (`if (this.token === '')`,
`await this.fetch()`, `return this.isAuthenticated()`). The virtual
thirteenth, `logError`, WAS a private method there. So nothing was
invented for the move — every hook had a body — but four of them had to
be NAMED, and naming them is what heatzy's adoption did: a reader
comparing its pre-adoption code against the seam finds four of the
twelve by reading two methods, not
by grepping for their names. Everything that differed only by DATA
became a constructor
option: `SessionAPIOptions` is `{ defaultSyncIntervalMinutes,
transport, authFailureStatuses?, logLabel?, rateLimitHours?,
redaction? }`, beside the user-facing `SessionAPIConfig`
(`abortSignal`, `events`, `logger`, `settingManager`,
`syncIntervalMinutes`), generic in the consumer's sync-params shape.

**2.0.0 (2026-10-14): the auto-timer drives `syncRegistry()`**, the
one registry hook a subclass declares; the `syncCallback` option that
restated it is gone. Both SDKs passed `async () => this.fetch()` for
the option and called the same `fetch()` from the hook — one body wired
twice. Zero runtime change (the timer's `fireAndForget` discards the
value either way); a consumer deletes one line from its `super(...)`
options. The suite drives a failing tick through the harness's
`syncRegistry` (`autoSyncError`), and the sync-manager suite still pins
the raw failure line.

**Since 1.3.0 the seam also offers one protected TEMPLATE helper,
`toAuthFailure(error, message)`.** Both SDKs carried the sign-in
normalization as module-level twins differing only by data —
melcloud's `normalizeUnauthorized` (401, "MELCloud rejected the
credentials") and heatzy's `toAuthFailure` (400 or 401, "Heatzy
rejected the credentials") — and the status set was ALREADY a
`SessionAPIOptions.authFailureStatuses` parameter, so heatzy spelled it
twice. The helper narrows an `HttpError` whose status is in that
vocabulary into `AuthenticationError` with the original as `cause` and
answers `null` otherwise. **A subclass's `doAuthenticate` spells the
`null` branch as a BARE rethrow, in two statements** — `const authError
= this.toAuthFailure(error, '<Vendor> rejected the credentials')`, `if
(authError !== null) throw authError`, then `throw error` — never as
the one-liner `throw this.toAuthFailure(…) ?? error`. The one-liner
was this paragraph's first prescription, and it does not lint in a
consumer: under the family `library` preset,
`@typescript-eslint/only-throw-error` (unknown disallowed) admits a
catch-clause variable thrown bare as a rethrow, but the `??` expression
whose right operand is that variable is typed `unknown` and refused
("Expected an error object to be thrown") — reported by melcloud-api's
dry adoption at its `src/api/home.ts:592` on 2026-09-07 and reproduced
here the same day with a probe under this repo's own overlay (the
one-liner: one error; the two-statement form: clean). No disable
answers it — the family forbids new ones — and no helper shape does
either: a `never`-returning throwing variant would have to throw its
`unknown` parameter inside this package, which the same rule refuses
here. The README's quick start and `session-api.test.ts`'s fixture
spell the two-statement form, so the pinned clauses exercise the shape
both SDKs carry. The vocabulary stays spelled once: `AuthRetryPolicy`
owns it and answers `isAuthFailure(error)` publicly, and the helper
consults the policy rather than a second copy — the constructor's
statement budget is spent, and a second array would be the twin
problem inside one class. Pinned in `session-api.test.ts`
("toAuthFailure": the default vocabulary, the injected one, the
non-`HttpError` and off-vocabulary `null`s, and — thrown from
`doAuthenticate` — that the narrowed error is what arms the login
backoff while an off-vocabulary rejection arms nothing) and in
`resilience-policies.test.ts` (the policy's two ownership tables).

**The replicated `unicorn/prefer-await` disable did not cross.** Both
twins guard `ensureSession`'s single-flight memoization with an inline
disable, because `.finally()` on the hook's promise is what the rule
refuses. The core expresses the same semantics as a private `#refresh`
whose `try`/`finally` releases the handle — identical single-flight
behaviour, one fewer suppression. Existing disables are debt: removed
when the code they guard is touched, never replicated.

**The four persisted keys are written from HERE now.** `expiry` is
`protected` (subclasses read and write it), `loginBackoffUntil`,
`password` and `username` are private to the mechanism — all four
declared as TS-`private`/`protected` `accessor`s, never `#private`
ones, because `setting` resolves the key as `String(context.name)` and
a `#` name would persist under `#loginBackoffUntil`.
`tests/unit/session-api.test.ts` pins the literal strings a mock
`SettingManager` observes on all three routes — the `set` keys, the
`get` keys, and the `unset` deletions a sign-out issues — on top of
`setting-decorator.test.ts`'s derivation rule.

**`#armLoginBackoff` gates on `error instanceof AuthenticationError`,
and the gate guards the LOGIN only.** Three clauses hold it: a rejected
sign-in ARMS it (900 000 ms, or the throttle branch), a transport
failure does NOT (pausing every sign-in would mask a blip — the
AUTOMATIC resume arms its own one-minute retry instead, see "A loss is
announced only when it is definitive"), and a failing post-auth
registry sync does
NOT either — the server already accepted the credentials, so locking
the user out over a registry problem would be wrong. Only the `catch`
around `doAuthenticate` can arm it.

**The sign-in epilogue is gated on the SIGN-IN, not only on the
sign-out.** `authenticate` captured the logOut epoch and `#finishLogin`
tested it alone — which answers "did a sign-out land after me?" and was
used to answer "is what I stored still current?". The two diverge the
moment ANOTHER sign-in is accepted after this one started, and nothing
excludes that: an explicit `authenticate` sits outside the
`resumeSession` memo and outside the backoff gate by design. Two shapes
followed, both after `authenticate` had reported success — an account
switch silently reverted to the previous pair, and with a logOut in
between the stale flight's epilogue DELETED the session and both
credentials the newer sign-in had just established. Since 1.5.0 ONE method settles
it — `#settleAcceptedSignIn` — on two independent questions, in this
order. A SIGN-OUT landed while the flight was in the air:
`doAuthenticate` has just re-established a session the user asked to
end, so it is cleared — UNLESS a sign-in has CLAIMED the session since
that sign-out (`#hasAcceptedSinceLogOut`, reset by every `logOut` and
set ONLY by an acceptance that began after it), in which case clearing
would destroy what the claimant established. A losing flight never
claims: until 1.6.0 it set the flag on its way to discarding, so two
flights in the air when the sign-out landed left the second one's
session standing — pinned by the two-gate clause.
Checking supersession FIRST instead gets this wrong: a later sign-in
that starts and is then REFUSED would leave the superseded flight's
session standing behind an explicit sign-out — pinned by its own clause.
Otherwise, a later sign-in STARTED: it is the user's more recent
intention and owns the stored pair, whichever of the two the server
answered first. START order (`#signInSequence`), never acceptance order
— a background resume that began first can be answered LAST, and a
guard counting acceptances would suppress the explicit sign-in's
epilogue instead of the resume's, also pinned. `#finishLogin` no longer
takes the epoch: the verdict lives in one place now. A superseded flight
still RESOLVES: the server accepted its pair and nothing failed. What NO epilogue can undo is the
session store — `doAuthenticate` replaces it wholesale, so a stale
flight resolving last leaves its own material there; the next request
settles it, serving or answering 401 and re-authenticating over the
stored pair, which is the newer one. Both shapes are pinned by clauses
that hold one sign-in open on a gate.

**`ensureSession`'s single flight excludes the refresh's OWN traffic,
or it awaits itself.** `performSessionRefresh` signs in, and the
enforced post-auth registry sync that follows issues requests — each of
which passes back through `ensureSession`. Joining the in-flight handle
there awaits the very promise that is waiting on it: every request on
the client hangs forever, with nothing logged and no timeout to end it.
What had been keeping it alive was only that `needsSessionRefresh()`
usually reads `false` by then; a session whose expiry cannot be parsed
(Classic's schema accepts any string, the ASP.NET `0001-01-01` sentinel
included) keeps it `true` and closes the loop. Since 1.5.0 `#refresh`
runs `performSessionRefresh` inside a per-instance
`AsyncLocalStorage`, and `ensureSession` returns early when it finds
itself inside that scope. The store is per INSTANCE, never per module:
two clients share a process, and one's refresh must never excuse the
other's requests from their own gate. Pinned by a clause that re-enters
`ensureSession` from the refresh after one microtask — the shape the
wire round-trip produces — and which hangs to the suite timeout without
the guard.

**The backoff gate owes itself one retry, because refusing costs a
heartbeat.** `#attemptResumeSession` returns early when
`#isLoginBackedOff()` reads true, WITHOUT a wire call — so no sync cycle
runs, and `planNext()` in the cycle epilogue is the only thing that ever
arms the auto-sync timer. A boot that lands inside the window therefore
armed nothing at all and stayed dormant for the life of the process,
having emitted `onAuthenticationLost` it could never retract, with not
one line in the log to explain the silence (both apps' only heartbeat is
this timer: neither issues a periodic read of its own). Since 1.4.0 the
refusal schedules ONE `DisposableTimeout` at the deadline the gate
already knows and says so at `log` level. It is idempotent — a window is
deferred once — and it rearms from `#reportResumeFailure` on a THROTTLE
only, because a throttled retry can itself be throttled and arm a fresh
window. A DEFINITIVE refusal never rearms: it records the verdict and
parks the pair until the user's next accepted sign-in lifts it —
replaying a dead pair every window for the life of the process is the
hammering the disarm-on-refusal verdict two paragraphs up exists to
prevent, and 1.4.0 shipped exactly that until 1.6.0 (a verifier read the
two paragraphs side by side). A transient failure — anything that is
not an `AuthenticationError` — arms a one-minute window of its own and
schedules the retry at it (2.4.0, below); until then it armed nothing
and scheduled nothing. The timer is
cleared by `logOut`, by `#finishLogin` (an accepted sign-in ends the
pause, so letting the retry fire would spend a round-trip against the
endpoint the upstream throttles hardest) and by `[Symbol.dispose]`, and
unrefs itself, so it can neither outlive an explicit sign-out nor hold a
process open. The DELAY is bounded by `LOGIN_BACKOFF_THROTTLE_MS`, not
taken from the deadline whole: `setTimeout` clamps anything above
2^31-1 ms to ONE tick, so a corrupt persisted deadline far enough out
would fire the retry immediately, find the gate still shut and
re-schedule — a hot loop. Bounding it re-checks an absurd deadline at
the longest horizon the code can legitimately arm, the same principle
that already reads a non-numeric deadline as no pause at all.

A mutation parks that timer. `request()` opens a `SyncManager` hold
around every non-GET call and releases it with a 3-second settle
window (`SYNC_SETTLE_MS`): a refresh that overlaps a write reads the
pre-write state back into the registry, and one that follows it too
closely reads a device that has not applied it yet — a Classic unit
keeps only the flagged fields a few seconds after the POST, a Gizwits
device answers its control over MQTT. Holds nest (one per mutation in
flight) and only ever DELAY the planned tick — the deadline stays
where `planNext()` put it unless the settle window reaches past it —
so a write costs no extra refresh and a 5-minute cadence never becomes
"3 seconds after every write". Reads hold nothing: the heartbeat's own
traffic must not defer itself. Added in 1.7.0 for heatzy-api's return
to its June cadence (a registry refresh every five seconds, where an
overlap with a write is the common case, not the edge).

**A loss is announced only when it is definitive (2.4.0).** Field
report 2026-11-07, com.heatzy: one Gizwits `400` that was a server
hiccup, not a token verdict, was read as an expired token (every `400`
armed the reactive re-auth), so heatzy cleared a session valid until
January; its re-login met the same hiccup, was read as a refused
credential (every `400` on the login was), PARKED the pair and told the
user to sign in again — and nothing retried for the life of the process,
until a restart signed straight back in with the stored credentials. Two
gaps of this class lived here. (1) A TRANSIENT resume failure — anything
that is not an `AuthenticationError`: a transport blip, a server error,
a programming error — armed no window and scheduled nothing, and the
cycle epilogue then announced a loss and disarmed: the very dormancy the
backoff paragraph above calls a bug, reached by another door. Now
`#reportResumeFailure` hands it to `#retryAfterTransientFailure`: a
one-minute window (`RESUME_RETRY_AFTER_FAILURE_MS`, persisted like the
others) gates automatic sign-ins — a five-second heartbeat cannot turn
an outage into a sign-in per tick — and one retry is scheduled at it, so
the restore retries every minute while the failure lasts; the log gets
one line per streak (`session-resume`), closed by `Signed in again after
N failed attempts` on the accepted sign-in (`#finishLogin`). Nothing is
recorded on the pair. (2) `onAuthenticationLost` means "definitively
lost", and both emitters now say only that: `#isLossDefinitive()` — the
stored credential was refused, or a persisted session died with no
credential to sign back in with — gates `initialize()` and the epilogue.
A cycle that ends unauthenticated over credentials nobody refused keeps
the heartbeat (`planNext()`) unless a scheduled retry already owns the
recovery, and announces nothing; the definitive branch keeps the
disarm-on-refusal verdict unchanged. The SDK half lives with the SDK:
`SessionAPIOptions.isAuthFailure` refines `authFailureStatuses` by the
response itself, for a wire that answers several failures with one
status, consulted by the reactive re-auth and `toAuthFailure` alike so
the vocabulary keeps one spelling — heatzy-api narrows its `400` to the
Gizwits token codes with it. Pinned in `session-api.test.ts` (the
login-backoff and sync-cycle clauses) and `resilience-policies.test.ts`.

**The reactive recovery announces the loss its own clearing would hide
(2.4.3).** `#isLossDefinitive()` reads the state it finds, and "a
persisted session died with no credential to sign back in with" was
found at boot alone: the reuse probe never clears, so `initialize()`
still sees the session it could not reuse. While the client runs, a
dialect whose `reauthenticate()` clears the refused session before it
tries to sign back in (heatzy, melcloud Home) and holds no stored
credential leaves the cycle's epilogue nothing to read:
`#hasRecoverableState()` answers `false`, the branch of a client that
never signed in, silent and disarmed. `#recoverRefusedSession` is what
the auth-retry rung now runs around the hook: a session persisted
before it, no recovery and nothing recoverable after it is that loss,
announced there, once. A sign-out that landed meanwhile (the logOut
epoch) is the user's own doing and announces nothing. A dialect that
does not clear (melcloud Classic) is untouched: its session still
stands after the hook, the cycle reads servable and nothing is
announced (measured with the harness on 2026-11-23, before and after
this change). Pinned in `session-api.test.ts` ("a session the server
refuses with no credential behind it"), the harness wired as the
clearing dialects are (`shouldClearRefusedSession`).

**`syncRegistry` and `enforceRegistrySync` are not interchangeable, and
the split is load-bearing in BOTH directions.** `tryReuseSession` calls
the BEST-EFFORT `syncRegistry`: `initialize()` has no try/catch and
every SDK's `create()` awaits it, so a propagating probe would turn a
boot-time network blip into an app that refuses to start instead of one
that degrades to "not authenticated yet". The enforced post-auth sync is
the mirror image — it must propagate, or `authenticate()` resolves over
an empty registry, which consumers read as "this account has no
devices". Both halves are pinned as clauses of their own.

melcloud's contract kernel NOW catches a swap in both directions, which
it did not when the paragraph above was first written: its
kernel-hardening pass (melcloud-api #1752) added the clauses that hold
it. Re-run of the same mutation on 2026-08-30, against melcloud-api at
54.1.0 — pointing `tryReuseSession` at the propagating hook fails
"keeps the boot-time probe non-destructive when the wire is
unavailable" on BOTH dialect legs; pointing the post-auth epilogue at
the best-effort one fails "runs the enforced registry cycle on an
accepted sign-in and rejects when it fails" and "never arms the login
backoff when only the registry cycle failed", again on both. Keep this
suite's clauses anyway: they witness a different thing. The kernel pins
the split as the two SDKs WIRE it, through their own subclasses; these
clauses pin it as the mechanism OFFERS it, which is what a third
consumer would inherit.

**`reuseSucceeded` answers on the SESSION, never on the registry
(stated 2026-12-21).** Until then the hook's comment promised that a
`true` meant "authenticated and the registry verified against the
server", and `initialize`'s that a return "leaves the registry
populated". No dialect could keep the registry half: the probe's
refresh is best-effort, by the paragraph above. Two never tried
(melcloud Classic and heatzy answer on the credential they hold), and
the one that did was the one that was wrong. melcloud Home answered
`false` whenever the listing could not be read, over tokens the server
had just accepted: `initialize()` then spent a full sign-in, which
bought a second read of the listing and no more, at every start (at
every request for a host whose client lives one request), and with no
credentials stored
`#isLossDefinitive()` read that `false` as a session that died and
announced the loss. melcloud-api 62.4.1 fixed its hook, and both SDK
kernels pin the rule since. The template cannot enforce it, a boolean
being all it sees: what this package owes a third consumer is to SAY
it, in the hook's comment and in the README's hook table.

### What stayed out, and why

- **`requestData`, `safeRequest`, `classifyError`, the `Result`
  type.** They sit on the zod/Result boundary and would drag zod's type
  surface into this package's `.d.ts`; the standing verdict
  (`surface.md`) refuses a zod entry. (`normalizeUnauthorized` was filed here until
  1.3.0 although it never touched that boundary — it is the
  `toAuthFailure` template helper now, see the seam paragraph above.)
- **The transport RESOLUTION (`instanceof HttpClient` +
  `DEFAULT_TIMEOUT_MS`) — SECURITY-LOAD-BEARING.** Each SDK decides
  whether a host-supplied `transport` is a usable client or a bag of
  build options, and its check reads `instanceof <its own>
HttpClient` — the thin subclass that seats the SDK's redaction
  vocabulary. Moved here, that same check would read `instanceof
HttpClient` against the CORE class, and so ACCEPT a host-prebuilt
  bare core client carrying only `BASE_SENSITIVE_KEYS` where today the
  SDK discards it and builds its own. That is exactly the failure class
  of the 2026-08-21 credential leak: a transport whose thrown snapshots
  miss the protocol's credential keys. `SessionAPI` therefore takes an
  ALREADY-BUILT `HttpClient`, and each SDK keeps its resolver.
- **`ensureAuthenticated` and `isRateLimited`.** melcloud-only
  surfaces; moving them would widen heatzy's published class with
  members it never asked for. `isRateLimited` needs the gate, so
  `rateLimitGate` is `protected` here — and `undefined` when no rung
  was built.
- **The protected `syncManager` getter.** melcloud declared it; no
  subclass in either SDK ever read it. The manager stays private.

### The six reconciliations

1. **`#runWithEvents` duration clock → `performance.now()`** (melcloud
   used `Date.now()`, heatzy `Temporal.Now`). Same verdict, same reason
   as `RetryGuard`'s window: a system-clock adjustment mid-request
   would otherwise hand every observer a negative or wildly inflated
   `durationMs`. The test seam differs from a wall-clock one ON
   PURPOSE — `vi.setSystemTime()` moves `Date.now()` and leaves
   `performance.now()` alone, which is what the clause asserts (a
   year-long backwards jump mid-request still reports
   `durationMs: 0`); only `vi.advanceTimersByTime` moves it.
2. **Logger labelling → symmetric since 2026-09-05; the move carried
   melcloud's asymmetry byte for byte until its deferral expired.**
   `logLabel` is OPTIONAL: absent, the raw logger is used unwrapped
   (heatzy's shape — a no-label host's output stays byte-identical);
   present, EVERY seat receives the labelled wrapper, the `SyncManager`
   included. The manager originally kept the RAW logger because that is
   what melcloud passed at extraction time: the asymmetry was a latent
   bug — `Auto-sync failed:` reached a host running both dialects with
   no `[Classic]`/`[Home]` prefix — but those strings land verbatim in
   user diagnostic reports, and an incidental cleanup inside a
   neutrality-critical move would have made the before/after proof
   false, so the fix was recorded for its own PR "after both adoptions
   land". Both landed 2026-09-04; the deferral expired and the fix
   followed in 1.2.0. Consumer effect, for the release notes:
   melcloud's SyncManager lines gain their label prefix on its next
   adoption; heatzy passes no label, so its output does not change.
   Both halves are pinned in `session-api.test.ts` — the labelled-seat
   clause and the no-label byte-identity clause.
3. **Throttle branch → melcloud's superset.**
   `AuthenticationThrottledError` plus the announced-window resolver
   (the server's own countdown wins, floored by nothing and capped by
   the 2-hour ceiling, which is also the fallback when it announced
   none) come here; heatzy inherits a branch it never constructs, which
   costs it nothing.
4. **`dispatch` per-call header merge → melcloud's general form.**
   heatzy wrote the auth headers alone, calling the merge a dead branch
   on its wire; the core carries the general form and this suite covers
   it — including the clause that the auth headers WIN over a colliding
   per-call header.
5. **`[Symbol.dispose]` → melcloud's superset**: the sync manager AND
   the retry guard.
6. **The rate-limit rung is OPTIONAL**, built only when the subclass
   passes `rateLimitHours` (heatzy's ledger refuses the gate outright:
   the Gizwits wire has never surfaced a 429). Verified in
   `src/resilience/policy.ts` before relying on it — `CompositePolicy`
   reverses the array once and wraps innermost-first, so `[authRetry]`
   runs exactly `authRetry.run(attempt)` and `[authRetry, transient]`
   runs exactly `authRetry.run(() => transient.run(attempt))`:
   byte-for-byte heatzy's hand-nesting.

The class name is `SessionAPI`, settled: it names the MECHANISM rather
than a position in either SDK's hierarchy, and leaves melcloud's
`BaseAPI` free to stay `BaseAPI` on top of it.
