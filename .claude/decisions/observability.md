# Redaction and logs: the record

The dated record behind `.claude/rules/observability.md`. A rule says what holds
now; an entry here says what was measured, and what was refused, on its
day. When the two disagree, the rule is right and this file is history.

## The redaction seat — non-negotiables

- The vocabulary is INJECTED, never owned: `createRedaction(extraKeys)`
  unions the consumer's keys with `BASE_SENSITIVE_KEYS`. The base is
  the INTERSECTION of the consumers' historical sets (`authorization`,
  `cookie`, `set-cookie`, `password`, `username`, `email`, `token`), so
  adopting the core can only ever redact MORE, never less.
- Redaction happens at CONSTRUCTION — `HttpError` sanitizes its whole
  snapshot (request headers/body/params/url-query, response
  headers/body) in its constructor, so no call site can retain a
  credential by forgetting to sanitize. Never move it to log time.
- Every seat (HttpClient, HttpError, the APICall* shells,
  `createAPICallErrorData`, and `SessionAPI` — its
  `SessionAPIOptions.redaction` engine, forwarded at the `dispatch`
  request/response lines, at `logError`, and at the transient-retry
  line's URL) takes the engine and defaults to the base — a forgotten
  parameter degrades to generic-carrier coverage, never to zero
  coverage. `SessionAPI` was seated LATE: unpublished 1.1.0 built its
  `dispatch` log lines with no engine, so an SDK credential key
  (heatzy's `x-gizwits-user-token`) printed in clear from the core
  while the SDK's bound shell masked it — caught by the heatzy
  adoption agent against the packed tarball, pinned since by
  `session-api.test.ts`'s dispatch-log redaction clauses.
- `HttpClientConfig.describeFailure` (1.7.0) is the one seam a dialect
  has into the message of a thrown `HttpError`: the core knows only the
  status ("Request failed with status code 400"), a wire that explains
  its refusals in the body hands a reader that surfaces the reason —
  heatzy-api's Gizwits `detail_message`/`error_message`, which its June
  code carried and the extraction had dropped. The class, the snapshot
  and the redaction stay the core's; the reader sees the PARSED body
  before redaction, so it must never copy that body into the message.
- The APICall* shells serialize `url` through `redactUrl`, never
  `redactValue`: the deep walk reads a one-pair query as a single
  `path?key` = value entry whose key names no secret, so an inline
  credential (`?token=…`) passed in clear until the seat fix. Pinned in
  `observability.test.ts`.
- The extracted behavior is the UNION of what the twins did when they
  diverged: response BODY and URL-query redaction (melcloud 52.0.x) AND
  header/body/params redaction (heatzy 14.0.0), plus the JSON-text
  branch in `redactValue` (melcloud 52.0.1).
- **Personal data is a SECOND tier of the same engine, declared apart,
  blanked alike (1.10.0, api-core#50, 2026-10-09).** The dispatch lines
  print whole bodies on purpose — a report needs them — and MELCloud
  Home's `/context` names every unit by the string its owner typed
  (`givenDisplayName`), so a report pasted into a public issue
  reproduced those names while every SDK-authored line obeyed
  melcloud-api's personal-data rule (type and id only, never a
  user-entered string). The engine is a KEY-NAME vocabulary and the
  core knows no wire's field names, so the fix is the vocabulary seam
  itself: `createRedaction(credentialKeys, { personalDataKeys })`. Two
  tiers at the declaration, because they answer two rules (a credential
  opens an account; a display name was typed by a person), ONE blanking
  verdict at the seats, because every seat asks the same question. The
  tier is engine-level, not a `SessionAPI` option, so the thrown
  `HttpError` snapshot, the shells, `createAPICallErrorData` and the
  dispatch lines all inherit it from the ONE engine each SDK builds —
  the construction doctrine above, unchanged. Three things it is NOT:
  a truncation (a shorter dump is a worse report, and still carries
  names), a demotion of the dump to a `debug` channel (a `Logger`
  contract change, a major, for lines the reports then lose), or a
  default (the core cannot name `givenDisplayName` or `dev_alias`; an
  SDK passing none redacts exactly what it did before, pinned). The
  credential tiers stay unconditional: the personal tier can only ever
  ADD. Pinned in `redaction.test.ts` (both tiers, casing, URL query,
  the three no-declaration shapes), `observability.test.ts` (request
  dump, response dump, error route), `http-client.test.ts` (the
  construction-time snapshot) and `session-api.test.ts` (both dispatch
  lines beside the credential key, the error line through a transport
  that missed it, and the verbatim print when nothing is declared).
- **A personal-data key can name something else under ONE parent, and
  the SDK says where (2.5.0, 2026-11-23).** A com.melcloud diagnostic
  report printed the full name of the Classic account holder:
  `LoginData.Name`. melcloud-api had left the bare `name` key OUT of
  its personal tier on purpose — Home spells a building's name and a
  device SETTING's name with the same word
  (`settings: [{ name: 'Power', value }]`), a key is blanked wherever
  it rides, and a dump without its setting names diagnoses nothing — so
  every other `name` on both wires stayed in clear with it: the account
  holder, the buildings, the floors, the areas (measured the same day
  on real payloads through the SDK's own engine, key paths only). The
  engine is a key-name vocabulary and stays one; what it lacked was a
  way to take ONE seat back. `RedactionOptions.notPersonalUnder` maps
  an enclosing key to the personal-data keys that keep their value in
  the objects directly under it: `{ settings: ['name'] }`. Four rules
  hold it. The direction is deny-by-default: the word is declared
  personal and one seat is exempted, never the reverse — a list of the
  parents under which `name` IS personal cannot name the root of a
  payload (a Classic building sits at the root of `/User/ListDevices`),
  and it leaves the next `name` a wire grows in clear until someone
  reads a report. The enclosing key is the NEAREST one, an array
  between the two is transparent, and JSON text riding under a key is
  walked under that key. The flat seats (`isSensitive`: a header, a
  query pair, a form-encoded pair) know no parent and keep the personal
  reading. And an exemption can only name a declared personal-data key
  that is not also a credential: `createRedaction` throws on any other
  when the engine is built, so a credential can never be printed
  through this option and a mistyped exemption cannot pass for a
  working one. Pinned in `redaction.test.ts` ("a personal-data key
  that names something else under one parent" and the three refusals),
  mutation-proved: ten mutations, each killed.
  2.5.1 closed two ways a DEAD exemption still passed, both found by an
  independent reading the day 2.5.0 shipped. A parent spelled in two
  casings (`settings`, `Settings`) is one seat: the map is keyed on the
  lower-cased parent and the second entry REPLACED the first, so which
  exemption survived followed the order they were written in; they add
  up now. And a parent that is itself blanked is replaced whole and
  never walked, so nothing under it can be kept: `createRedaction`
  throws on it like the other two. One limit stays, stated rather than
  built: `HttpError` redacts its `params` one value at a time, so the
  walk of a param's value starts with no enclosing key and an exemption
  cannot apply to an object nested DIRECTLY under a param, where the
  request line, which walks `params` as one record, keeps it. It can
  only blank more, never less, and neither SDK nests an object in a
  param; making the two seats agree would take an enclosing-key
  argument on `redactValue`, a contract change for a case no wire has.
  A `null` under a blanked key is printed as `null` since 2.6.0, for
  both tiers. The mask over it told a reader of a value where there is
  none: in a dump of a MELCloud write, a scene that is set read like no
  scene at all, on a unit whose setpoint "comes back" (the second reading
  of melcloud-api 62.3.1 named it). Absence is the one value that opens
  no account and names nobody; an empty string stays masked, since it is
  still what someone typed.
- **One record, one line, bodies bounded (1.11.0 and 1.12.0,
  2026-10-12).** `APICallLogData.toString()` emits compact JSON, and a
  `requestData`/`responseData` whose redacted serialisation exceeds
  `MAX_LOGGED_BODY_BYTES` (4 KiB) is replaced by `[body omitted: N
bytes]` — omitted whole, never cut, and counted. Two measured facts
  and one inference drive it. Measured: a Homey diagnostic report keeps
  about the last hundred LINES of an app's stdout (a com.melcloud 46.7.5
  report read 2026-10-12 held exactly 100, cut mid-object; its stderr
  held 36, so that stream's cap is inferred, not seen), and one indented
  Classic `/User/ListDevices` body is several hundred lines, so the
  report held the tail of one dump and no SDK-authored line — not the
  energy report's `applied` line, not the session lines, the lines the
  1.10.0 verdict kept the dump BESIDE. Inferred: the report uploads
  through a request-body limit — Athom's tracker holds a report refused
  with 413 (homey-apps-sdk-issues#237, 2021, closed without a stated
  fix) and a default nginx caps a body at 1 MiB — so a hundred compact
  records of whole `/User/ListDevices` or `/context` bodies (1.11.0
  alone) could have made a report too large to send. Two streams of a
  hundred records of at most 4 KiB stay under that limit with room for
  the records' fields; the derivation is the bound's comment. The
  1.10.0 verdict refused a truncation because a CUT dump is a worse
  report that still carries names; an omitted body is not a cut — the
  record says what was there and how big — and the big bodies it drops
  are the ones whose content the SDK-authored lines already name. The
  channel stays `log` (no demotion), the fixed key order is unchanged,
  and a reader pastes a record into a formatter. Unverified, and only
  checkable on a device: that a 4 KiB line survives the report whole.
  Pinned in `observability.test.ts` (no newline in a nested record;
  the bound at its edge, in UTF-8 bytes of the REDACTED body, on both
  routes; an absent body stays absent).

## Failures in the log

**A repeated failure is ONE event in the log, not one line per
attempt (1.8.0).** The cadence belongs to the host: heatzy-api reads
every device every five seconds, so an endpoint that keeps refusing
ran 17,280 cycles a day, two error entries each for a whole-cycle
failure (the pipeline's `logError` line plus the cycle's own) — 34,560
lines — and the diagnostic report a user pastes into an issue is exactly
what those lines drown. heatzy-api 19.0.0 had already streaked its own
per-device line; the two lines UNDER it had no such rule, which is why
the mechanism belongs here. `FailureStreaks`
(`src/observability/failure-streaks.ts`) keys a streak by SUBJECT —
`METHOD url` for a call, `sync-cycle` for the heartbeat — and reports
it when it opens, when its reason changes, and at most every
`FAILURE_REMINDER_INTERVAL_MS` (five minutes) while it stands. A
WINDOW, not a count: the count means nothing without the caller's
cadence, which this package does not own. `logError` and
`runBestEffortSyncCycle` consult it; a subject that answers again
closes its streak with ONE line counting the whole streak, the failure
that opened it included: `POST /control answered again after 3 failed
attempts`, `Fetching devices succeeded again after 12 failed cycles`. Two rules the
spelling depends on: the reason must be STABLE across repeats — the
error's name plus its message, which for an `HttpError` is its status
line, so a dialect whose reader shapes the message owns that stability;
never a value read off the payload, which would reopen the streak on every
attempt (heatzy-api learned that on its own streak, keying a refusal on
its failing PATHS rather than on the values it received) — and the
method is uppercased into the subject, since the error's snapshot
spells it as the caller did (`post`) while the pipeline context spells
it `POST`, and one subject must not become two. The streaks are
in-memory, cleared by `logOut` and by `[Symbol.dispose]`, and ride
`performance.now()` like every window here. A dialect still silences an
expected failure by overriding `logError` (melcloud Home's `/context` 404) — its error
ENTRY only: the streak is keyed by the pipeline, which judges any
`HttpError` reportable, so a silenced endpoint that starts answering
again still writes ONE recovery line. Making that verdict the dialect's
would take either a `this`-less predicate hook (refused by
`class-methods-use-this`, and the family adds no disables) or a
`logError` returning a boolean — a protected-signature change, a major
for a line that appears only when a silenced endpoint recovers.
Documented rather than built. The class, its `failureReason` and the window are
PUBLIC since 1.9.0: heatzy-api keys its per-device streak on them — a
payload that refuses the schema is no `HttpError`, a subject the
pipeline cannot key — and asks `has()` to hold the pipeline's reminder
back while the device's own streak reports it. 1.8.0 had kept the class
off the barrel on the premise that no consumer builds streaks; heatzy-api
had built two the day before, which is the hand-mirrored twin this
package exists to end.

**A known failure is one line naming its cause chain; a programming
error keeps its stack (2.3.0, 2026-10-31).** `runBestEffortSyncCycle`
and `#reportResumeFailure` logged the error OBJECT, and a host's
`console.error` prints an object with its stack: a com.melcloud
diagnostic report of MELCloud's nightly window (around 00:08 UTC) showed
`DOMException [TimeoutError]: The operation was aborted due to timeout`
over ten undici and api-core frames — a transient the streak had already
reduced to one line per episode, reading as a code crash. Both sites
write through `logFailure(logger, label, error)`
(`src/observability/failure-log.ts`). A failure `isKnownFailure` — an
`HttpError`, the `APIError` family, or a transport failure (`fetch
failed`, the client's `TimeoutError`, a caller's `AbortError`), anywhere
in the `cause` chain — is `${label} ${failureCauseChain(error)}`: each
link its `failureReason` plus its string `code` (`ECONNRESET`,
`UND_ERR_CONNECT_TIMEOUT`; a `DOMException`'s numeric legacy code is
left out), joined by `— caused by`, a cycle walked once, a message
spanning lines folded onto the one (zod 4's `ZodError.message` is its
issue list pretty-printed over a dozen lines, and both SDKs'
`parseOrThrow` hang it under the `ValidationError` as `cause`). Anything
else stays `logger.error(label, error)`: a `TypeError` from a bug is
located by its stack alone, and must stay loud — which is why a WRAPPER
is judged by what it wraps, not counted as known on its own: a
`RegistrySyncError` carries whatever `enforceRegistrySync` threw (every
enforced-sync failure reaches `#reportResumeFailure` inside one), so a
mapping bug under it keeps the object and its `[cause]` stack while a
refused payload or a transport failure under it is one line; an
`HttpError` WITH a `cause` is `HttpClient#describe`'s fence around the
dialect's failure reader having thrown — the reader's bug, the status
line standing in — and keeps the object too. The other family links
count on their own because their `cause` is a payload by contract: the
refused `HttpError` under `toAuthFailure`'s `AuthenticationError`, the
validator's error under a `ValidationError`. The chain is ONE walk,
`causeChain` (`src/errors/cause-chain.ts`, on the errors barrel, not
the root's) — the 2.2.0 transient predicates and the formatter iterate
the same generator, so what classifies a wrapped failure is what spells
it. The format is melcloud-api 60.2.0's: its `safeRequest` line had
grown a `describeCauses` suffix (`— caused by ConnectTimeoutError:
Connect Timeout Error (UND_ERR_CONNECT_TIMEOUT)`) beside the object the
day it adopted 2.2.0 — a hand-mirrored copy of the kind this package
exists to end, which the SDK deletes at the pin bump by routing that
line through `logFailure`; spelling the chain identically here is what
keeps its lines unchanged across the adoption. Two error-object sites
stay as they are, on purpose: `fireAndForget`'s `Auto-sync failed:` (the
homey-kit twin, verbatim, and the auto-timer drives the best-effort
cycle, which swallows — the line fires only for a subclass throwing
outside it) and `LifecycleEmitter`'s callback-threw line (a host's bug,
loud by design). Pinned in `failure-log.test.ts` (the known and unknown
tables — a `RegistrySyncError` over a refused payload and over a
transport failure known, over a `TypeError` not, an `HttpError`
carrying its reader's failure not — the chain spelling with codes, the
cycle, the primitive, the object link spelled by type and code alone,
the multi-line `ZodError` message folded, both `logFailure` branches),
`cause-chain.test.ts` (order, cycle, primitive and `null` terminators)
and `session-api.test.ts` (the one-line cycle failure on the report's
`TimeoutError`, the one-line resume failure on a refused credential and
on an enforced sync the server refused, and the error object for a
programming error on both paths, the enforced sync's `TypeError` under
its `RegistrySyncError` included). Adoption consequence, to meet at the
pin bump rather than through a red gate: the SDKs' suites pin the OLD
object form for failures now written as one string — melcloud-api and
heatzy-api `tests/contracts/session-lifecycle.test.ts` (`'Session
resume failed:', expect.any(AuthenticationError)` and `'Failed to fetch
devices:', expect.any(AuthenticationError)`, two clauses each) and
melcloud-api `tests/unit/home-api.test.ts`'s eight `'Session resume
failed:', expect.any(Error)` clauses, of which those staging a refused
status change form and those staging a plain `Error` (the PAR and
token-exchange ones) do not; the adoption PRs rewrite them to the
one-line form, and melcloud-api routes its `safeRequest` line through
`logFailure` in the same PR.

**A sign-in the USER asks for writes why it did not complete (2.6.0,
2026-12-22).** Only the restore of a stored pair did. `authenticate()`
threw and left one line, `Automatic sign-ins paused for 15 minutes after
a rejected login`, which reads the same whatever the server said; the
hosts answer their user with a sentence of their own and drop the error,
so the reason reached nothing at all. Two com.melcloud reports of one
user (issue #1820), sent to show a MELCloud Home sign-in refused six
times, held that line six times over and could not say whether the pair
was wrong, the account asked for a step of its own, or the server was
down. The SDK had known each time. `authenticate()` now writes
`Sign-in did not complete:` through `logFailure`, whatever stopped it, a
refusal, a transport failure (which left no line at all) or the enforced
sync, and throws as before. "Did not complete", not "failed": under a
`RegistrySyncError` the pair was accepted. The round-trip itself is the
private `#signIn`, shared with `#runStoredSignIn`, so a restore keeps its
own label and one failure is never told twice. Logging beside a throw is
against the usual advice, and meant: the host that catches is the one
that has always dropped it, four times out of four (settings page and
pairing, in both apps).
With it, a restore looks for the stored pair BEFORE it reads the gate:
with none, `Automatic sign-ins are paused — the session restore is
deferred for 13 min` was written, and a timer held, for a session that
did not exist: the first of those reports opens with that line, and
nothing is attempted at its deadline.
