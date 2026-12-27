# What enters the core, and what it exports: the record

The dated record behind `.claude/rules/surface.md`. A rule says what holds
now; an entry here says what was measured, and what was refused, on its
day. When the two disagree, the rule is right and this file is history.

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
