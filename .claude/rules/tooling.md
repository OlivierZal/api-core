---
paths:
  - '/package.json'
  - '/package-lock.json'
  - '/.nvmrc'
  - '/tsconfig*.json'
  - '/sonar-project.properties'
  - '.github/**'
---

# Tooling and workflows

The record is `.claude/decisions/tooling.md`.

- `.nvmrc` is the Node the family is developed on, `26`, decided in configs.
  It says nothing of the Homey's, Node 22: `engines` states that one, and
  the Node 22 leg of the CI is alone in testing on it.
- `typedoc` and its two plugins are pinned here: configs names them in its
  preset and declares them in no field an installer reads.
- `build` empties `dist` before it emits, in the same script: `tsc` never
  deletes, and `files` ships that folder.
- Every workflow is a stub over configs' reusables. The npm pin and every
  `uses:` ref carry one version and move in the same commit.
- After an adoption of configs, dispatch `docs.yml` with `dry-run: true`
  and watch the build half: it is the only rehearsal of the release path.
- SonarCloud files a security hotspot as an issue here. Query
  `/issues/search` with the rule's key before concluding that nothing is
  open. The verdict lives on the issue, and in a comment at the line.
- Dependabot waits seven days on both ecosystems.
