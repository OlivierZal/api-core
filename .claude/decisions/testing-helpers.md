# The `./testing` subpath: the record

The dated record behind `.claude/rules/testing-helpers.md`. A rule says what holds
now; an entry here says what was measured, and what was refused, on its
day. When the two disagree, the rule is right and this file is history.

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
failed once (`surface.md`): the `mockTemporalNowInstant`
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
