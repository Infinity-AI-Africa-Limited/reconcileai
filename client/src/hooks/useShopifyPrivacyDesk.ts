import { useMemo, useState } from "react";
import { toast } from "sonner";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../../server/routers";
import { useAuth } from "@/_core/hooks/useAuth";
import { trpc } from "@/lib/trpc";
import {
  asCloseOutcome,
  canActOnPrivacyDesk,
  closeReferenceCheck,
  closeToSend,
  closedMessage,
  describePrivacyDeskRequest,
  privacyDeskQueryOptions,
  privacyDeskSummaryText,
  retryOutcomeMessage,
  withRequestInFlight,
  withoutRequest,
  type PrivacyDeskCloseDraft,
} from "@/lib/shopifyPrivacyDesk";

type DeskList = inferRouterOutputs<AppRouter>["shopifyPrivacyOperations"]["list"];
type DeskCursor = NonNullable<DeskList["next"]>;
type DeskInput = { after?: DeskCursor };

/**
 * Everything the Shopify privacy desk shows and does: one page of the requests
 * that need a person, moving between pages, the retry, and the close dialog.
 * The rules live in client/src/lib/shopifyPrivacyDesk.ts and
 * shared/shopifyPrivacyResolution.ts; the page renders what this returns.
 *
 * Both actions change the list, so each updates the cached page at once,
 * restores it if the server refuses, and re-reads the list either way. A close
 * takes the request off the page and out of the totals; a retry only holds its
 * buttons, because the server may answer that an old export has to be deleted
 * first.
 */
export function useShopifyPrivacyDesk() {
  const { user } = useAuth();
  const isStaff = user?.role === "super_admin";
  const canAct = canActOnPrivacyDesk(user);
  const utils = trpc.useUtils();
  // Where the page shown starts; null for the oldest requests.
  const [after, setAfter] = useState<DeskCursor | null>(null);
  const input = useMemo<DeskInput>(() => (after ? { after } : {}), [after]);
  const list = trpc.shopifyPrivacyOperations.list.useQuery(input, privacyDeskQueryOptions(isStaff));

  // The page an action changed travels with it, so putting it back restores
  // that page even if staff have moved to another meanwhile.
  type Undo = { page: DeskInput; snapshot: DeskList | undefined };
  const beginOptimistic = async (patch: (current: DeskList) => DeskList): Promise<Undo> => {
    const page = input;
    await utils.shopifyPrivacyOperations.list.cancel();
    const snapshot = utils.shopifyPrivacyOperations.list.getData(page);
    utils.shopifyPrivacyOperations.list.setData(page, (current) => (current ? patch(current) : current));
    return { page, snapshot };
  };
  const rollback = (undo: Undo | undefined) => {
    if (undo?.snapshot) utils.shopifyPrivacyOperations.list.setData(undo.page, undo.snapshot);
  };
  const settle = () => utils.shopifyPrivacyOperations.list.invalidate();

  const retryMutation = trpc.shopifyPrivacyOperations.retry.useMutation({
    onMutate: (vars) => beginOptimistic((current) => withRequestInFlight(current, vars.requestId)),
    onSuccess: (result) => toast.success(retryOutcomeMessage(result.outcome)),
    onError: (error, _vars, undo) => {
      rollback(undo);
      toast.error(error.message);
    },
    onSettled: () => settle(),
  });
  const closeMutation = trpc.shopifyPrivacyOperations.close.useMutation({
    onMutate: (vars) => beginOptimistic((current) => withoutRequest(current, vars.requestId)),
    onSuccess: (_result, vars) => toast.success(closedMessage(vars.reference)),
    onError: (error, _vars, undo) => {
      rollback(undo);
      toast.error(error.message);
    },
    onSettled: () => settle(),
  });

  const requests = (list.data?.rows ?? []).map(describePrivacyDeskRequest);
  const totals = list.data?.totals ?? { total: 0, overdue: 0, dueSoon: 0 };
  const nextPage = list.data?.next ?? null;
  const [draft, setDraft] = useState<PrivacyDeskCloseDraft | null>(null);
  // The dialog follows the list: if the request leaves it (closed elsewhere,
  // or completed), the dialog closes with it.
  const closing = draft ? (requests.find((request) => request.requestId === draft.requestId) ?? null) : null;
  const toSend = closeToSend(draft);

  return {
    isStaff,
    canAct,
    loading: list.isLoading,
    error: list.error ? list.error.message : null,
    requests,
    /** How many need attention on every page; zero means nothing does. */
    total: totals.total,
    summary: privacyDeskSummaryText(totals, { skipped: list.data?.skipped ?? 0, shown: requests.length }),
    checkedAt: list.data ? new Date(list.data.checkedAt) : null,
    paging: {
      /** Whether a page of newer requests follows this one. */
      hasNext: nextPage !== null,
      /** Whether this page starts after the oldest requests. */
      hasEarlier: after !== null,
      next: () => {
        if (nextPage !== null) setAfter(nextPage);
      },
      oldest: () => setAfter(null),
    },
    retry: (requestId: number) => retryMutation.mutate({ requestId }),
    retryingId: retryMutation.isPending ? (retryMutation.variables?.requestId ?? null) : null,
    close: {
      request: closing,
      outcome: draft?.outcome ?? null,
      reference: draft?.reference ?? "",
      problem: closeReferenceCheck(draft?.reference ?? "").problem,
      canConfirm: canAct && toSend !== null && !closeMutation.isPending,
      open: (requestId: number) => setDraft({ requestId, outcome: null, reference: "" }),
      setOutcome: (value: string) =>
        setDraft((current) => (current ? { ...current, outcome: asCloseOutcome(value) } : current)),
      setReference: (reference: string) => setDraft((current) => (current ? { ...current, reference } : current)),
      cancel: () => setDraft(null),
      confirm: () => {
        if (!canAct || toSend === null) return;
        closeMutation.mutate(toSend);
        setDraft(null);
      },
    },
  };
}

export type ShopifyPrivacyDesk = ReturnType<typeof useShopifyPrivacyDesk>;
