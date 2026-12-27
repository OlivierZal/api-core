---
paths:
  - 'src/**/*.ts'
  - '/eslint.config.ts'
  - 'tests/unit/webview-floor.test.ts'
---

# Runtime floors

The record is `.claude/decisions/runtime-floors.md`.

- Regexes stay on the `u` flag in all of `src/`. The clients are bundled
  into the web pages of the Homey app, whose oldest engine, the WebKit of
  iOS 16.4, predates `v`: such a literal throws once its feature runs.
- `fire-and-forget.ts`, `temporal.ts` and `time-units.ts` are the modules
  a client's page can reach. They keep to es2023 APIs, and take a value
  from no module here outside those three. An `import type` is free; an
  inline `type` specifier is not, its statement stays.
- Every other layer runs on Node alone, and may use what Node 22.20 has.
- A new published subpath goes on the floor, or is named node-only in
  `tests/unit/webview-floor.test.ts`.
- `engines` is the highest of three needs: the code's, its dependencies'
  and the Homey's, which binds today. Never copy it from a sibling.
