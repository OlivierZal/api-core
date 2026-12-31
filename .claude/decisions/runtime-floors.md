# Runtime floors: the record

The dated record behind `.claude/rules/runtime-floors.md`. A rule says what holds
now; an entry here says what was measured, and what was refused, on its
day. When the two disagree, the rule is right and this file is history.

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
  states that value since 7.0.0, and its record on dependencies carries
  the derivation). `engines` above keeps the device floor,
  because that is what the CODE needs where it runs; a fresh clone on
  22.20 would run the package but cannot `npm ci` its dev tree, which
  is the one thing `.nvmrc` must tell it. One rule for the four
  libraries since the configs 5.0.0 adoptions (2026-09-07); it moves
  when configs re-derives it, never by hand here.
- **`.nvmrc` stopped naming a floor on 2026-12-31.** It is the Node to
  develop on, 26, decided in configs, whose record on dependencies has
  the reasons and the measures. `engines` did not move, and `dist` comes
  out the same to the byte on 22.24.0 and on 26.15.1.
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
