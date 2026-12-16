# Module unit tests

Unit tests for `modules/` use Node's built-in test runner (`node:test` +
`node:assert`) with native TypeScript type stripping, so they run with
**no dependency install** — no npm registry access, no lockfile, no
`node_modules`.

The real `@zuplo/runtime` package only works inside a Zuplo/workerd
deployment (importing it in plain Node terminates the process), so the
tests substitute a minimal stub at `test/zuplo-runtime-stub/`:

- `index.js` — `environment` backed by `process.env`, plus placeholder
  `ZuploContext`/`ZuploRequest` exports (type-only in the real package).
- `hooks.mjs` + `register.mjs` — a Node module-resolve hook that maps the
  bare `@zuplo/runtime` specifier to the stub, so nothing is written to
  `node_modules`.
- `index.d.ts` — typings for editors.

This is test-only scaffolding; it does not affect production code or the
Zuplo runtime used in deployment.

## Running locally

```bash
npm run test:unit
```

which is equivalent to:

```bash
node --import ./test/zuplo-runtime-stub/register.mjs \
     --experimental-strip-types --test test/*.test.ts
```

Requires Node 22.6+ (type stripping and `module.register`).

## Coverage

| Module | Cases |
| --- | --- |
| `modules/api-keys.ts` | auth/JSON/email validation, existing-consumer key issuance, new-consumer creation, transient 5xx retry/recovery, 503/502 classification for lookup and POST mutations, missing env config |
| `modules/auth0-helper.ts` | token + user lookup success, token failure, user lookup failure, network throw |
| `modules/user-rate-limiter.ts` | free / plus / pro / enterprise limits, unknown-plan fallback, no-auth emergency limit |
| `modules/wallet-balance-handler.ts` | auth check, header non-leakage, 404 `api_key_required`, transient lookup retry recovery, 503/502/network error mapping |
| `modules/wallet-topup.ts` | paid vs granted credits, active-wallet selection, missing / inactive wallet, Lago lookup + transaction failures, empty transaction response |
| `modules/zuplo-consumer.ts` (+ sibling handlers) | `Retry-After` parsing, body truncation, backoff retries, timeouts, 429/5xx/401/403/4xx/JSON/network classification, wallet-topup/checkout/delete-payment-method/provisioning/MCP integration |

Tests stub `global.fetch` per case and restore it afterwards; no network
calls are made.
