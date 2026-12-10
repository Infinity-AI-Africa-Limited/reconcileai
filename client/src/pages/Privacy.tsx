/**
 * Public privacy notice for ReconcileAI's Shopify Scope A app.
 * Accessible at /privacy without authentication.
 * Draft customer-redaction/retention wording: responsible owner must review the
 * legal wording and effective date before publication. This is not legal approval.
 */
export default function Privacy() {
  return (
    <div className="min-h-screen bg-background text-foreground">
      <div className="container max-w-4xl py-16">
        <h1 className="text-3xl font-bold mb-2">Privacy Notice</h1>
        <p className="text-muted-foreground mb-8">Last updated: October 16, 2026</p>

        <div className="prose prose-neutral dark:prose-invert max-w-none space-y-6">
          <section>
            <h2 className="text-xl font-semibold mt-8 mb-4">1. Who we are</h2>
            <p>
              ReconcileAI is operated by Infinity AI Africa Limited (&quot;Infinity AI&quot;, &quot;we&quot;, &quot;us&quot;, or &quot;our&quot;).
              This notice describes the Shopify Scope A version of ReconcileAI: a read-only order-evidence and
              merchant-provided settlement-evidence reconciliation workspace.
            </p>
          </section>

          <section>
            <h2 className="text-xl font-semibold mt-8 mb-4">2. Shopify data we access and keep</h2>
            <p>
              With your authorization, ReconcileAI requests Shopify&apos;s <code>read_orders</code> permission. We use the
              minimum order evidence needed to compare Shopify orders and refunds with settlement evidence that you provide.
            </p>
            <ul className="list-disc pl-6 mt-2 space-y-1">
              <li><strong>Store metadata:</strong> store domain and primary domain, Shopify store identifier, display name, currency, timezone, and the permission you granted.</li>
              <li><strong>Order and refund evidence:</strong> identifiers and references, amounts and currency, order and refund dates, financial status, cancellation status, and update timestamps.</li>
              <li><strong>Merchant-provided settlement evidence:</strong> for each row you confirm, the order reference, the payment provider&apos;s transaction reference, amount, currency, settlement date, and fee, and limited provenance: whether the row is a payment or a refund, the source you named, and the Shopify staff identifier of the person who submitted the import. The free-text description in your file is not kept.</li>
              <li><strong>Access and operational evidence:</strong> the merchant administrator identity needed to authorize the workspace, sync and reconciliation status, and security/audit events.</li>
            </ul>
            <p className="mt-4">
              ReconcileAI does <strong>not</strong> request Shopify Payments payouts or fee access in Scope A. It does not
              request write permissions, edit Shopify records, issue refunds, or move money. We do not intentionally retain
              customer names, email addresses, phone numbers, delivery addresses, payment-instrument details, or raw Shopify
              webhook payloads. Merchants should avoid uploading customer personal data in settlement files; the Scope A
              importer is designed to minimize the fields it keeps.
            </p>
          </section>

          <section>
            <h2 className="text-xl font-semibold mt-8 mb-4">3. How we use the data</h2>
            <p>We use this data only to provide and protect the requested reconciliation workspace, including to:</p>
            <ul className="list-disc pl-6 mt-2 space-y-1">
              <li>Synchronize the recent Shopify order evidence that you request;</li>
              <li>Compare that evidence with settlement evidence you control and import;</li>
              <li>Present matches, differences, investigation context, and audit evidence to authorized users;</li>
              <li>Prevent duplicate imports, maintain service security, and investigate operational errors; and</li>
              <li>Respond to Shopify&apos;s mandatory privacy webhooks and to valid data-rights requests.</li>
            </ul>
            <p className="mt-4">
              ReconcileAI is a read-only financial-operations control layer. It does not make payments, post to a ledger,
              change Shopify data, or make an autonomous financial decision.
            </p>
          </section>

          <section>
            <h2 className="text-xl font-semibold mt-8 mb-4">4. Sharing and processing locations</h2>
            <p>
              We do not sell Shopify or merchant data. We share it only with service providers that operate the hosting,
              database, secure storage, and communications infrastructure needed to provide ReconcileAI, or where disclosure
              is required by applicable law. Provider custody, processing locations, transfer terms, and contractual
              safeguards require owner confirmation. We do not claim a verified processing region in this notice.
            </p>
          </section>

          <section>
            <h2 className="text-xl font-semibold mt-8 mb-4">5. Security</h2>
            <p>
              The application includes access controls, tenant separation, encrypted Shopify token and privacy-selector
              storage, and audit evidence. These application controls do not establish verified encryption at rest,
              transport configuration, or key custody for every infrastructure provider and retained copy. Please contact
              us promptly if you believe an account or data has been exposed.
            </p>
          </section>

          <section>
            <h2 className="text-xl font-semibold mt-8 mb-4">6. Retention and deletion</h2>
            <p>
              The application does not persist raw Shopify webhook payloads. The settlement importer parses the uploaded
              file in memory rather than storing the original file. This describes application behavior, not verified
              disposal of proxy buffers, infrastructure logs, temporary files, or operator copies. Separate retention
              and disposal decisions remain pending for those holdings and for operational records and recovery copies.
            </p>
            <p className="mt-2">
              For the current Scope A service, field-minimized Shopify order and refund evidence, merchant settlement rows,
              and their finished reconciliation outputs become eligible for removal <strong>90 days</strong> after the latest of the
              evidence&apos;s source date, its most recent Shopify update, and the date we recorded it. A reconciled pair, such
              as an order and the settlement matched to it, is removed together, once both halves have reached that point.
              The control defers removal while an exception on it is open, while a governed review
              of it is in progress, while a match or anomaly on it is awaiting review, while a reconciliation run that reads
              it is queued or running, while a governed control relies on it, while a customer data request for your store
              is not yet answered, or while a customer redaction request for your store remains unresolved. These deferrals
              are not a legally required retention decision or a completed privacy response. The control does not guarantee
              deletion on day 90 or cover every holding. Separately retained receipts use bounded operational counts;
              receipts, keyed suppression identifiers, and audit records still require purpose and retention review.
            </p>
            <p className="mt-2">
              An authenticated, correctly scoped <code>shop/redact</code> request is admitted with a workspace fence,
              credential revocation, and queued deletion work. Delayed requests and changed installations require scope
              checks before admission. The worker addresses known application database and current-object holdings;
              versions, replicas, logs, operator copies, and recovery copies require separate custody and disposition
              evidence. A fence, queued job, application receipt, or manual-review state is not proof of full fulfillment.
            </p>
          </section>

          <section>
            <h2 className="text-xl font-semibold mt-8 mb-4">7. Your choices and requests</h2>
            <p>
              You may ask about access, correction, restriction, or deletion of data associated with your ReconcileAI Shopify
              workspace. To make a request, contact us with your store domain and the nature of the request at{" "}
              <a href="mailto:support@reconcileaiafrica.com" className="text-primary underline">
                support@reconcileaiafrica.com
              </a>.
            </p>
            <p className="mt-2">
              Shopify also sends us the mandatory privacy requests described in its platform requirements. Customer-level
              requests do not uninstall the app. A redaction may temporarily pause writes for its store while the worker runs:
            </p>
            <ul className="list-disc pl-6 mt-2 space-y-1">
              <li>
                <strong><code>customers/data_request</code>:</strong> for orders that have not yet been reconciled, we prepare an
                export of the order evidence we hold. Once it is ready, your store&apos;s ReconcileAI administrator can download it
                for up to 7 days. Where a named order already has reconciliation records (a match, an exception, or an anomaly
                review), or no administrator can receive the export, our team handles the request manually before any export is
                available. The current download verifies the active ReconcileAI administrator, not independently the current
                Shopify store owner. Direct store-owner verification and delivery remain pending acceptance. Generating an
                export or allowing an administrator download does not establish complete rights-request fulfillment.
                Shopify requires completion within 30 days of receipt; the download window does not extend that deadline.
              </li>
              <li>
                <strong><code>customers/redact</code>:</strong> We record the request and, where validated order selectors can
                be processed safely, prevent those orders from being imported again. Existing order/refund and related
                reconciliation evidence may remain pending review of the request&apos;s scope and applicable retention
                requirements. Suppression and field minimization are not represented as completed erasure. We retain the
                encrypted request selectors for this review. Invalid or unsupported requests require manual review.
              </li>
              <li>
                <strong><code>shop/redact</code>:</strong> handled as described in section 6.
              </li>
            </ul>
          </section>

          <section>
            <h2 className="text-xl font-semibold mt-8 mb-4">8. Changes to this notice</h2>
            <p>
              We may update this notice when the Scope A service or applicable requirements change. The current version and
              its effective date will be posted on this page.
            </p>
          </section>

          <section>
            <h2 className="text-xl font-semibold mt-8 mb-4">9. Contact</h2>
            <p>
              <strong>Infinity AI Africa Limited</strong><br />
              Email: <a href="mailto:support@reconcileaiafrica.com" className="text-primary underline">support@reconcileaiafrica.com</a><br />
              Website: <a href="https://www.reconcileaiafrica.com" className="text-primary underline">www.reconcileaiafrica.com</a>
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}
