# The decorators: the record

The dated record behind `.claude/rules/decorators.md`. A rule says what holds
now; an entry here says what was measured, and what was refused, on its
day. When the two disagree, the rule is right and this file is history.

## The session prerequisites — why these four, and the probe

`AuthenticationError`, `AuthenticationThrottledError`,
`LoginCredentials` and the `setting` decorator landed together, ahead
of the session-lifecycle mechanism itself, because that mechanism gates
on all four: it backs off on the throttled error, signs in with the
credentials pair, and persists `expiry` / `loginBackoffUntil` /
`password` / `username` through the decorator. They are
mechanism-adjacent by the same logic that moved `HttpError` — the
machinery that followed, `SessionAPI` (`session.md`), gates on them — while the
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
