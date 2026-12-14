import { FileLock, Loader2, RotateCcw } from "lucide-react";
import { SHOPIFY_PRIVACY_CLOSE_OUTCOMES, SHOPIFY_PRIVACY_DEADLINE_DAYS } from "@shared/shopifyPrivacyResolution";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { useShopifyPrivacyDesk, type ShopifyPrivacyDesk } from "@/hooks/useShopifyPrivacyDesk";
import {
  PRIVACY_DESK_CLOSE_OUTCOMES,
  type PrivacyDeskState,
  type PrivacyDeskUrgency,
  type PrivacyDeskView,
} from "@/lib/shopifyPrivacyDesk";

const URGENCY_CLASS: Record<PrivacyDeskUrgency, string> = {
  overdue: "border-red-200 bg-red-50 text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-100",
  due_soon: "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100",
  on_time: "border-slate-200 bg-slate-50 text-slate-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200",
};

const STATE_CLASS: Record<PrivacyDeskState, string> = {
  needs_a_person: "border-red-200 text-red-800 dark:border-red-900 dark:text-red-200",
  not_moving: "border-amber-200 text-amber-900 dark:border-amber-900 dark:text-amber-100",
  sent_back: "border-sky-200 text-sky-800 dark:border-sky-900 dark:text-sky-200",
  waiting_for_merchant: "border-sky-200 text-sky-800 dark:border-sky-900 dark:text-sky-200",
  legal_hold: "border-violet-200 text-violet-800 dark:border-violet-900 dark:text-violet-200",
};

const day = (date: Date) => date.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

function RequestCard({ request, desk }: { request: PrivacyDeskView; desk: ShopifyPrivacyDesk }) {
  const retrying = desk.retryingId === request.requestId;
  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <CardTitle className="text-base">
              {request.topicLabel} #{request.requestId}
            </CardTitle>
            <CardDescription>
              {request.merchant}
              {request.shopDomain !== null ? ` · ${request.shopDomain}` : null} · received {day(request.receivedAt)}
            </CardDescription>
          </div>
          <div className="flex flex-wrap gap-2">
            <Badge variant="outline" className={STATE_CLASS[request.state]}>
              {request.stateLabel}
            </Badge>
            <Badge variant="outline" className={URGENCY_CLASS[request.deadline.urgency]}>
              {request.deadline.label}
            </Badge>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p>{request.guidance.meaning}</p>
        <p className="font-medium">{request.guidance.whatToDo}</p>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {request.exportLabel !== null ? <span>{request.exportLabel}</span> : null}
          {request.attemptsLabel !== null ? <span>{request.attemptsLabel}</span> : null}
          {request.reason !== null ? <span className="font-mono">{request.reason}</span> : null}
        </div>
        {desk.canAct ? (
          <div className="space-y-1">
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={() => desk.retry(request.requestId)} disabled={!request.retry.allowed || retrying}>
                {retrying ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <RotateCcw className="mr-2 h-4 w-4" />}
                Retry
              </Button>
              <Button size="sm" variant="outline" onClick={() => desk.close.open(request.requestId)} disabled={!request.close.allowed}>
                Close by hand
              </Button>
            </div>
            {request.retryRefusal !== null ? <p className="text-xs text-muted-foreground">Retry: {request.retryRefusal}</p> : null}
            {request.closeRefusal !== null ? <p className="text-xs text-muted-foreground">Close: {request.closeRefusal}</p> : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

function CloseDialog({ desk }: { desk: ShopifyPrivacyDesk }) {
  const request = desk.close.request;
  return (
    <Dialog open={request !== null} onOpenChange={(open) => (open ? undefined : desk.close.cancel())}>
      <DialogContent>
        {request !== null ? (
          <>
            <DialogHeader>
              <DialogTitle>
                Close {request.topicLabel.toLowerCase()} #{request.requestId} by hand
              </DialogTitle>
              <DialogDescription>{request.closeConsequence}</DialogDescription>
            </DialogHeader>
            <RadioGroup value={desk.close.outcome ?? ""} onValueChange={desk.close.setOutcome} className="gap-3">
              {SHOPIFY_PRIVACY_CLOSE_OUTCOMES.map((outcome) => (
                <div key={outcome} className="flex items-start gap-3">
                  <RadioGroupItem value={outcome} id={`close-${outcome}`} className="mt-0.5" />
                  <Label htmlFor={`close-${outcome}`} className="grid gap-1 font-normal">
                    <span className="font-medium">{PRIVACY_DESK_CLOSE_OUTCOMES[outcome].label}</span>
                    <span className="text-xs text-muted-foreground">{PRIVACY_DESK_CLOSE_OUTCOMES[outcome].hint}</span>
                  </Label>
                </div>
              ))}
            </RadioGroup>
            <div className="space-y-1">
              <Label htmlFor="close-reference">Where the evidence is kept</Label>
              <Input
                id="close-reference"
                value={desk.close.reference}
                onChange={(event) => desk.close.setReference(event.target.value)}
                placeholder="Ticket number or link, for example ZD-4821"
                autoComplete="off"
              />
              {desk.close.problem !== null ? (
                <p className="text-xs text-red-600 dark:text-red-400">{desk.close.problem}</p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  Recorded in the merchant&apos;s audit trail. Never a customer&apos;s name or email address.
                </p>
              )}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={desk.close.cancel}>
                Cancel
              </Button>
              <Button onClick={desk.close.confirm} disabled={!desk.close.canConfirm}>
                Close request
              </Button>
            </DialogFooter>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function DeskBody({ desk }: { desk: ShopifyPrivacyDesk }) {
  if (!desk.isStaff) {
    return <p className="text-sm text-muted-foreground">This page is for Infinity AI staff.</p>;
  }
  if (desk.loading) {
    return (
      <div className="flex h-32 items-center justify-center text-muted-foreground">
        <Loader2 className="h-5 w-5 animate-spin" />
      </div>
    );
  }
  if (desk.error !== null) {
    return (
      <Alert variant="destructive">
        <AlertTitle>The requests could not be loaded</AlertTitle>
        <AlertDescription>{desk.error}</AlertDescription>
      </Alert>
    );
  }
  if (desk.total === 0) {
    return (
      <p className="rounded-lg border border-dashed p-5 text-sm text-muted-foreground">
        Nothing needs attention: every request is complete or moving.
      </p>
    );
  }
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        {desk.summary}
        {desk.checkedAt !== null ? ` Checked at ${desk.checkedAt.toLocaleTimeString()}.` : null}
      </p>
      {desk.requests.length === 0 ? (
        <p className="rounded-lg border border-dashed p-5 text-sm text-muted-foreground">
          Nothing is left on this page. The remaining requests are on the other pages.
        </p>
      ) : null}
      {desk.requests.map((request) => (
        <RequestCard key={request.requestId} request={request} desk={desk} />
      ))}
      <PageButtons desk={desk} />
    </div>
  );
}

/** Moving between pages of the list; shown only when there is more than one. */
function PageButtons({ desk }: { desk: ShopifyPrivacyDesk }) {
  if (!desk.paging.hasEarlier && !desk.paging.hasNext) return null;
  // A new page starts at the top of the list, not where the buttons were.
  const go = (move: () => void) => () => {
    move();
    window.scrollTo({ top: 0 });
  };
  return (
    <div className="flex flex-wrap gap-2">
      {desk.paging.hasEarlier ? (
        <Button size="sm" variant="outline" onClick={go(desk.paging.oldest)}>
          Back to the oldest
        </Button>
      ) : null}
      {desk.paging.hasNext ? (
        <Button size="sm" variant="outline" onClick={go(desk.paging.next)}>
          Next page
        </Button>
      ) : null}
    </div>
  );
}

/**
 * Shopify customer data requests and erasures that need a person. The owner's
 * daily reminder links here. Everything shown and allowed is decided by
 * useShopifyPrivacyDesk; this only renders it.
 */
export default function ShopifyPrivacyRequests() {
  const desk = useShopifyPrivacyDesk();
  return (
    <div className="space-y-6">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-bold tracking-tight">
          <FileLock className="h-6 w-6" />
          Shopify privacy requests
        </h1>
        <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
          Customer data requests and erasures from Shopify that have stopped and need a person, or have not moved for
          three days. Shopify requires each to be met within {SHOPIFY_PRIVACY_DEADLINE_DAYS} days of receipt. Every
          action here is recorded in the merchant&apos;s audit trail.
        </p>
      </div>
      {desk.isStaff && !desk.canAct ? (
        <Alert>
          <AlertTitle>View only</AlertTitle>
          <AlertDescription>This session can see these requests but cannot act on them.</AlertDescription>
        </Alert>
      ) : null}
      <DeskBody desk={desk} />
      <CloseDialog desk={desk} />
    </div>
  );
}
