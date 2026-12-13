# Shopify offline privacy acceptance contract

`tools/shopifyPrivacyDisposition.ts` validates a request-scoped disposition plan against execution receipts and an accepted evidence index. It performs no deletion, disclosure, storage call, database write or current-request completion. It is deliberately outside the production worker path.

## Run a screened local receipt

```sh
node --import tsx tools/validateShopifyPrivacyReceipt.ts /approved/local/screened-receipt.json
```

The JSON pack has exactly three keys: `plan`, `execution` and `evidence`. Exported Zod schemas define the complete version-one contract. The CLI reads one local file of at most 2 MiB. It prints only a bounded decision, error codes and a receipt digest. Exit status is zero for an accepted disposition, one for an incomplete disposition and two for invalid input or usage.

Use a cleared environment with only synthetic settings for tests. Do not run an application bootstrap or connect production services to generate fixtures. Run the acceptance suite with:

```sh
node node_modules/vitest/vitest.mjs run tools/shopifyPrivacyDisposition.test.ts
node node_modules/typescript/bin/tsc -p tsconfig.tests.json
```

## Sixteen holdings and their postconditions

`tools/shopifyPrivacyHoldings.ts` defines the fixed holding IDs, their required coverage facets and source anchors. These anchors identify source holdings and gaps, not live inventory results. The contract includes order/refund evidence, merchant settlement evidence and transient input, reconciliation derivatives, store attribution, encrypted credentials, leases/cursors, selectors, artifacts, queue state, tombstones, ledgers/receipts, service logs, reports/caches, storage copies and recovery copies.

Every holding must occur exactly once in the plan. Every holding needs an execution receipt and accepted evidence for every required facet. Each item requires one disposition:

- `delete` requires deleted count equal to the inventoried count, no retained records and no unaccounted remainder.
- `disclose` requires the complete inventoried count in the delivered access output. This is allowed only for attributable evidence categories, not credentials, selectors or operational state.
- `accepted_lawful_hold` requires a specific accepted legal decision, purpose, restrictions, accountable role and a future review date. A finite retention end, when supplied by the owner, must also be valid. The validator selects no retention duration.
- `absent` requires zero inventoried records and accepted inventory/postcondition evidence. A minimized query or empty order list is not absence proof.
- `not_applicable` requires an accepted scope exclusion and zero relevant records. Selectors cannot use this disposition to skip disposal.
- `manual_review` always fails acceptance.

Facets include object versions, replicas, temporary/operator copies, proxy/support logs and deletion reapplication before restored data is reused. The current `storage.ts` helpers list/delete current keys, not all object versions. A successful current-object delete therefore cannot cover every required storage facet.

For access, selectors must be disposed of or evidenced absent. The response must have integrity-checked full-byte delivery and accepted store-owner verification. A generated/available artifact, a claimed administrator or an unconfirmed download cannot satisfy delivery. Email-only and customer-only requests require independent selector-coverage evidence. The current selector code does not itself supply that evidence.

## Scope and final decision

Plan, execution, evidence and final transition bind to the same tenant, store, internal request, topic and opaque installation digest. Accepted evidence also binds to the exact source revision and plan digest. Execution requires evidence of the owning lease, parent compare-and-set, store fence, compatible tenant lifecycle, unchanged installation, settled uploads/exports and unchanged other tenants/stores.

The final parent and child transition must match the computed decision. A parked or completed expected parent cannot be overwritten. Access starts from `awaiting_delivery`; redaction starts from `processing`. These are acceptance preconditions, not a new transition API for existing jobs.

The result distinguishes:

- `fulfilled_access`: accepted coverage and direct owner delivery; `fulfillmentComplete: true`, `deletionComplete: false`.
- `fulfilled_erasure`: accepted deletion/absence/exclusion coverage; both completion flags true.
- `accepted_lawful_hold`: a separate retained-data outcome; both completion flags false, with parent and child `blocked_legal_retention` in the supplied receipt model.
- `incomplete`: any missing, contradictory, pending, failed or manual-review input; both completion flags false and no receipt digest.

The current customer/shop job schemas and workers do not implement this generalized legal-hold transition. A future integration needs a separately reviewed state-machine change. Never write an offline receipt back to current request state by treating validation as execution.

## Accepted evidence and replay

Evidence entries contain screened SHA-256 references, bounded kinds/roles, source revision, exact scope, plan digest and acceptance time. They must refer to an approved private evidence system. Do not include evidence bodies, selector values, customer contacts, provider IDs, legal opinions, private agreements, URLs, storage keys or credentials. A digest is an opaque reference, not anonymization or permission to publish a real request index.

The caller is responsible for authenticating evidence acceptance and authority. This tool checks consistency; it cannot verify signatures, read the underlying evidence, establish live custody or prove a person's legal conclusion. Anyone can manufacture a self-consistent synthetic pack. A passing synthetic fixture proves validator behavior only.

Plan digests normalize holding/facet order. Per-holding operation keys bind to that digest. Identical replay receipts collapse without double-counting; conflicting duplicates fail. The accepted receipt digest is stable under reordered inputs and identical replay. Plan changes invalidate existing evidence acceptance. Review time is supplied as `execution.asOf`; no wall clock or environment is consulted.

## Decisions still required before actual fulfillment

The privacy/legal owner must decide deletion versus any specific legally required retention for each attributable holding, including derivatives, audit/control evidence, selectors, tombstones and screened receipts. The owner must accept purposes, access/use restrictions, review/end dates and accountable custody. Open control work, suppression and the selected normal 90-day terminal-evidence rule do not establish a privacy-request exemption.

Security and recovery owners must establish actual version/replica/log/operator/backup custody and disposal coverage. Recovery acceptance must prevent reuse before deletion obligations are reapplied. The owner must approve the exact installation/tenant scope and direct store-owner recipient authority. Engineering must then implement and review only those approved execution paths and obtain accepted outcome evidence through a separately authorized exercise.

No synthetic fixture fulfills any current request. No production deletion, legal acceptance, submission, release or merge is authorized by this contract.
