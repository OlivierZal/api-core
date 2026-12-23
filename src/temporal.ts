// Re-export of `temporal-polyfill` as the single Temporal entry point
// for the rest of the codebase. Two runtimes this package serves have
// no native `Temporal`: Node 22, the Homey's own, and the phone engines
// a page may load this module in (Safari has it from 27.3). The polyfill
// stays as long as either is served, so the end of life of Node 22 does
// not lift it. A Node version does not prove `Temporal` either: a Node
// built without a Rust toolchain leaves it out, with a warning.
// The polyfill's default entrypoint delegates to the native `Temporal`
// when the runtime provides one, so newer runtimes get the native
// implementation through this same import.
//
// The polyfill's `Intl` export is re-exported too: it is the
// Temporal-aware `Intl.DateTimeFormat` that formats Temporal objects
// (e.g. `PlainDate`) directly, which the runtime's own `Intl` cannot do
// until it ships the ECMA-402 Temporal integration.
//
// Re-exporting via `export { ... }` preserves both the value and the
// type namespace, so consumers can write `Temporal.Instant.from(...)`
// and `function f(x: Temporal.Instant)` from a single import.

export { Intl, Temporal } from 'temporal-polyfill'
