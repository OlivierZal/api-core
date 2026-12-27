---
name: release
description: Release @olivierzal/api-core, then adopt the release in melcloud-api and heatzy-api.
disable-model-invocation: true
---

# Release, then adopt

A mechanism fixed here reaches nobody until both clients carry the new
pin, and then the apps carry the clients'.

## Release

1. Version by the contract. A changed public or protected shape is a major
   even when both clients already comply.
2. Bump `version` in a pull request
   (`npm version X.Y.Z --no-git-tag-version`).
3. Once it is merged, publish the GitHub release `vX.Y.Z` on that commit
   of `main`. Its notes are the only changelog: what a client has to do,
   and which log line or verdict changes for its users.
4. Follow `publish.yml` and `docs.yml` to their end.
5. Prove it through the registry,
   `npm view @olivierzal/api-core@X.Y.Z version`, before saying it is
   published.

## Adopt, one pull request per client

1. Move the exact pin, then run the client's whole suite. Its contract
   kernel (`tests/contracts/session-lifecycle.test.ts`) says what moved
   for that wire.
2. A clause of that kernel changes only when the release says it does.
3. The client's README states figures that live here, such as retries,
   delays and windows. Read them again against the new version.
4. Release the client, then adopt it in its app.
