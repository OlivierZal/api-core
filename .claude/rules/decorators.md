---
paths:
  - 'src/decorators/**'
  - 'src/api/session-api.ts'
  - 'tests/unit/{setting,sync-devices}-decorator.test.ts'
---

# Decorators

The record is `.claude/decisions/decorators.md`.

- The storage key of a `@setting` accessor is its name, and hosts already
  hold values under `expiry`, `loginBackoffUntil`, `password` and
  `username`. Rename one, or make it a `#private` accessor, and the stored
  value is lost. The suites pin the four literals.
- `HasSettingManager` and `HasNotifySync` stay unexported, and listed in
  typedoc's `intentionallyNotExported`.
- `syncDevices` is a factory, `@syncDevices()`. It awaits the method, then
  hands `notifySync` its parameter as it was given, `undefined` included.
  A method that rejects notifies nothing.
