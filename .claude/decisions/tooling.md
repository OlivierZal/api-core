# Tooling and workflows: the record

The dated record behind `.claude/rules/tooling.md`. A rule says what holds
now; an entry here says what was measured, and what was refused, on its
day. When the two disagree, the rule is right and this file is history.

## The package

Shared API-client core for the OlivierZal SDKs (`melcloud-api`,
`heatzy-api`), published to GitHub Packages and pinned EXACTLY by every
consumer — adoption is a reviewed PR per release, never a range. ESM
only, Node >= 22.20.

## The Node to develop on

`.nvmrc` holds `26` since 2026-12-31, by a decision made in configs, whose
record on dependencies has the reasons and the measures. Until then it
named the install floor, 22.23.0. `engines` did not move, and `dist` comes out
the same to the byte on 22.24.0 and on 26.15.1.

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
  regex pin over all of `src` (see `runtime-floors.md`).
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

## Workflows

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

## Dependabot

`.github/dependabot.yml` carries `cooldown: default-days: 7` on both
update entries, as the family repos do.
