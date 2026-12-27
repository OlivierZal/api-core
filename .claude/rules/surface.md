---
paths:
  - 'src/index.ts'
  - 'src/*/index.ts'
  - '/package.json'
  - '/typedoc.config.js'
  - 'tests/unit/{api-surface,export-map}.test.ts'
---

# The published surface

The record is `.claude/decisions/surface.md`.

- `tests/unit/api-surface.test.ts` pins every value the root barrel
  exports. A deliberate change edits that list and counts again the ledger
  of exports nobody imports, in the record.
- An export with no importer stays: it costs a client nothing, and
  removing it would be a major for nothing.
- What a client re-exports is the core's own binding, so that `instanceof`
  holds across the two. Its reference then renders the doc comment written
  here: a `{@link}` names a symbol both clients export, and code font names
  any other.
- The reference shows protected members, a subclass being what a client
  writes. Each hook, helper and protected property needs its doc comment;
  the docs build cannot see that an accessor or a property lacks one.
- The root barrel never re-exports `./testing`: production code would load
  vitest.
