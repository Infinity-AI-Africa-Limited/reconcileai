# Shopify current-staff order authorization

Every protected embedded App Home call now requires current Shopify staff order access. The signed App Bridge ID token identifies the shop and user. It carries no permissions. The shared `authenticateShopifyEmbeddedRequest` boundary verifies that identity, binds it to an active local store, then calls `authorizeShopifyCurrentStaffOrders` before returning the minimal context. [1]

## Current-user checks

The adapter exchanges the current request's verified ID token at that exact permanent shop's OAuth endpoint. It explicitly requests an **online** access token using the existing app client ID and secret. It does not request offline access, refresh or persist tokens, rotate the store's credentials, or touch onboarding leases. Redirects are rejected. Both provider requests honor the deployment egress guard and have bounded timeouts. [2]

The response must contain a nonempty access token, a positive finite `expires_in`, both scope fields, and an associated user ID matching the signed subject. Unsafe numeric IDs, missing fields and an offline-only response fail closed. The existing scope helper checks the app grant and `associated_user_scope` for the existing `read_orders` capability. Shopify defines the latter as app scopes intersected with current-user permissions. There is no owner/collaborator bypass and no inferred staff-role name. `write_orders` already includes reads in Shopify's semantics; this code never requests it. [1] [3]

A fixed GraphQL `orders(first: 1) { pageInfo { hasNextPage } }` probe uses only that online token. It selects no order records, identifiers, customer fields or amounts. An authorized empty store succeeds. HTTP 401, HTTP 403 and GraphQL `ACCESS_DENIED` fail closed. Partial data with errors, malformed data, timeouts, provider failures and unreadable JSON also fail closed. Expiry is measured conservatively from the exchange request start and checked before and after the probe. The query uses the repository's existing `2026-07` API version. [1] [4]

No permission result is cached. Each protected call repeats exchange and probe, so another staff member's prior grant cannot authorize the current caller, and previously allowed staff must pass Shopify again after revocation. Provider responses and tokens never enter the returned context, browser DTO, queue payload, logs or retained error causes.

## Protected operations and unchanged boundaries

The shared procedure protects `context`, `syncNow`, settlement import preview and commit, `exceptionList` and `exceptionDetail`. An unrelated ReconcileAI cookie, including a super-admin cookie, gives no authority. Case ownership/channel/lifecycle/privacy fences and DTO allow-lists remain unchanged.

Order access is the admission requirement for the existing order-evidence workspace, including its local merchant-settlement file import. It grants no Shopify mutation permission. The import's existing local accountable-administrator and store checks still apply. Case endpoints remain read-only. No case decisions, tenant grants, app billing, payment scopes, all-orders scope or funds movement are added.

`config` remains public configuration. `initialize` remains the separate managed-install boundary and does not reveal order/case evidence. Background webhooks, scheduled syncs and accepted manual-sync jobs continue to use the existing offline token core. The staff check authorizes admission of a refresh request; it does not turn background work into a persisted online user session, nor promise cancellation of already accepted jobs on a later user logout. Online tokens are never passed to jobs.

## Deployment and controlled rehearsal requirements

This implementation uses Shopify's documented exchange directly, not a placeholder or permissive fallback. It has been tested with synthetic responses only. Existing `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET` must identify the same public embedded app as App Bridge. Managed installation must already bind the permanent shop to its correct active tenant. Keep `shopify.app.toml` at `read_orders`; no new scope or configuration flag is needed. [2]

Runtime egress must permit that shop's HTTPS OAuth endpoint and the pinned Admin GraphQL endpoint under the deployment's residency policy. Do not bypass residency controls to make authorization succeed. Missing configuration, blocked egress, a missing associated user/scope response, provider throttling or unsupported online exchange deny protected calls. Keep the interface closed until the runtime can satisfy the contract.

Each protected request now adds two provider calls. App Home polling therefore increases OAuth/API traffic and depends on Shopify availability. Before any deployment, Claude should review the existing polling cadence and controlled-rehearsal latency/rate-limit evidence. Do not introduce a shared permission cache or reuse offline credentials to reduce those calls. A future optimization requires a separately reviewed revocation and per-user cache design.

The owner-authorized rehearsal must exercise staff with and without order access, permission removal, logout/session expiry, two staff users in one store, distinct stores, empty orders, provider denial/outage, and safe DTOs. Verify actual exchange response fields and `ACCESS_DENIED` behavior for this app before submission. No live Shopify calls, credentials, deployment, or submission were used to prepare this increment. Owner merge authority, separate key renewal, privacy/protected-data review, reviewer access and runtime gates remain in place.

## Offline verification

`currentStaffAuthorization.test.ts` tests provider contract handling using an injected transport. `shopifyCurrentStaff.test.ts` runs the real signed-ID verifier, current-user adapter and tRPC middleware with synthetic provider transport, database fixtures and action spies. It proves missing permission and revoked sessions block every protected operation before local reads or import/queue actions. `combinedReadiness.test.ts` keeps the real authorization path and explicitly stubs provider transport alongside its privacy fixture. Existing auth/store/token-core, case DTO and import DTO tests remain in the Shopify regression set.

## References

[1]: https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens "Shopify access tokens and online user permissions"
[2]: https://shopify.dev/docs/apps/build/authentication-authorization/implement-token-exchange "Shopify token exchange and associated user response"
[3]: https://shopify.dev/docs/api/usage/access-scopes "Shopify order read scopes"
[4]: https://shopify.dev/docs/api/admin-graphql/2026-07/queries/orders "Shopify pinned-version orders connection"
