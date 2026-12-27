# Contributing

Thanks for considering a contribution. This document describes the local
workflow expected before opening a pull request.

## Prerequisites

- Node.js from [`.nvmrc`](.nvmrc) — currently `22.23.0`, the install
  floor of the toolchain (`nvm use` / `fnm use` pick it up).
  `engines.node` in [`package.json`](package.json) is a different, lower
  number (`>=22.20.0`): what the code needs where it runs, derived in
  [`.claude/decisions/runtime-floors.md`](.claude/decisions/runtime-floors.md)
  — a clone on 22.20 runs the package but cannot install its dev tree
- npm 10+
- A GitHub personal access token with the `read:packages` scope, exported
  as `NODE_AUTH_TOKEN` — [`.npmrc`](.npmrc) reads that variable to fetch
  the `@olivierzal/configs` development dependency

## Setup

```sh title="setup"
git clone https://github.com/OlivierZal/api-core.git
cd api-core
npm ci
```

## Local checks

Run the same suite CI runs on every pull request:

```sh title="checks"
npm run typecheck       # native tsc --noEmit
npm run lint            # ESLint with the shared library preset
npm run format          # prettier --check (npm run format:fix to write)
npm test                # vitest run
npm run test:coverage   # vitest run --coverage (must remain at 100%)
npm run docs            # typedoc
npm run lint:package    # build + publint --strict
```

`prepublishOnly` chains tests, typecheck, lint, format and docs, so an
`npm publish` run from the working tree stops when one of them fails.
The release workflow publishes the packed tarball instead, for which npm
runs no `prepublishOnly`: there, the publish job itself refuses a commit
whose latest CI run on `main` has not succeeded.

## Coverage

Branches, functions, lines and statements are all enforced at **100%** in
[`vitest.config.ts`](vitest.config.ts). New code must arrive with the
tests that keep those thresholds green.

## Mechanism only — vocabularies stay out

This package owns the MECHANISMS the `@olivierzal` API SDKs share;
protocol vocabularies (sensitive-key sets, wire types, schemas) live in
the consuming SDKs and arrive here through parameters. Before adding a
module or a key, read `CLAUDE.md` → "What enters this package". A
change to the redaction engine is a security change — treat it with
the care `SECURITY.md` describes.

## Pull requests

- Conventional Commits PR title (it becomes the squashed commit).
- CI must be green; Copilot review threads resolved.
- A behavioral change lands in the consumers only through a release
  plus a pin-bump PR in each SDK — say so in the PR description when
  your change expects an adoption train.
