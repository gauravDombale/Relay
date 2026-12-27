# ADR 0009: A small schema language for run inputs

Status: Accepted · 2026-12-27 (the owner delegated implementation choices)

## Context
Authors describe the input their workflow accepts, and every run is checked against it. These schemas come from users, so they are untrusted. Full JSON Schema validators compile schemas into JavaScript, follow references and run regular expressions.

## Alternatives
- **Ajv with author schemas:** complete, but it generates code from untrusted input, and `pattern` allows regular expressions that take exponential time.
- **No schema:** simple, but mistakes appear only after tasks have run.

## Decision
Support a subset of JSON Schema, checked by a small interpreter in `packages/domain`:

| Type | Keywords |
|---|---|
| all | `title`, `description` |
| `string` | `enum`, `minLength`, `maxLength` |
| `number`, `integer` | `enum`, `minimum`, `maximum` |
| `array` | `items`, `minItems`, `maxItems` |
| `object` | `properties`, `required`, `additionalProperties` (true or false) |
| `boolean`, `null` | none |

Any other keyword is rejected when the workflow is published, so nothing is silently ignored. Schemas may be 10 levels deep. Handlers describe their configuration in the same language.

Ajv is still used for Relay's own API schemas, which are trusted.

## Consequences
- Valid schemas remain valid JSON Schema, so other tools can read them.
- Unions, formats and patterns are unavailable.

## Revisit when
Authors need unions or formats. Named formats with fixed, safe checks would be the first addition.
