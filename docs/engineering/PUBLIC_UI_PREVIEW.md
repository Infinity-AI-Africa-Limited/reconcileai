# Backend-isolated public UI preview

This is an explicit public-page preview, not a working reconciliation demo, real-session authentication check, production runtime validation or release clearance.

## Why it exists

Vite alone serves SPA HTML for unknown routes. The application's relative `/api/trpc` requests therefore received `<!doctype html>` and failed JSON parsing. Do not fix this by starting the production-capable bootstrap with project credentials: that process can run boot recovery, seed jobs and connectors.

## Start in a sandbox only

Use the platform-managed development command, keeping its actual declared port. `env -i` starts Vite with no inherited variables, so no database or SHOPLINE credential is in its environment. The outer shell finds the Node directory first:

```sh
env -i PATH="$(dirname "$(command -v node)"):/usr/local/bin:/usr/bin:/bin" HOME=/tmp NODE_ENV=development RECONCILEAI_PUBLIC_UI_PREVIEW=1 ./node_modules/.bin/vite --host 0.0.0.0 --port 3000 --strictPort
```

The plugin reads the explicit opt-in from the process, not a dotenv file, hostname, missing database configuration or a client-supplied flag. It activates only for standalone Vite development serving. It is disabled for build, `vite preview`, production mode and Express middleware mode. Vite configuration retains its object export because Express imports and spreads it.

## Supported behavior

The plugin installs a separate minimal tRPC router on Vite's existing listener before SPA fallback. Only `auth.me` exists and returns synthetic signed-out `null`; no real session is checked. Single/batch envelopes and errors use the installed tRPC adapter and SuperJSON. Non-empty/malformed input is rejected, request body parsing is capped at 64 KiB, and responses use no-store. Unknown procedures cannot reach the real application. Other `/api` paths return static JSON 503 instead of HTML; `/api-ingestion` remains a UI path at the HTTP layer.

The client derives one shared development-only flag. Preview requests omit credentials and do not attach portal/POC headers. A visible banner discloses unavailable authentication, tenant data, reconciliation and connectors. Only home, privacy, terms and support components may mount; other routes render an unavailable card without mounting login, magic-login, protected or integration components. Home login/guest controls are disabled and handlers guarded. Normal non-preview transport, route guards, application API, bootstrap and production configuration are unchanged.

This isolates the API from production but is not literal offline browsing: existing fonts and public images still use external hosts. Existing public-page copy is not a fresh attestation of compliance, performance or deployment status.

## Validation

`tools/publicUiPreview.test.ts` uses temporary local static fixtures and actual finite Vite listeners, real HTTP and the same tRPC SuperJSON batch transport as the home page. It tests all activation exclusions, single/batch auth, unknown query/mutation denial, mixed batches, malformed input/method errors, API catchall and the similarly named UI route. It does not import application routers or use DB, Redis, storage, email or model APIs.

Run under a cleared environment:

```sh
env -i PATH="$(dirname "$(command -v node)"):/usr/local/bin:/usr/bin:/bin" HOME=/tmp NODE_ENV=test ./node_modules/.bin/vitest run tools/publicUiPreview.test.ts --maxWorkers=1 --minWorkers=1
```

Also check application and helper/test types and build with `NODE_ENV=production RECONCILEAI_PUBLIC_UI_PREVIEW=1`. CI's built-pages check (`.github/scripts/check-built-pages.mjs`) fails any build that still carries the preview's banner, fallback page, API error or flag, so the dead-code elimination is checked on every pull request, not once by hand. `client/src/lib/publicUiPreview.test.ts` keeps the flag readable where nothing defines it, as under vitest. Browser verification must establish actual home-page rendering and direct-route isolation, not only local HTTP 200.

Owner-only merges, separate key renewal, Release 1 accepted portable backup plus isolated restore and Shopify submission holds remain unchanged. No production access, migration, deployment or release approval follows from this fix.
