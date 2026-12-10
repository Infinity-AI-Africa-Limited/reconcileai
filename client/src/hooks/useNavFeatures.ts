import { useMemo } from "react";
import { useAuth } from "@/_core/hooks/useAuth";
import { usePortalContext } from "@/contexts/PortalContext";
import {
  investigationsLinked,
  shouldAskInvestigationAccess,
} from "@/lib/executionPresentation";
import type { NavFeature } from "@/lib/navItems";
import { trpc } from "@/lib/trpc";

const NONE: readonly NavFeature[] = [];
const INVESTIGATIONS: readonly NavFeature[] = ["investigations"];

/**
 * The server-switched features the sidebar may link for this session
 * (`requiresFeature` in lib/navItems).
 *
 * Only the server's confirmed "on" counts. Where the server would refuse (inside
 * a tenant's portal, or for an account with no organisation) it is not asked.
 */
export function useNavFeatures(): readonly NavFeature[] {
  const { user } = useAuth();
  const { viewAsOrg } = usePortalContext();
  const ask = shouldAskInvestigationAccess(
    user?.organizationId,
    viewAsOrg !== null
  );
  const access = trpc.execution.access.useQuery(undefined, {
    enabled: ask,
    retry: false,
    staleTime: 60_000,
  });
  const linked = ask && investigationsLinked(access.data, access.isError);
  return useMemo(() => (linked ? INVESTIGATIONS : NONE), [linked]);
}
