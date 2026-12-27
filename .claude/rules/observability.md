---
paths:
  - 'src/observability/**'
  - 'src/http/**'
  - 'tests/unit/{events-emitter,failure-log,failure-streaks,http-client,observability,redaction}.test.ts'
---

# Redaction and logs

The record is `.claude/decisions/observability.md`.

## Redaction

- The vocabulary is injected, never owned. `createRedaction` adds a
  client's keys to `BASE_SENSITIVE_KEYS`, which holds what both clients
  shared, so that adopting the core can only redact more.
- `HttpError` sanitizes its whole snapshot in its constructor: request
  headers, body, params and URL query, response headers and body. Never
  move that to log time, where one call site can forget it.
- Every seat takes the engine and defaults to the base one: `HttpClient`,
  `HttpError`, the `APICall*` shells, `createAPICallErrorData`, and
  `SessionAPI` with each line it writes about a call. A new line that
  prints a request or a response takes it too.
- A URL goes through `redactUrl`, never through `redactValue`, which reads
  a query of one pair as a single harmless key.
- `describeFailure` is the only say a client has in the message of an
  `HttpError`. It sees the body before redaction, so it never copies that
  body into the message.

## Personal data

- It is a second tier of the same engine (`personalDataKeys`), declared
  apart from the credentials and blanked alike at every seat. The core
  names no such key: it does not know the fields of a wire.
- `notPersonalUnder` gives one seat back, by the nearest enclosing key.
  Declare the word personal and exempt the seat, never the reverse: a list
  of the places where a word is personal leaves the next one in clear.
- The engine throws when it is built on an exemption that names a
  credential, an undeclared key or a parent that is itself blanked.
- `null` under a blanked key prints as `null`. An empty string stays
  masked.

## What a line holds

- One record is one line of compact JSON. A body whose redacted text
  passes `MAX_LOGGED_BODY_BYTES` is left out whole and counted, never cut:
  a Homey report keeps about a hundred lines, and has a size it can no
  longer be sent at.
- A known failure is one line that names its chain of causes, through
  `logFailure`. A programming error keeps its object, whose stack alone
  locates it. A wrapper is judged by what it wraps: a `RegistrySyncError`
  over a bug keeps the object too.
- A failure that repeats is one event. `FailureStreaks` reports it when it
  opens, when its reason changes and at most every five minutes, then
  closes it with one line that counts it. The reason has to be stable from
  one attempt to the next: never a value read off the payload.
- Two lines keep the error object on purpose: `fireAndForget`'s, and
  `LifecycleEmitter`'s about a callback that threw.
