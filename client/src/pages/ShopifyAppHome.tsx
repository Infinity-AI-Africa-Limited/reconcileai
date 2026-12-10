import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, CircleAlert, Clock3, FileSpreadsheet, LoaderCircle, RefreshCw, ShieldCheck, Sparkles, Upload } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  initializeShopifyManagedInstall,
  isAccessRefusal,
  loadShopifyAppHomeContext,
  shopifyAppHomeErrorMessage,
  subscribeShopifyAccessRefusal,
  appHomeErrorCode,
  ShopifyAppHomeClientError,
  type ShopifyAppBridgeContext,
  type ShopifySettlementField,
} from "@/lib/shopifyAppBridge";
import { SHOPIFY_APP_DISPLAY_NAME } from "@/lib/shopifyAppIdentity";
import { shopifyExceptionWorkspaceHandoff } from "@/lib/shopifyExceptionHandoff";
import { SETTLEMENT_MAPPING_FIELDS } from "@/lib/shopifySettlementMapping";
import { useShopifySettlementEvidence } from "@/hooks/useShopifySettlementEvidence";
import { useShopifyOrderSync } from "@/hooks/useShopifyOrderSync";
import { SHOPIFY_INITIAL_ORDER_WINDOW_DAYS } from "@shared/shopifyOrderSync";
import { useShopifyCaseReview } from "@/hooks/useShopifyCaseReview";
import { ShopifyCaseReviewPanel } from "@/components/ShopifyCaseReviewPanel";

/** Radix Select forbids an empty item value, so "no column" needs a sentinel. */
const NOT_IN_FILE = "__reconcileai_not_in_file__";

const FIELD_LABELS: Record<ShopifySettlementField, string> = {
  orderRef: "Order reference (match key)",
  gatewayRef: "Provider transaction reference",
  amount: "Settled amount",
  currency: "Currency",
  settledAt: "Settlement date",
  fee: "Fee",
  description: "Description",
};

function formatTimestamp(value: string | null): string {
  if (!value) return "Not yet synced";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Not available" : date.toLocaleString();
}

export default function ShopifyAppHome() {
  const [context, setContext] = useState<ShopifyAppBridgeContext | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const settlement = useShopifySettlementEvidence();
  const cases = useShopifyCaseReview(context, settlement.result);
  // An access refusal (session not verified, or no order access) clears the
  // verified context, back to the "not ready" card, whichever call on this page
  // met it: a sync request, a case read or an import, not only the poll.
  useEffect(() => subscribeShopifyAccessRefusal((code) => {
    setContext(null);
    setError(shopifyAppHomeErrorMessage(new ShopifyAppHomeClientError(code)));
  }), []);
  // No full-page spinner while polling. Any other failure keeps the last
  // verified view under a warning, which the next successful refresh clears —
  // one transient failure must not leave a stale banner over a recovered page.
  const refreshContext = useCallback(async () => {
    try {
      setContext(await loadShopifyAppHomeContext());
      setError(null);
    } catch (err) {
      setError(shopifyAppHomeErrorMessage(err));
      if (isAccessRefusal(appHomeErrorCode(err))) setContext(null);
    }
  }, []);
  const orderSync = useShopifyOrderSync(context?.sync ?? null, refreshContext);
  // This page's own origin: the platform serves App Home, so the workspace is here too.
  const exceptionWorkspace = shopifyExceptionWorkspaceHandoff(window.location.origin);

  const load = async () => {
    setLoading(true);
    setError(null);
    setContext(null);
    try {
      await initializeShopifyManagedInstall();
      setContext(await loadShopifyAppHomeContext());
      // A refusal of an older request heard mid-load is overtaken by this answer.
      setError(null);
    } catch (err) {
      setError(shopifyAppHomeErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  if (loading) {
    return (
      <main className="min-h-screen bg-slate-50 px-5 py-8 text-slate-950">
        <div className="mx-auto flex max-w-3xl items-center gap-3 rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <LoaderCircle className="h-5 w-5 animate-spin text-[#F47458]" />
          <p className="text-sm">Verifying your Shopify session and {SHOPIFY_APP_DISPLAY_NAME} workspace…</p>
        </div>
      </main>
    );
  }

  if (!context) {
    return (
      <main className="min-h-screen bg-slate-50 px-5 py-8 text-slate-950">
        <Card className="mx-auto max-w-2xl border-amber-200 shadow-sm">
          <CardHeader className="space-y-3">
            <CircleAlert className="h-8 w-8 text-amber-700" />
            <CardTitle className="text-2xl text-[#1B365D]">This Shopify workspace is not ready</CardTitle>
            <CardDescription className="text-base leading-relaxed text-slate-600">
              {error ?? `${SHOPIFY_APP_DISPLAY_NAME} could not verify this Shopify session.`}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button className="bg-[#1B365D] hover:bg-[#102A43]" onClick={() => void load()}>
              <RefreshCw className="mr-2 h-4 w-4" /> Try again
            </Button>
          </CardContent>
        </Card>
      </main>
    );
  }

  const hasPriorSyncIssue = orderSync.progress === "failed";
  return (
    <main className="min-h-screen bg-[#F8F9FA] px-4 py-6 text-slate-950 sm:px-6 lg:px-8">
      <div className="mx-auto max-w-6xl space-y-6">
        <header className="flex flex-col justify-between gap-4 border-b border-slate-200 pb-5 sm:flex-row sm:items-end">
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.18em] text-[#F47458]">{SHOPIFY_APP_DISPLAY_NAME} × Shopify</p>
            <h1 className="mt-2 text-3xl font-bold tracking-tight text-[#1B365D]">Order-evidence workspace</h1>
            <p className="mt-2 max-w-2xl text-sm leading-6 text-slate-600">
              Compare recent Shopify order evidence with settlement evidence you control and inspect this store’s cases inside Shopify Admin. Inspection is read-only; decisions, approvals and closure are not editable in this embedded workspace.
            </p>
          </div>
          <div className="rounded-lg border border-slate-200 bg-white px-4 py-3 text-sm shadow-sm">
            <p className="font-semibold text-slate-900">{context.store.displayName}</p>
            <p className="mt-0.5 font-mono text-xs text-slate-500">{context.store.shopDomain}</p>
          </div>
        </header>

        <div className="grid gap-4 md:grid-cols-3">
          <Card className="border-slate-200 shadow-sm">
            <CardHeader className="space-y-2 pb-4">
              <ShieldCheck className="h-5 w-5 text-[#1B365D]" />
              <CardTitle className="text-base">Read-only Shopify access</CardTitle>
              <CardDescription>{SHOPIFY_APP_DISPLAY_NAME} reads minimal recent order evidence only. It cannot edit orders, issue refunds, move money, or change store settings.</CardDescription>
            </CardHeader>
          </Card>
          <Card className="border-slate-200 shadow-sm">
            <CardHeader className="space-y-2 pb-4">
              <Clock3 className="h-5 w-5 text-[#1B365D]" />
              <CardTitle className="text-base">Order evidence freshness</CardTitle>
              <CardDescription>{formatTimestamp(context.sync.lastSuccessfulAt)}</CardDescription>
            </CardHeader>
          </Card>
          <Card className="border-slate-200 shadow-sm">
            <CardHeader className="space-y-2 pb-4">
              <Sparkles className="h-5 w-5 text-[#1B365D]" />
              <CardTitle className="text-base">Scope A boundary</CardTitle>
              <CardDescription>Shopify Payments settlement, payout and fee data are not connected in this release. You provide the settlement evidence used for reconciliation.</CardDescription>
            </CardHeader>
          </Card>
        </div>

        {error ? (
          <div className="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950">
            <CircleAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-700" />
            <p>{error}</p>
          </div>
        ) : null}

        {hasPriorSyncIssue ? (
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950">
            The last order-evidence sync needs attention. Run a new sync below; {SHOPIFY_APP_DISPLAY_NAME} will use Shopify’s current record and will not change anything in Shopify.
          </div>
        ) : null}

        <Card className="border-slate-200 shadow-sm">
          <CardHeader>
            <CardTitle className="text-xl text-[#1B365D]">1. Refresh Shopify order evidence</CardTitle>
            <CardDescription>
              The first controlled sync reads the last {SHOPIFY_INITIAL_ORDER_WINDOW_DAYS} days of orders, the most this read-only permission allows, and can take a few minutes for a busy store. Subsequent syncs use a corrective overlap so order updates are rechecked safely.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <Button className="bg-[#F47458] hover:bg-[#dd5e45]" disabled={!orderSync.canRequest} onClick={() => void orderSync.request()}>
              {orderSync.requesting || orderSync.progress === "pending" ? <LoaderCircle className="mr-2 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-2 h-4 w-4" />}
              {orderSync.progress === "pending" ? "Refreshing in the background…" : "Sync recent Shopify order evidence"}
            </Button>
            {orderSync.error ? (
              <p className="text-sm text-amber-800">{orderSync.error}</p>
            ) : null}
            {orderSync.progress === "pending" ? (
              <p className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700">
                Order evidence is refreshing in the background. A store’s first sync reads {SHOPIFY_INITIAL_ORDER_WINDOW_DAYS} days and can take several minutes. You can leave this page; the result will be here when you return.
              </p>
            ) : null}
            {orderSync.progress === "stalled" ? (
              <p className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950">
                The requested refresh has not finished. It may still be running for a very large store, or it was interrupted. You can request it again; a refresh already running for this store is not started twice.
              </p>
            ) : null}
            {orderSync.progress === "current" && orderSync.requestedHere ? (
              <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-950">
                <div className="flex gap-3">
                  <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-700" />
                  <p><span className="font-semibold">Order evidence refreshed</span> at {formatTimestamp(context.sync.lastSuccessfulAt)}.</p>
                </div>
              </div>
            ) : null}
          </CardContent>
        </Card>

        <Card className="border-slate-200 shadow-sm">
          <CardHeader>
            <CardTitle className="text-xl text-[#1B365D]">2. Add settlement evidence</CardTitle>
            <CardDescription>
              Upload a payout, settlement, payment-provider or courier export you obtained from your provider. {SHOPIFY_APP_DISPLAY_NAME} checks the columns before it writes any evidence.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="settlement-file">Settlement export</Label>
                <Input
                  id="settlement-file"
                  type="file"
                  accept=".csv,.txt,.xlsx,.xlsm,.xlsb,.xls"
                  disabled={settlement.busy !== null}
                  onChange={(event) => settlement.chooseFile(event.target.files?.[0] ?? null)}
                />
                <p className="text-xs text-slate-500">CSV or Excel, up to 10MB. File contents are never shown in this workspace.</p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="settlement-source">Evidence source</Label>
                <Input
                  id="settlement-source"
                  value={settlement.sourceLabel}
                  maxLength={80}
                  disabled={settlement.busy !== null}
                  placeholder="For example: bank export or courier COD"
                  onChange={(event) => settlement.updateSourceLabel(event.target.value)}
                />
                <p className="text-xs text-slate-500">Use a label that identifies where you obtained this merchant-provided evidence.</p>
              </div>
            </div>

            <div className="flex flex-wrap gap-3">
              <Button
                variant="outline"
                disabled={!settlement.canCheck}
                onClick={() => void settlement.checkColumns()}
              >
                {settlement.busy === "checking" ? <LoaderCircle className="mr-2 h-4 w-4 animate-spin" /> : <FileSpreadsheet className="mr-2 h-4 w-4" />}
                {settlement.busy === "checking" ? "Checking columns…" : "Check columns"}
              </Button>
              <Button
                className="bg-[#1B365D] hover:bg-[#102A43]"
                disabled={!settlement.canImport}
                onClick={() => void settlement.importEvidence()}
              >
                {settlement.busy === "importing" ? <LoaderCircle className="mr-2 h-4 w-4 animate-spin" /> : <Upload className="mr-2 h-4 w-4" />}
                {settlement.busy === "importing" ? "Importing evidence…" : `Import${settlement.preview ? ` ${settlement.preview.totalRows} row(s)` : " evidence"}`}
              </Button>
            </div>

            {settlement.error ? (
              <div className="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950">
                <CircleAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-700" />
                <p>{settlement.error}</p>
              </div>
            ) : null}

            {settlement.preview ? (
              <div className="space-y-4 rounded-lg border border-slate-200 bg-slate-50 p-4">
                <div className="flex items-start gap-3 text-sm">
                  {settlement.preview.missingRequired.length === 0 ? (
                    <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-700" />
                  ) : (
                    <CircleAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-700" />
                  )}
                  <div>
                    <p className="font-semibold text-slate-900">
                      {settlement.preview.missingRequired.length === 0
                        ? `${settlement.preview.totalRows} row(s) are ready for import`
                        : "Required columns are missing"}
                    </p>
                    {settlement.preview.missingRequired.length > 0 ? (
                      <p className="mt-1 text-slate-600">
                        {SHOPIFY_APP_DISPLAY_NAME} needs {settlement.preview.missingRequired.map((field) => FIELD_LABELS[field]).join(" and ")}.
                      </p>
                    ) : null}
                  </div>
                </div>

                <div>
                  <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Column mapping</p>
                  <p className="mt-1 text-xs text-slate-500">
                    Confirm which column holds each value, or correct one {SHOPIFY_APP_DISPLAY_NAME} detected wrongly. Fields marked Required must be mapped.
                  </p>
                  <div className="mt-2 grid gap-2 sm:grid-cols-2">
                    {SETTLEMENT_MAPPING_FIELDS.map(({ field, required }) => (
                      <div key={field} className="space-y-1.5 rounded-md bg-white px-3 py-2">
                        <div className="flex items-center justify-between gap-2">
                          <Label htmlFor={`settlement-map-${field}`} className="text-xs text-slate-600">{FIELD_LABELS[field]}</Label>
                          {required ? <Badge variant="secondary" className="text-[10px]">Required</Badge> : null}
                        </div>
                        <Select
                          value={settlement.columnMapping?.[field] ?? NOT_IN_FILE}
                          disabled={settlement.busy !== null}
                          onValueChange={(value) => settlement.changeColumn(field, value === NOT_IN_FILE ? null : value)}
                        >
                          <SelectTrigger id={`settlement-map-${field}`} className="h-8 font-mono text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={NOT_IN_FILE}>{required ? "Choose a column" : "Not in this file"}</SelectItem>
                            {(settlement.preview?.headers ?? []).map((header, index) => (header ? (
                              <SelectItem key={`${index}:${header}`} value={header} className="font-mono text-xs">{header}</SelectItem>
                            ) : null))}
                          </SelectContent>
                        </Select>
                      </div>
                    ))}
                  </div>
                  {settlement.preview.headers.length === 0 ? (
                    <p className="mt-2 text-xs text-amber-700">No column headers were found in this file.</p>
                  ) : null}
                  {settlement.mappingEdited ? (
                    <p className="mt-2 text-xs text-amber-700">
                      You changed the mapping. Check columns again to confirm it before importing.
                    </p>
                  ) : null}
                </div>

                {settlement.preview.parseErrors.length > 0 ? (
                  <p className="text-xs text-amber-700">Some rows have file-structure errors: {settlement.preview.parseErrors.join(" · ")}</p>
                ) : null}
                {settlement.previewUnalignedNotice ? (
                  <p className="text-xs text-amber-700">{settlement.previewUnalignedNotice}</p>
                ) : null}
              </div>
            ) : null}

            {settlement.result ? (
              <div className="flex items-start gap-3 rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-950">
                <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-700" />
                <div>
                  <p className="font-semibold">Merchant-provided settlement evidence imported</p>
                  <p className="mt-1">
                    {settlement.result.imported} imported, {settlement.result.duplicates} duplicate(s), {settlement.result.failed} failed; {settlement.result.matchedCount} matched and {settlement.result.exceptionCount} exception(s) identified.
                  </p>
                  {settlement.resultUnalignedNotice ? (
                    <p className="mt-2 text-amber-800">{settlement.resultUnalignedNotice}</p>
                  ) : null}
                </div>
              </div>
            ) : null}

            <p className="text-xs leading-5 text-slate-500">
              This is merchant-provided evidence. Shopify Payments payouts and fees are not connected or requested, and this import does not change Shopify records.
            </p>
          </CardContent>
        </Card>

        <ShopifyCaseReviewPanel state={cases.state} review={cases.review} />
        {exceptionWorkspace ? (
          <aside className="space-y-3 text-sm">
              <Button asChild variant="outline" className="border-[#1B365D] text-[#1B365D] hover:bg-slate-50">
                <a {...exceptionWorkspace}>Optional advanced ReconcileAI workspace</a>
              </Button>
              <p className="text-xs leading-5 text-slate-500">
                Opens in a new tab, outside Shopify Admin. ReconcileAI asks you to sign in there with your ReconcileAI
                account; if it opens on the dashboard, choose Payment Exceptions from the menu. No Shopify session or
                store details are passed to it.
              </p>
          </aside>
        ) : null}

        <footer className="pb-4 text-xs leading-5 text-slate-500">
          This embedded workspace uses a fresh Shopify session token for each {SHOPIFY_APP_DISPLAY_NAME} request. {SHOPIFY_APP_DISPLAY_NAME} processes only the minimum order evidence needed for the stated reconciliation purpose. <a className="font-medium text-[#1B365D] underline underline-offset-2" href="/privacy">Privacy</a> · <a className="font-medium text-[#1B365D] underline underline-offset-2" href="/support">Support</a>
        </footer>
      </div>
    </main>
  );
}
