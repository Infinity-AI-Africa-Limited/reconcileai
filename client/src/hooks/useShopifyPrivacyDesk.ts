import { useState } from "react";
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
  privacyDeskSummary,
  privacyDeskSummaryText,
  retryOutcomeMessage,
  withRequestInFlight,
  withoutRequest,
  type PrivacyDeskCloseDraft,
} from "@/lib/shopifyPrivacyDesk";

type DeskList = inferRouterOutputs<AppRouter>["shopifyPrivacyOperations"]["list"];

/**
 * Everything the Shopify privacy desk shows and does: the requests that need a
 * person, the retry, and the close dialog. The rules live in
 * client/src/lib/shopifyPrivacyDesk.ts and shared/shopifyPrivacyResolution.ts;
 * the page renders what this returns.
 *
 * Both actions change the list, so each updates the cached list at once,
 * restores it if the server refuses, and re-reads it either way. A close takes
 * the request off the list; a retry only holds its buttons, because the server
 * may answer that an old export has to be deleted first.
 */
export function useShopifyPrivacyDesk() {
  const { user } = useAuth();
  const isStaff = user?.role === "super_admin";
  const canAct = canActOnPrivacyDesk(user);
  const utils = trpc.useUtils();
  const list = trpc.shopifyPrivacyOperations.list.useQuery(undefined, privacyDeskQueryOptions(isStaff));

  const beginOptimistic = async (patch: (current: DeskList) => DeskList): Promise<DeskList | undefined> => {
    await utils.shopifyPrivacyOperations.list.cancel();
    const snapshot = utils.shopifyPrivacyOperations.list.getData();
    utils.shopifyPrivacyOperations.list.setData(undefined, (current) => (current ? patch(current) : current));
    return snapshot;
  };
  const rollback = (snapshot: DeskList | undefined) => {
    if (snapshot) utils.shopifyPrivacyOperations.list.setData(undefined, snapshot);
  };
  const settle = () => utils.shopifyPrivacyOperations.list.invalidate();

  const retryMutation = trpc.shopifyPrivacyOperations.retry.useMutation({
    onMutate: (vars) => beginOptimistic((current) => withRequestInFlight(current, vars.requestId)),
    onSuccess: (result) => toast.success(retryOutcomeMessage(result.outcome)),
    onError: (error, _vars, snapshot) => {
      rollback(snapshot);
      toast.error(error.message);
    },
    onSettled: () => settle(),
  });
  const closeMutation = trpc.shopifyPrivacyOperations.close.useMutation({
    onMutate: (vars) => beginOptimistic((current) => withoutRequest(current, vars.requestId)),
    onSuccess: (_result, vars) => toast.success(closedMessage(vars.reference)),
    onError: (error, _vars, snapshot) => {
      rollback(snapshot);
      toast.error(error.message);
    },
    onSettled: () => settle(),
  });

  const requests = (list.data?.rows ?? []).map(describePrivacyDeskRequest);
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
    summary: privacyDeskSummaryText(privacyDeskSummary(requests)),
    truncated: list.data?.truncated ?? false,
    checkedAt: list.data ? new Date(list.data.checkedAt) : null,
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
