---
paths:
  - 'src/testing/**'
  - 'tests/unit/testing-helpers.test.ts'
---

# The `./testing` subpath

The record is `.claude/decisions/testing-helpers.md`.

- It holds the test helpers both clients' suites share, once, so that a
  fix reaches every copy. A helper that mirrors a type of this package,
  such as the `HttpResponse` envelope, belongs here.
- `vitest` is imported and declared nowhere, not even as an optional peer:
  the clients are production dependencies of the Homey apps, and a peer
  once put 39 packages of test tooling on a Homey.
- `createMockHttpClient` takes the client's own transport class first, the
  one that carries its secret keys and that its `instanceof` accepts.
- `mockFetchResponse` drops the body on 204, 205 and 304, the statuses for
  which `Response` refuses one.
- Under fake timers, a suite routes `Temporal.Now` as well, through
  `mockTemporalNowInstant` or `mockTemporalNowZoned`. A runtime that ships
  `Temporal` keeps reading the real clock otherwise: the suite passes on
  Node 22 and fails on the latest one.
