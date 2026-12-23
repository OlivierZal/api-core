# CLAUDE.md

Shared API-client core for the OlivierZal SDKs (`melcloud-api`,
`heatzy-api`), published to GitHub Packages and pinned EXACTLY by every
consumer — adoption is a reviewed PR per release, never a range. ESM
only, Node >= 22.20.

The README speaks to the package's USER: what it gives, how to install
it and how to use it, with examples that compile. It never explains
how the package is built or why (owner's rule, 2026-11-22): the
architecture and the full surface are the generated reference's, the
doctrine and its reasons are this file's, the workflow is
CONTRIBUTING.md's. The reference shows PROTECTED members here, against
the configs preset (in `typedoc.config.js`, `excludeProtected: false`
emits them and `visibilityFilters` displays them without a click): a
consumer subclasses `SessionAPI`, so its hooks and helpers are the
consumer's surface, and each needs its doc comment (the docs build
fails on a method or a constructor without one; it cannot see the
`expiry` accessor and asks nothing of a property, so those are read by
eye). The README's "Implement the hooks" tables are the overview of
that surface — a change to a hook or a helper in `session-api.ts`
changes those tables too, and a change to `SessionAPIOptions` changes
the options table that closes the quick start. The quick start is two
files (`vendor-api.ts`, the client, and `main.ts`, what a host does
with it) so that the test under "Test your client" can import the
client: that test was RUN against the sources when it was written
(2026-11-23, both files copied beside the suites with the package name
pointed at `src`), and nothing reruns it. Run it again by hand when the
quick start or a helper it uses changes. Doctrine evolves HERE first —
a rule stated in both files must say the same thing.

## Why this package exists — the expired deferral

The two API SDKs carried these mechanisms as byte-identical twins,
marked in-source ("Byte-identical twin … the two repos have no
dependency, so edit both or neither") because the `api-core` extraction
had been weighed and DEFERRED. The deferral's reason expired on
2026-08-21: a security fix — whole-snapshot credential redaction seated
in the `HttpError` constructor — landed in one repo and took FOUR DAYS
to reach its twin, and during that window the un-fixed twin shipped a
release that leaked credentials into thrown-error snapshots. A
discipline that survives only while every edit is mirrored by hand is
not a discipline; the twins now live here, and a consumer that wants
the fixed mechanism gets it by bumping ONE pin. That incident is the
bar for this package: the redaction engine is a SECURITY mechanism
first, an observability nicety second.

## Commands

Run the FULL suite before any push; check real exit codes:

- `npm run build` — purges `dist` before emitting (`tsc` overwrites but
  never deletes; `files` ships that directory).
- `npm run format` / `npm run format:fix` — prettier (preset from
  `@olivierzal/configs/prettier`).
- `npm run lint` / `npm run lint:fix` — ESLint over the
  `@olivierzal/configs` library preset plus this repo's overlay: the
  HTTP reason-phrase naming exemption scoped to `src/http/status.ts`,
  the webview floor on the consumer-bundleable leaves, and the `u`-flag
  regex pin over all of `src` (see Runtime floors).
- `npm run typecheck` — the native TypeScript 7 compiler, reached by its
  explicit path (`node ./node_modules/@typescript/native/bin/tsc`).
  Never shorten it. Not because a bare `tsc` runs the wrong compiler
  today: re-measured 2026-11-22, in this tree and in fresh installs
  under npm 10.9.8 and 11.20.0, `.bin/tsc` is the native 7.x compiler
  and `tsc6` the only shim of the TypeScript 6 compat package (it was
  the other way round when the layout was adopted, in August 2026). Two
  installed packages declare a `tsc` bin, `@typescript/native` and
  `@typescript/old` (the TypeScript 6 the compat package depends on),
  and npm gives the shim to one of them: the explicit path names the
  package the script means, so a layout change fails loudly instead of
  swapping the compiler behind the shim.
- `npm test` / `npm run test:coverage` — vitest; thresholds are 100 %
  on all four axes, over the whole of `src/` with no exception.
- `npm run docs` — typedoc; the Pages site deploys on release. typedoc
  and the two plugins the configs preset names
  (`typedoc-plugin-coverage`, `typedoc-plugin-mdn-links`) are THIS
  repo's devDependencies, on purpose: typedoc loads the plugins by name
  from the consumer's tree, and configs 5.0.0 declares none of the
  three in any field the installer reads — GitHub Packages strips
  `peerDependenciesMeta` from the packument, so an optional peer there
  would reach every consumer, the apps included, as a mandatory one
  (measured in configs, 2026-09-07). Dependabot moves the three pins
  here; the majors configs proves the preset against are its README's
  (typedoc 0.28, coverage 4, mdn-links 5).
- `npm run lint:package` — build + `publint --strict`.

## What enters this package — the mechanism bar

A module enters when it is a MECHANISM both SDKs need: transport,
redaction, retry, scheduling, logging shells. It stays out when it is a
protocol VOCABULARY: sensitive-key sets, wire types, zod schemas,
status-code semantics, endpoint knowledge. The test is parameterizability:
if the two consumers' copies differed only by data (keys, statuses,
zones), the mechanism comes here and the data becomes a constructor or
config parameter; if they differed structurally for protocol reasons,
the module stays in its SDK. `parseOrThrow` stayed out on a second bar —
its signature is `z.ZodType<T>`, so it would couple this package's
release cadence to zod's for a 14-line win. `isKeyOf`, `clampToRange`
and `omitUndefined` were weighed on 2026-09-14 and declined on both
prongs: `omitUndefined` is typed differently per SDK — the identity
overload over melcloud-api's `HomeDeviceValues` union, an
undefined-stripping mapped type over heatzy-api's
`UndefinedTolerant<Attributes>` — and the trio sits under the line that
kept `parseOrThrow` out. `ValidationError` was
refused with it until 1.3.0 on a reason that never applied to the
class: it imports nothing from zod (the validator's error rides `cause`
as `unknown`), and the two SDKs carried it as a byte-identical twin. It
lives here now, `src/errors/validation.ts` through both barrels, and the
SDKs re-export it exactly like `RegistrySyncError`.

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

## The session prerequisites — why these four, and the probe

`AuthenticationError`, `AuthenticationThrottledError`,
`LoginCredentials` and the `setting` decorator landed together, ahead
of the session-lifecycle mechanism itself, because that mechanism gates
on all four: it backs off on the throttled error, signs in with the
credentials pair, and persists `expiry` / `loginBackoffUntil` /
`password` / `username` through the decorator. They are
mechanism-adjacent by the same logic that moved `HttpError` — the
machinery that followed, `SessionAPI` below, gates on them — while the
protocol vocabulary (which status means "throttled", which wire field
carries the window) stays in each SDK.

**The storage key is the accessor name, and that is a data contract.**
`setting` resolves its key as `String(context.name)`, once at
decoration time. Hosts already hold values under `expiry`,
`loginBackoffUntil`, `password` and `username`; renaming a decorated
accessor renames its key and strands the stored value. Nothing may
change how the key is derived —
`tests/unit/setting-decorator.test.ts` pins the four literals against
the keys a mock `SettingManager` actually observes, and derives the key
by hand from a fabricated context so the rule is asserted as an input,
not inferred from class syntax.

**The decorator needed a probe because nothing here had proven it.**
This package had no decorator and no decorator overlay in its ESLint
config, and no one had shown that a TC39 accessor decorator survives a
PACKAGE BOUNDARY under `isolatedDeclarations` and the native
TypeScript 7 compiler — the emit lives in the CONSUMER, so a working
build here would have proved nothing. Probed before any of the rest was
written, with a throwaway consumer package that resolved
`@olivierzal/api-core` to this repo and applied the BUILT decorator to
its own accessors: the native compiler typechecked and emitted it
(exit 0 both times), the emitted `__esDecorate` ran, and the four keys
came back exactly. Two facts the probe settled and the code now
depends on:

- The `HasSettingManager` host contract stays UNEXPORTED.
  `isolatedDeclarations` is satisfied by a file-local interface —
  declaration emit inlines it — so the public surface gains one name
  (`setting`), not two. It costs a typedoc
  `intentionallyNotExported` entry, exactly as heatzy-api's copy did.
- No ESLint overlay was needed. The `library` preset already admits
  standard decorators, and the tsconfig base's `erasableSyntaxOnly`
  does not reject them; the vitest `swcPlugin` (already adopted here
  before there was anything to transform) runs the 2022-03 protocol in
  the suites.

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
session": that shorthand is HOW the defect happened, and melcloud's
CLAUDE.md now forbids it. The standing rule this episode leaves: an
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
  surface into this package's `.d.ts`; the standing verdict above
  refuses a zod entry. (`normalizeUnauthorized` was filed here until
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

## The `syncDevices` decorator — factory form, generic, 1.3.0

`src/decorators/sync-devices.ts` is the post-method sync notification
both SDKs carried beside `setting`, and the one place they had DRIFTED
in shape: melcloud's was a factory forwarding `{ type }`
(`@syncDevices()`, `@syncDevices({ type })`), heatzy's a bare decorator
forwarding nothing (`@syncDevices`). The concern is one — await the
method, then call the host's `notifySync`, which is `SessionAPI`'s and
already generic in `TSyncParams` — so the core carries melcloud's
factory form, generic over the payload (`syncDevices<TParams>(params?)`),
forwarding `params` verbatim to a structural host
`{ notifySync?: (params?: TParams) => Promise<void> }` (`HasNotifySync`,
unexported like `HasSettingManager` and listed in typedoc's
`intentionallyNotExported`). Two verdicts the spelling records:

- **The returned method carries the host contract in its `this` type**,
  where the twins erased it behind a `this`-less return annotation. The
  family's `no-unnecessary-type-parameters` rule refuses a type
  parameter used once, and the second use is that `this`: it types the
  body and a suite's `.call(host)`, and nothing more. Probed
  2026-09-07 before writing this down — a host whose `notifySync` takes
  another shape, a host with no hook at all and a mismatched payload
  all pass the native compiler (a TC39 application compares the
  decorator's return against the method's own type, which carries no
  `this`). The contract is structural and documented, NOT enforced at
  the application site — exactly its standing in both twins. The
  default is `never`, not `unknown`, so that a suite handing a typed
  `notifySync` to a bare `syncDevices()` through `.call` fits under
  strict function types; `unknown` would refuse every typed hook there.
- **The payload is forwarded verbatim, `undefined` included.**
  melcloud's copy forwarded `{ type }` even when built bare (an object
  with an `undefined` `type`); the core forwards what it was built
  with, so a kernel clause asserting
  `toHaveBeenCalledWith({ type: undefined })` is the adoption's to
  reword (`toHaveBeenCalledWith(undefined)`, or `@syncDevices({})` at
  the call site).

heatzy's adoption is its MAJOR: its three call sites become
`@syncDevices()` and the decorator it re-exports changes shape. Pinned
in `tests/unit/sync-devices-decorator.test.ts` — order (target first,
then notify), verbatim forwarding, the bare form, the hook-less host,
propagation of a rejecting hook, no notification on a rejecting method,
and a real TC39 application through the swc plugin with both forms on
one typed host.

## Runtime floors

- **Engines: `>=22.20.0`, derived, not copied.** The floor is the
  highest of: what the code needs (iterator helpers in the redaction
  engine — Node 22), what the dependency tree demands
  (`temporal-polyfill` declares no floor), and where the code RUNS —
  this package ships inside the SDKs, which install as production
  dependencies of the Homey apps, whose measured device floor is Node
  22.20. Re-derive on change; never copy a sibling's number blindly.
- **`.nvmrc` is the INSTALL floor — 22.23.0 — not the engines floor,
  and it is derived in configs, not here.** It names the lowest Node
  the toolchain configs pulls into every consumer installs on
  (`eslint-plugin-es-x` requires `^22.23.0 || ^24.18.0 || >=26.4.0`,
  the intersection with `eslint-plugin-package-json`'s
  `^22.22.2 || >=24.15.0` being the same; configs' own `engines`
  states that value since 7.0.0, and its CLAUDE.md carries the
  derivation). `engines` above keeps the device floor,
  because that is what the CODE needs where it runs; a fresh clone on
  22.20 would run the package but cannot `npm ci` its dev tree, which
  is the one thing `.nvmrc` must tell it. One rule for the four
  libraries since the configs 5.0.0 adoptions (2026-09-07); it moves
  when configs re-derives it, never by hand here.
- **`u`-flag regexes over all of `src`** — the consuming SDKs are
  bundled INTO their apps' phone webviews (melcloud-api's `/constants`
  values are inlined into shipped widget bundles), and the worst engine
  the Homey app admits, iOS 16.4's WebKit, predates the `v` flag. Same
  pin, same trigger as melcloud-api: the App Store minimum reaching
  17.4 re-opens es2024 (the family's `ios-floor-watch` guards it).
- **Webview es2023 floor on the consumer-bundleable leaves only**
  (`fire-and-forget.ts`, `temporal.ts`, `time-units.ts` — the flat
  modules a consumer's webview-reachable closure can re-export;
  melcloud-api's `/temporal` does). The deep mechanism layers (http,
  observability, resilience, api, errors) are node-only in every
  consumer and keep the modern-API freedom — the redaction engine's
  iterator helpers depend on it. Composed from the configs preset's
  `webviewFloorBlock`; never re-derive it by hand. The suite holds
  them (`tests/unit/webview-floor.test.ts`), on what the lint itself
  says it floors: every published entry is on the floor or named there
  as node-only (the root barrel and `./testing`), and no floor file
  takes a VALUE from a module of this repository off the floor, by an
  import, a re-export or a dynamic import. An `import type`
  declaration erases and is free, which is how `fire-and-forget.ts`
  reads its `Logger`; an inline `type` specifier is not, its statement
  stays. A package is not followed (`temporal.ts` re-exports
  `temporal-polyfill`). The test loads the lint's config, so it needs
  the install floor like the lint does.

## Consumers re-export, surfaces stay theirs

Each SDK keeps its public names (`HttpClient`, `HttpError`,
`APIError`, the lifecycle types) and re-points them here. Their
`HttpClient` is a thin subclass seating the SDK's redaction engine, so
a host-prebuilt transport carries the vocabulary automatically; their
`LifecycleEvents`/`SyncCallback` instantiate the generic with their
sync-params shape. A change to any public shape here is versioned by
the CONTRACT: a signature change is a major even when both known
consumers already comply.

### Exports with no external consumer — verdict, 2026-09-05, re-counted 2026-09-07

Audited after both 2026-09-04 adoptions, and re-counted on 2026-09-07
against every `{…} from '@olivierzal/api-core…'` import block in the
family AS THE SDKs' AUDIT SWEEPS LEAVE THEM (heatzy-api #1240 makes
`HeatzyAPIConfig` extend `SessionAPIConfig`; melcloud-api #1765 drops
the last importers of `APICallLogData` and `LoggableRequestConfig`) —
the two SDKs are the only repos that pin the package (both at 1.2.0);
the apps reach it through them, and the `fireAndForget` they import
comes from `@olivierzal/homey-kit`, not from here. That copy is
deliberate, not a leftover: the kit declares no dependency and this
package will not depend on a Homey kit, so `src/fire-and-forget.ts` and
its `Logger` seam live twice, verbatim, and change together (verified
2026-10-15, the family's directive audit). The root barrel
exports 79 names, 53 values and 26 types — re-counted 2026-10-31
against `src/index.ts` and the `api-surface.test.ts` list, which agree:
1.3.0 added `ValidationError` and `syncDevices` (both re-exported by
both SDKs), #39 added `FailureStreaks` (imported by both SDKs' code),
`failureReason` (by heatzy-api's code alone) and
`FAILURE_REMINDER_INTERVAL_MS` (by both SDKs' suites alone) — each has
an external importer, so none is counted below — 1.10.0 the type
`RedactionOptions` (next paragraph), 1.12.0 the value
`MAX_LOGGED_BODY_BYTES` and 2.2.0 the values `isTransientFailure` and
`isTransientNetworkFailure` — three additions the 2026-10-09 figure of
47 never absorbed (the 2.3.0 draft derived 50 from it instead of
re-counting), none imported by either SDK's code or suite (grep
2026-10-31), so they are held by this ledger alone beside the fifteen
below — and 2.3.0 the three values `failureCauseChain`,
`isKnownFailure` and `logFailure`, with no external importer until the
SDKs' 2.3.0 adoptions (melcloud-api's `describeCauses` is the copy
`failureCauseChain` replaces, and its `safeRequest` line the first
`logFailure` caller); 22 of the 2026-09-07
barrel — fifteen values, seven types — have NO
external importer, through the root or through a subpath:

- The fifteen values: the policy toolkit (`AuthRetryPolicy`,
  `CompositePolicy`, `RateLimitPolicy`, `TransientRetryPolicy`, the
  retry-backoff surface `withRetryBackoff` /
  `DEFAULT_TRANSIENT_RETRY_OPTIONS`, and `DisposableTimeout`), the base
  redaction pair (`BASE_SENSITIVE_KEYS`, `baseRedaction`),
  `APICallLogData`, `SyncManager`, `LifecycleEmitter`, `fireAndForget`
  (root and `/fire-and-forget` subpath alike), `formatDurationHuman`
  and `isTransientServerError`. `SessionAPI` — or a seat it builds —
  constructs or calls every one of them, and both SDKs reach them only
  through it. `LifecycleEmitter` could not be trimmed even if wanted: it
  types the protected `events` member, so the emitted `.d.ts` names it.
  (`RateLimitGate` types the protected `rateLimitGate` the same way but
  is NOT on this list — melcloud-api's `rate-limit-gate.ts` imports it.)
- The seven types: `SessionAPIOptions`, `APICallLogDataWithErrorMessage`,
  `LoggableRequestConfig`, `RateLimitDurationLike`, `ResiliencePolicy`,
  `RetryBackoffOptions`, `RetryTelemetry`. Each names a parameter or
  return of an exported signature (the `SessionAPI` constructor,
  `createAPICallErrorData`, the request-log shells, the `RateLimitGate`
  / `TransientRetryPolicy` / `CompositePolicy` constructors,
  `withRetryBackoff`), so a consumer spelling those signatures out needs
  the name. `SessionAPIConfig` left the list on 2026-09-07: heatzy-api's
  public config type extends it.

1.10.0 added ONE type, `RedactionOptions` — the second parameter of
`createRedaction`. Neither SDK imports it by name (each spells the
personal-data tier as an object literal at its `createRedaction` call),
so it joins the seven types above as the eighth held by this ledger
alone; the value surface did not move, so `api-surface.test.ts` is
unchanged.

They STAY exported: an unconstructed export costs a consumer nothing, a
host composing its own client outside `SessionAPI` may want exactly
these pieces, and trimming them would be a major for nothing.
`api-surface.test.ts` pins the WHOLE 53-name value surface, not this
subset — one sorted list against the barrel's keys, so a drop or an
addition of any value export fails there — and no test pins the type
exports: the eighteen imported ones are held by the
consumers' adoption typechecks, the seven above — eight with 1.10.0's
`RedactionOptions` — by this ledger alone.
This verdict exists so a future audit reads a decision here instead of
re-deriving one; when the barrel changes, re-count it — never trim it.
The `./testing` subpath is outside this ledger: a separate entry the
root barrel never re-exports, whose importers are the SDKs' suites, not
their code.

## The `./testing` subpath — verdict 2026-09-07, shipped in 1.3.0

`src/testing/index.ts` owns the test helpers the two SDK suites and
this package's own carried as a three-way hand-maintained twin
(`cast`, `defined`, `mock`, `createLogger`, `createSettingStore`,
`createMockHttpClient`, `mockFetchResponse`, `createHttpError` /
`createServerError` / `createUnauthorizedError`,
`mockTemporalNowInstant` / `mockTemporalNowZoned`), published as
`@olivierzal/api-core/testing` and consumed by this repo's suites from
`src/testing/index.ts` — `tests/helpers.ts` is gone. The 2026-09-06
audit had DEFERRED the subpath (it ships vitest-importing code through
a production dependency onto the apps' device trees, and couples every
helper tweak to a release plus two pin-bump PRs); the family's breaking
wave accepted that cost, for the reason the twin discipline already
failed once at the top of this file: the `mockTemporalNowInstant`
native-Temporal fake-timer trap is exactly the fix that must reach
every copy, and heatzy's `mockFetchResponse` had already drifted from
the other two.

Four rules hold the seat:

- **`vitest` is imported and declared nowhere** — no dependency, no
  peer, optional or not. The SDKs install this package as a PRODUCTION
  dependency of the Homey apps, and homey-kit measured what an optional
  `vitest` peer does there: 39 packages and 39 MB of test framework on
  a Homey, vulnerabilities included (`npm ci --omit=dev` still installs
  a recorded optional peer). The consumer already holds vitest as a
  devDependency; a missing one fails loudly at the import, in a dev
  context. `eslint.config.ts` carries the homey-kit overlay that admits
  the devDependency import under `src/testing/**` alone.
- **The root barrel never re-exports it.** A production import of
  `@olivierzal/api-core` must not load vitest; `export-map.test.ts`
  keeps `testing` out of `DIRECTORY_REEXPORTS` and resolves the subpath
  to its directory's `index.ts` (the one `index.ts` case in the map);
  typedoc documents it as a second entry point, under its own `Testing`
  category.
- **`mockFetchResponse` nulls the body on 204, 205 and 304** — the
  Fetch spec's null-body statuses the `Response` constructor can build
  at all; it refuses 101 and 103 outright (outside its 200–599 range,
  measured on Node 26.7), so listing them would be dead data. That
  settles the recorded drift: this copy and melcloud's nulled 204 only,
  heatzy's pre-#1240 copy carried the wider set.
- **`createMockHttpClient(clientClass, baseURL)` takes the transport
  CLASS**, because each SDK's transport is its own thin `HttpClient`
  subclass — the one seating its redaction vocabulary and the one its
  `instanceof` resolver accepts (the security-load-bearing verdict
  under "What stayed out"). The helper returns that subclass's type.

Coverage runs over `src/testing` like any other module (100 % on all
four axes, pinned by `tests/unit/testing-helpers.test.ts`), so a helper
is proven here before a consumer inherits it. Adoption is the SDKs'
1.3.0 pin bump: each trims its `tests/helpers.ts` to what is its own
(melcloud's `okValue`, `matchObject`, `mockResponse`; heatzy's
`createMockAdapter`, `mockResponse`) and imports the rest from the
subpath.

**1.13.0 (2026-10-14): `mockHttpResponse`, and two twins ended inside the
package.** The simplification hunt found the transport envelope
`{ data, headers, status }` copied three times (heatzy-api and
melcloud-api `tests/helpers.ts` as `mockResponse`, melcloud-api
`classic-api.test.ts` as `wrap`), each declared "this dialect's own" —
but the spy it answers is `MockInstance<HttpClient['request']>`, typed on
this package's `HttpResponse<T>`, so the shape is the mechanism's;
`mockHttpResponse` is the one copy and the SDKs delete theirs at the pin
bump. In the same release: `events-emitter.test.ts` imports `createLogger`
from the subpath instead of the last local twin; `pluralize` lives once
in `src/observability/pluralize.ts` (the rate-limit gate re-spelled the
count in front of a noun-only twin at three sites); and `Streak.failures`
is gone — written on every failure, read by nothing, since the reminder
window is a TIME window on `remindedAt` by this class's own design.

## Governance files

`SECURITY.md` and `CONTRIBUTING.md` exist because this package is a
public npm artifact whose code runs on end-user hardware inside the
consuming SDKs. There is deliberately **no `CHANGELOG.md`**: the
changelog channel is the GitHub release notes, written around what a
consuming SDK must do to adopt the release.

`.github/dependabot.yml` carries `cooldown: default-days: 7` on both
update entries, as the family repos do.

## Process

Family process applies: Conventional Commits PR titles (squash, the
title IS the commit), CI green + Copilot threads resolved before merge,
Sonar zero on BOTH windows verified BEFORE merge, publish via GitHub
Release → `publish.yml` (GitHub Packages, provenance-attested),
registry proven by `npm view` before any "published" claim. Version by
the CONTRACT, not by observed consumers.

Auto-merge is never armed on an authored PR (verdict 2026-09-07:
api-core#12 had it armed and merged 13 s before Copilot's review landed,
leaving two threads on a merged PR, one of them real). A PR is merged by
hand, on its FINAL head, once three things hold at once: every check is
SUCCESS or SKIPPED, the Sonar PR window is at zero open issues with the
gate OK, and every review thread is settled. The Dependabot lane
(`.github/workflows/dependabot.yml` arming `gh pr merge --auto` once CI
passes) is the one deliberate exception and stays as documented.

All ten workflows are stubs calling the family reusables in
`OlivierZal/configs`, pinned `@<sha> # vX.Y.Z` — one version, both
channels: the npm pin and every `uses:` ref move in the same commit,
and `check-pins` fails a mismatch. `publish.yml` and `docs.yml` joined
the stubs with the configs 5.0.0 adoption (`reusable-publish` /
`reusable-docs`, derived from the copies the four libraries had carried
identically — this repo's since the 2026-08-27 seed — minus a dead
`IS_PRERELEASE` env entry): the caller keeps the `release` trigger and
the grants (publish: attestations / id-token / packages write,
contents read; docs: contents and packages read, id-token and pages
write), and the `npm` and `github-pages` environments travel with the
called jobs. The `setup-node-and-install` composite action is gone
since the configs 6.1.0 adoption — the called jobs reach configs' own
copy through `$/`, GitHub's self-repository syntax (the repository that defines the
workflow, at the running commit; GitHub.com only, runner 2.336.0 or
newer) — and every install
passes the job `GITHUB_TOKEN` as `npm-token` (the configs dependency
lives on GitHub Packages, where even reads need auth). `docs.yml` also
takes a `workflow_dispatch` with a boolean `dry-run`: the build half
runs, the deploy is skipped — the one rehearsal a release-only path
can get, so dispatch it once after every configs adoption and before
the next release (the deploy half and the `npm` environment stay
unproven until the first release through the reusables — configs
states that residual risk rather than hiding it). The
`use-trusted-publishing` zizmor ignore left with the local
`npm publish` step: a stub carries nothing for that audit to flag.

## First-run ledger — measured 2026-08-27, closed 2026-08-29

Facts observed on the scaffold's first CI run, kept here so nobody
re-derives them. The console wiring the first run waited on is DONE:
`SONAR_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` and the Dependabot
`MY_GITHUB_PERSONAL_TOKEN` were set on 2026-08-28, the `npm` and
`github-pages` environments exist (1.0.0 published to GitHub Packages,
proven by `npm view`; the Pages policy admits `v*` tags, so a docs
re-dispatch targets the tag ref, not `main`).

- **The configs install needs no repo secret in CI.** Every
  reusable-ci leg installed `@olivierzal/configs` with the job-scoped
  `GITHUB_TOKEN` (`packages: read`) — same as the siblings; no
  `npm-token`-style secret exists to set.
- **SonarCloud surfaces security hotspots as ISSUES here.** The
  organization's mode converts `former-hotspot` rules (S2245) into
  `VULNERABILITY` issues: `/hotspots/search` answers zero while the
  quality gate still fails on the open issue — query `/issues/search`
  with the rule key before concluding there is nothing to adjudicate.
  The verdict lives ON the issue (Accepted + rationale), mirrored by
  the comment at the flagged line; heatzy's twin S2245 was only ever
  auto-resolved by code removal, so this is the family's precedent.

## Bootstrap order — the fault this repo's own history records

**1.0.0 shipped from a commit no gate ever judged.** Measured from this
repo's history (2026-08-27, all times UTC): the seed commit `702f5e0`
was pushed STRAIGHT TO `main` at 17:58:09, the `Protect main` ruleset
was created at 17:58:13 — four seconds later — and `v1.0.0` was tagged
on that same seed commit at 18:53 and adopted by both SDKs by 19:14.
The repo's first CI run on `main` is dated 2026-08-28, a day AFTER the
release. Publishing never needed the missing secrets (`publish.yml`
wants the `npm` environment and the job `GITHUB_TOKEN`; `SONAR_TOKEN`
gates nothing there), so nothing stopped a release whose code had
passed no gate of its own.

What did cover it, for the record: the full local suite, PR #1's CI
legs running the same tree green at 18:11 (only `ci / Sonar` red, for
want of a project), and both consumers' adoption suites. That is
evidence, not a gate — and the difference is the point.

**The order for the next repo**: create the repo, the ruleset, the
environments, the SonarCloud project and its token FIRST; land the
code through a PR that goes green; release only then. A first release
must never precede a first gated merge — the one commit that most
needs review is the one that defines the package.
