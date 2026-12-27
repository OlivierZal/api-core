---
paths:
  - 'src/{api,errors,resilience}/**'
  - 'tests/unit/{authentication-errors,cause-chain,disposable-timeout,errors,rate-limit-gate}.test.ts'
  - 'tests/unit/{resilience-policies,retry-backoff,retry-guard,session-api,session-expiry,sync-manager}.test.ts'
---

# The session mechanism

The record is `.claude/decisions/session.md`.

## The seam

- Both clients subclass `SessionAPI`, and this machinery has no other
  copy. A client fills in the abstract hooks, and may override `logError`.
  What differs by data alone is an option of the constructor.
- `toAuthFailure(error, message)` answers an `AuthenticationError`, or
  `null`. A subclass then throws the original error bare, in a second
  statement, never `throw this.toAuthFailure(…) ?? error`, which the
  family's lint refuses.
- The transport arrives already built. Each client keeps its own
  `instanceof HttpClient`, against its own subclass: made here, that check
  would accept a bare client that knows none of the client's secret keys.
- `requestData`, `safeRequest`, `classifyError` and the `Result` type stay
  in the client: they sit on the zod boundary.

## Verdicts

- A resume is judged by the sign-in round-trip, never by
  `isAuthenticated()`. A sign-in refused over a session that still stands
  is a failed resume; read off the session, it hands back the credential
  the server has just refused.
- `reuseSucceeded` answers on the session, never on the registry: the
  refresh of the boot probe is best-effort.
- `syncRegistry` is best-effort. The boot probe and the sync timer call
  it. `enforceRegistrySync` propagates, and only an accepted sign-in calls
  it. Swapped, a network blip rejects a client's `create()`, or a sign-in
  resolves over an empty registry.
- `authenticate()` wraps a failed enforced sync in `RegistrySyncError`,
  with its cause. A refused credential is never wrapped.
- A definitive refusal is recorded, a throttle or a transport failure
  never is. The next accepted sign-in lifts it, and `isSessionServable()`
  is its one protected read.
- A loss is announced only when it is definitive: the stored credential
  was refused, or a session died with nothing to sign back in with. Any
  other failure announces nothing and is retried: a throttle at the end of
  the pause the server announced, two hours at most, and the rest a minute
  later.

## Concurrency

- `resumeSession()` is single-flight. A caller that joins once the sign-in
  is accepted answers without awaiting the enforced sync, because that
  sync is what triggered it. Never simplify that branch into an `await`.
- `ensureSession()` lets the refresh's own requests through, by an
  `AsyncLocalStorage` of the instance. Joined, they would wait for
  themselves for ever.
- The end of a sign-in asks two questions, in this order: did a sign-out
  land meanwhile, and did a later sign-in start. It is the order of start
  that counts, never the order of the answers.

## Timers

- Two things pause automatic sign-ins, under one stored deadline
  (`loginBackoffUntil`). A refusal or a throttle, from the `catch` around
  `doAuthenticate` and nowhere else: fifteen minutes, or the server's own
  window. And a restore that fails for any other reason: one minute, which
  keeps a five-second refresh from turning an outage into a sign-in per
  tick. A failed `authenticate()` that is no refusal pauses nothing.
- A backoff gate that refuses owes one retry at its deadline: without it
  nothing starts the sync timer again. A definitive refusal owes none, and
  its pair waits for the user. Keep the delay bounded: past 2^31-1 ms,
  `setTimeout` fires at once.
- A mutation holds the sync timer until three seconds after its answer. A
  hold delays the next tick and never brings it forward. A read holds
  nothing.
- Two clocks, by what the value is for. A duration, the retry guard, the
  sync timer and the failure streaks live in memory and read
  `performance.now()`, which no clock change moves. A pause on sign-ins is
  stored and has to survive a restart, so its deadline is a wall-clock
  instant; so is the rate-limit gate's.
- `authenticate()` logs why a sign-in did not complete and throws as well:
  every host has dropped that error.
