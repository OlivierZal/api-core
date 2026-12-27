# CLAUDE.md

Shared core of the OlivierZal API clients, `melcloud-api` and
`heatzy-api`: the HTTP client, the redaction of secrets, the session
lifecycle, the resilience policies. Published to GitHub Packages as
`@olivierzal/api-core`, and pinned exactly by both.

ESM only. The code runs on the Homey, Node 22.20 or later (`engines`),
and three modules also reach the web pages of the phone app. `.nvmrc`
names a newer Node, the one the tooling needs.

## Commands

Run the full suite before any push. Read the exit codes: never judge a
check through `tail` or `grep`.

- `npm run typecheck`
- `npm run lint`, `npm run lint:fix`
- `npm run format`, `npm run format:fix`: Prettier, which ESLint does not
  cover.
- `npm run test:coverage`: 100 % on the four axes, over all of `src/`.
- `npm run docs`: typedoc, which fails on a warning.
- `npm run lint:package`: a build, then `publint --strict`.
- One suite: `npx vitest run tests/unit/session-api.test.ts`.

The scripts name the compiler by its path,
`node ./node_modules/@typescript/native/bin/tsc`. Never shorten it to
`tsc`: two installed packages declare that bin, and the path says which
one is meant.

## What enters this package

A module enters when it is a mechanism both clients need: transport,
redaction, retry, scheduling, logging. What only one wire knows stays in
its client: sensitive keys, wire types, schemas, the meaning of a status,
endpoints.

The test is whether a parameter can carry the difference. When the two
copies differ by data alone, the mechanism comes here and the data
becomes an option. When their structures differ for a reason of protocol,
the module stays out.

Nothing here imports zod, whose releases would then set the pace of this
package's.

## Always

- Redaction is a security mechanism before it is a logging nicety. A leak
  here is a leak in every client: treat a change to it as a security
  change.
- Version by the contract, not by who uses it: a changed public shape is a
  major even when both clients already comply.
- `src/fire-and-forget.ts` and its `Logger` exist word for word in
  `homey-kit`. Change both together.
- README.md speaks to the package's user: what it gives, how to install
  it, how to use it, with examples that compile. How it is built, and
  why, goes under `.claude/`; the workflow, in CONTRIBUTING.md. A changed
  hook, protected helper or option of `SessionAPI` changes the README's
  tables too, and a changed quick start is run again by hand: nothing
  else runs it.
- There is no `CHANGELOG.md`, on purpose: the GitHub release notes are
  the channel, written around what a client has to do.

## Process

- `main` takes pull requests only, squashed. The title is the commit that
  lands, so it follows Conventional Commits.
- A change updates its companion docs in the same pull request: README.md,
  CONTRIBUTING.md, SECURITY.md and the doctrine files below.
- After a push, follow the pipelines to their end and act on the result:
  rerun an infrastructure failure, fix a real one.
- Every review thread, Copilot's or a person's, ends resolved: a code
  change when the point holds, a reasoned reply when it does not. Check a
  claim against its source before acting on it either way.
- Merge by hand, on the final head, once every check is green, Sonar
  shows no open issue and no duplicated line, on the new code and on the
  whole project alike, and every thread is settled. Never arm auto-merge
  on an authored pull request: only the Dependabot lane does.
- A rule about lint, tsconfig or the shared workflows changes in
  `@olivierzal/configs` and arrives here as a reviewed pin bump.

## Where the rest lives

`.claude/rules/` holds the rules of one area each. A file there loads by
itself when a file its `paths` name is read. Read it yourself before
planning or reviewing a change in its area.

- `observability.md`: redaction, personal data, what a log line holds.
- `session.md`: the seam of `SessionAPI`, its verdicts, its timers.
- `decorators.md`: `setting`, whose storage keys are a contract, and
  `syncDevices`.
- `surface.md`: the exports, and the doc comments the clients render.
- `testing-helpers.md`: the `./testing` subpath.
- `runtime-floors.md`: what the Homey and a web page can run.
- `tooling.md`: Node floors, typedoc, the workflows, Sonar.

`.claude/decisions/` is the dated record behind them, under the same
names, with `process.md` for this file. Nothing loads it: read the entry
before questioning or changing the rule it stands behind.

`.claude/skills/release` is the release and its adoption in the two
clients. Only a person starts it, with `/release`.

A change to a rule edits its line in `.claude/rules/` and adds its dated
entry to the record, in the same pull request. This file keeps what every
session needs, under 200 lines.
