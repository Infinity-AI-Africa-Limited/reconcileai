import { useEffect, useRef, useState } from "react";
import { useLocation } from "wouter";
import type {
  ExecutionCommand,
  ExecutionState,
} from "@shared/durableExecution";
import {
  completedJobId,
  EXECUTION_REFRESH_MS,
  executionErrorCode,
  executionErrorCopy,
  executionPageIsStale,
  executionStateLabel,
  filterExecutionInbox,
  permittedExecutionActions,
} from "@/lib/executionPresentation";
import { trpc } from "@/lib/trpc";

export type CommandAttempt = {
  runId: string;
  command: ExecutionCommand;
  requestKey: string;
  expectedRevision: number;
  expectedSnapshotDigest: string;
};

/** A refusal that means the request can never succeed as sent, so its key is spent. */
function refusedOutright(error: unknown): boolean {
  return ["CONFLICT", "PRECONDITION_FAILED"].includes(
    executionErrorCode(error) ?? ""
  );
}

/**
 * Everything the Investigations page decides: what the server has confirmed,
 * whether the view is fresh enough to act on, and the create and command flows
 * with their request keys. The page renders what this returns.
 *
 * A request whose answer never arrived keeps its key, so retrying it cannot
 * start a second run or send a second command; a refusal spends the key.
 */
export function useInvestigations(runId: string | undefined) {
  const [, navigate] = useLocation();
  const utils = trpc.useUtils();
  const [filter, setFilter] = useState<ExecutionState | "all">("all");
  const [jobInput, setJobInput] = useState("");
  const [now, setNow] = useState(Date.now);
  const [syncing, setSyncing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<CommandAttempt | null>(null);
  const createAttempt = useRef<{ jobId: number; requestKey: string } | null>(
    null
  );
  const commandAttempt = useRef<CommandAttempt | null>(null);
  const inFlight = useRef(false);
  const access = trpc.execution.access.useQuery(undefined, {
    retry: false,
    refetchInterval: EXECUTION_REFRESH_MS,
  });
  const enabled = access.data?.enabled === true && !access.error;
  const inbox = trpc.execution.list.useQuery(
    { limit: 50 },
    {
      enabled,
      retry: false,
      refetchInterval: enabled ? EXECUTION_REFRESH_MS : false,
    }
  );
  const detail = trpc.execution.get.useQuery(
    { runId: runId ?? "" },
    {
      enabled: enabled && !!runId,
      retry: false,
      refetchInterval: enabled && runId ? EXECUTION_REFRESH_MS : false,
    }
  );
  const create = trpc.execution.create.useMutation({ retry: false });
  const command = trpc.execution.command.useMutation({ retry: false });

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    setConfirmation(null);
    setMessage(null);
    setFailure(null);
  }, [runId]);

  const fetching =
    syncing ||
    access.isFetching ||
    (enabled && (inbox.isFetching || (!!runId && detail.isFetching)));
  const pending = submitting || create.isPending || command.isPending;
  const stale =
    executionPageIsStale(access.dataUpdatedAt, now, !!access.error) ||
    (enabled &&
      executionPageIsStale(inbox.dataUpdatedAt, now, !!inbox.error)) ||
    (enabled &&
      !!runId &&
      executionPageIsStale(detail.dataUpdatedAt, now, !!detail.error));
  const actions = permittedExecutionActions(access.data, detail.data, {
    syncing: fetching || pending,
    stale,
  });
  const jobId = completedJobId(jobInput);
  const canCreate =
    enabled &&
    access.data?.canOperate === true &&
    !fetching &&
    !pending &&
    !stale &&
    jobId !== null;
  const visibleItems = filterExecutionInbox(inbox.data ?? [], filter);

  async function refresh() {
    setSyncing(true);
    try {
      // Invalidation only re-reads state. No query starts or advances a run.
      await Promise.all([
        utils.execution.access.invalidate(),
        utils.execution.list.invalidate(),
        utils.execution.get.invalidate(),
      ]);
    } finally {
      setSyncing(false);
    }
  }

  async function createInvestigation() {
    if (!canCreate || jobId === null || inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setMessage(null);
    setFailure(null);
    try {
      // Reuse the same key after an unconfirmed response for this exact job.
      if (createAttempt.current?.jobId !== jobId)
        createAttempt.current = { jobId, requestKey: crypto.randomUUID() };
      const result = await create.mutateAsync(createAttempt.current);
      createAttempt.current = null;
      setJobInput("");
      await refresh();
      navigate(`/investigations/${encodeURIComponent(result.id)}`);
      setMessage(
        `Server confirmed investigation ${result.id}: ${executionStateLabel(result.state)}.`
      );
    } catch (error) {
      if (refusedOutright(error)) createAttempt.current = null;
      setFailure(executionErrorCopy(error, "mutation"));
      await refresh();
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  function askCommand(next: ExecutionCommand) {
    if (!detail.data || !actions.includes(next) || inFlight.current) return;
    const run = detail.data.run;
    const previous = commandAttempt.current;
    const attempt =
      previous &&
      previous.runId === run.id &&
      previous.command === next &&
      previous.expectedRevision === run.revision &&
      previous.expectedSnapshotDigest === run.snapshotDigest
        ? previous
        : {
            runId: run.id,
            command: next,
            requestKey: crypto.randomUUID(),
            expectedRevision: run.revision,
            expectedSnapshotDigest: run.snapshotDigest,
          };
    commandAttempt.current = attempt;
    setConfirmation(attempt);
  }

  /** Closing the dialog is ignored while its request is waiting for the server. */
  function dismissConfirmation() {
    if (!pending) setConfirmation(null);
  }

  async function confirmCommand() {
    const attempt = confirmation;
    if (
      !attempt ||
      inFlight.current ||
      !detail.data ||
      !actions.includes(attempt.command)
    )
      return;
    const current = detail.data.run;
    if (
      current.id !== attempt.runId ||
      current.revision !== attempt.expectedRevision ||
      current.snapshotDigest !== attempt.expectedSnapshotDigest
    ) {
      setConfirmation(null);
      commandAttempt.current = null;
      setFailure(
        "The investigation changed while confirmation was open. Review the refreshed revision and try again."
      );
      await refresh();
      return;
    }
    inFlight.current = true;
    setSubmitting(true);
    setMessage(null);
    setFailure(null);
    try {
      const result = await command.mutateAsync(attempt);
      commandAttempt.current = null;
      setMessage(
        `Server confirmed: ${executionStateLabel(result.state)}. Revision ${result.revision}.`
      );
      await refresh();
    } catch (error) {
      if (refusedOutright(error)) commandAttempt.current = null;
      setFailure(executionErrorCopy(error, "mutation"));
      await refresh();
    } finally {
      setConfirmation(null);
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  return {
    access,
    inbox,
    detail,
    filter,
    setFilter,
    visibleItems,
    jobInput,
    setJobInput,
    jobId,
    canCreate,
    creating: create.isPending,
    fetching,
    pending,
    stale,
    actions,
    message,
    failure,
    confirmation,
    refresh,
    createInvestigation,
    askCommand,
    confirmCommand,
    dismissConfirmation,
  };
}
