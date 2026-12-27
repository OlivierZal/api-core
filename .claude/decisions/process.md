# Process and documents: the record

The dated record behind the "Always" and "Process" sections of `CLAUDE.md`.

## The README and its reader

The README speaks to the package's USER: what it gives, how to install
it and how to use it, with examples that compile. It never explains
how the package is built or why (owner's rule, 2026-11-22): the
architecture and the full surface are the generated reference's, the
doctrine and its reasons are `CLAUDE.md`'s and `.claude/`'s, the
workflow is CONTRIBUTING.md's. The reference shows PROTECTED members here, against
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

## Governance files

`SECURITY.md` and `CONTRIBUTING.md` exist because this package is a
public npm artifact whose code runs on end-user hardware inside the
consuming SDKs. There is deliberately **no `CHANGELOG.md`**: the
changelog channel is the GitHub release notes, written around what a
consuming SDK must do to adopt the release.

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
