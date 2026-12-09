import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useRoute } from "wouter";
import { ClipboardList, Loader2, RefreshCw, ShieldCheck } from "lucide-react";
import type {
  ExecutionCommand,
  ExecutionDetail,
  ExecutionState,
} from "@shared/durableExecution";
import { trpc } from "@/lib/trpc";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  completedJobId,
  EXECUTION_COMMAND_LABELS,
  EXECUTION_REFRESH_MS,
  EXECUTION_STATE_LABELS,
  executionErrorCode,
  executionErrorCopy,
  executionEventCoverage,
  executionPageIsStale,
  executionStateLabel,
  executionStateTone,
  executionTimestamp,
  filterExecutionInbox,
  INVESTIGATION_BOUNDARY_COPY,
  orderedExecutionEvents,
  permittedExecutionActions,
  REVIEW_PACK_BOUNDARY_COPY,
} from "@/lib/executionPresentation";

type CommandAttempt = {
  runId: string;
  command: ExecutionCommand;
  requestKey: string;
  expectedRevision: number;
  expectedSnapshotDigest: string;
};

function Notice({
  children,
  error = false,
}: {
  children: ReactNode;
  error?: boolean;
}) {
  return (
    <div
      role={error ? "alert" : "status"}
      className={`rounded-lg border p-4 text-sm ${error ? "border-destructive/30 bg-destructive/5 text-destructive" : "bg-muted/40 text-muted-foreground"}`}
    >
      {children}
    </div>
  );
}

function StateBadge({ state }: { state: ExecutionState }) {
  return (
    <Badge variant="outline" className={executionStateTone(state)}>
      {executionStateLabel(state)}
    </Badge>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 break-all text-sm font-medium">{children}</dd>
    </div>
  );
}

function ExceptionLinks({ ids }: { ids: readonly number[] }) {
  if (!ids.length)
    return (
      <p className="text-sm text-muted-foreground">
        No exception IDs recorded in this evidence.
      </p>
    );
  return (
    <div className="flex flex-wrap gap-2">
      {ids.map(id => (
        <Link
          key={id}
          href="/exceptions"
          className="rounded-md border px-2 py-1 text-sm text-primary underline underline-offset-4"
        >
          Exception #{id}
        </Link>
      ))}
    </div>
  );
}

/** Only DTO fields are rendered. Financial records are never changed from this surface. */
export function InvestigationDetail({
  detail,
  actions,
  busy,
  onCommand,
}: {
  detail: ExecutionDetail;
  actions: ExecutionCommand[];
  busy: boolean;
  onCommand: (command: ExecutionCommand) => void;
}) {
  const { run } = detail;
  const coverage = executionEventCoverage(run.events, detail.highWaterMark);
  return (
    <Card className="min-w-0">
      <CardHeader className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle className="text-lg">Investigation detail</CardTitle>
            <CardDescription className="mt-1 break-all">
              {run.id}
            </CardDescription>
          </div>
          <StateBadge state={run.state} />
        </div>
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
          <Fact label="Session tenant ID">{run.organizationId}</Fact>
          <Fact label="Owner user ID">{run.ownerUserId}</Fact>
          <Fact label="Source job ID">{run.snapshot.jobId}</Fact>
          <Fact label="Revision">{run.revision}</Fact>
          <Fact label="Updated">{executionTimestamp(run.updatedAt)}</Fact>
          <Fact label="Event high-water mark">{detail.highWaterMark}</Fact>
        </dl>
        {run.blockedReason && (
          <Notice error>Investigation blocked: {run.blockedReason}</Notice>
        )}
        {!detail.canOperate && (
          <Notice>
            Run access: read-only. The server has not granted operations
            permission for this investigation.
          </Notice>
        )}
        {!detail.evidenceCurrent && (
          <Notice error>
            Source evidence is no longer current. Acknowledge review pack is
            disabled. Refresh and review the source evidence.
          </Notice>
        )}
        {coverage.hasGap && (
          <Notice error>
            Timeline incomplete: latest displayed event{" "}
            {coverage.latestSequence}, server high-water mark{" "}
            {detail.highWaterMark}. Commands are disabled until a complete
            timeline is loaded.
          </Notice>
        )}
        {run.state === "pausing" && (
          <Notice>
            Pause request recorded by the server. Waiting for the worker
            checkpoint; the investigation is not yet paused.
          </Notice>
        )}
        {run.state === "cancelling" && (
          <Notice>
            Cancellation request recorded by the server. Waiting for worker
            confirmation; the investigation is not yet cancelled.
          </Notice>
        )}
        {run.state === "completed" && (
          <Notice>
            Investigation complete. Exceptions remain in their existing
            workflow; no exception resolution or financial approval was
            performed.
          </Notice>
        )}
        <div
          className="flex flex-wrap gap-2"
          aria-label="Investigation commands"
        >
          {actions.map(command => (
            <Button
              key={command}
              size="sm"
              variant={command === "cancel" ? "destructive" : "outline"}
              disabled={busy}
              onClick={() => onCommand(command)}
            >
              {EXECUTION_COMMAND_LABELS[command]}
            </Button>
          ))}
        </div>
      </CardHeader>
      <CardContent>
        <Tabs defaultValue="summary" className="space-y-4">
          <TabsList aria-label="Investigation detail sections">
            <TabsTrigger value="summary">Summary</TabsTrigger>
            <TabsTrigger value="evidence">Evidence</TabsTrigger>
            <TabsTrigger value="timeline">Timeline</TabsTrigger>
          </TabsList>
          <TabsContent value="summary" className="space-y-5">
            <section className="space-y-3" aria-label="Stored snapshot facts">
              <h3 className="font-semibold">Stored snapshot facts</h3>
              <p className="text-sm text-muted-foreground">
                Counts captured from the completed job, separate from
                review-pack observations.
              </p>
              <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
                <Fact label="Source records">{run.snapshot.sourceCount}</Fact>
                <Fact label="Target records">{run.snapshot.targetCount}</Fact>
                <Fact label="Matched records">{run.snapshot.matchedCount}</Fact>
                <Fact label="Exceptions">{run.snapshot.exceptionCount}</Fact>
                <Fact label="Currency">{run.snapshot.currency}</Fact>
                <Fact label="Source revision">
                  {run.snapshot.sourceRevision}
                </Fact>
                <Fact label="Engine version">{run.snapshot.engineVersion}</Fact>
                <Fact label="Workflow version">{run.workflowVersion}</Fact>
              </dl>
              <ExceptionLinks ids={run.snapshot.exceptionIds} />
            </section>
            <section
              className="space-y-3 rounded-lg border p-4"
              aria-label="Review pack observations"
            >
              <h3 className="font-semibold">Review pack observations</h3>
              <p className="text-sm text-muted-foreground">
                {REVIEW_PACK_BOUNDARY_COPY}
              </p>
              {run.reviewPack ? (
                <>
                  <h4 className="text-sm font-medium">
                    {run.reviewPack.title}
                  </h4>
                  <ul className="list-disc space-y-2 pl-5 text-sm">
                    {run.reviewPack.observations.map((observation, index) => (
                      <li key={index}>{observation}</li>
                    ))}
                  </ul>
                  <p className="text-xs text-muted-foreground">
                    Financial authority: {run.reviewPack.financialAuthority}
                  </p>
                  <ExceptionLinks ids={run.reviewPack.exceptionIds} />
                </>
              ) : (
                <p className="text-sm text-muted-foreground">
                  No review pack has been prepared.
                </p>
              )}
              {run.acknowledgedAt !== null && (
                <p className="text-sm">
                  Review pack acknowledged by user #{run.acknowledgedBy} at{" "}
                  {executionTimestamp(run.acknowledgedAt)}.
                </p>
              )}
            </section>
          </TabsContent>
          <TabsContent value="evidence" className="space-y-5">
            <dl>
              <Fact label="Snapshot digest">{run.snapshotDigest}</Fact>
            </dl>
            <section className="space-y-3">
              <h3 className="font-semibold">Step checkpoints</h3>
              {run.steps.map(step => (
                <div
                  key={step.key}
                  className="space-y-2 rounded-lg border p-3 text-sm"
                >
                  <div className="flex flex-wrap justify-between gap-2">
                    <span className="font-medium">
                      {step.key.replace(/_/g, " ")}
                    </span>
                    <Badge variant="outline">{step.status}</Badge>
                  </div>
                  <dl className="space-y-2">
                    <Fact label="Input digest">{step.inputDigest}</Fact>
                    <Fact label="Output digest">
                      {step.outputDigest ?? "Not recorded"}
                    </Fact>
                    <Fact label="Completed">
                      {executionTimestamp(step.completedAt)}
                    </Fact>
                  </dl>
                </div>
              ))}
            </section>
            <section className="space-y-3">
              <h3 className="font-semibold">Evidence records</h3>
              {!run.evidence.length && (
                <p className="text-sm text-muted-foreground">
                  No evidence records yet.
                </p>
              )}
              {run.evidence.map(evidence => (
                <div
                  key={evidence.id}
                  className="space-y-2 rounded-lg border p-3 text-sm"
                >
                  <div className="flex flex-wrap justify-between gap-2">
                    <span className="font-medium">
                      {evidence.kind.replace(/_/g, " ")}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {executionTimestamp(evidence.createdAt)}
                    </span>
                  </div>
                  <p>{evidence.summary}</p>
                  <dl>
                    <Fact label="Digest">{evidence.digest}</Fact>
                  </dl>
                </div>
              ))}
            </section>
          </TabsContent>
          <TabsContent value="timeline" className="space-y-4">
            <p className="text-xs text-muted-foreground">
              Events are ordered by server sequence. Latest displayed:{" "}
              {coverage.latestSequence}. Server high-water mark:{" "}
              {detail.highWaterMark}.
            </p>
            {!run.events.length && (
              <p className="text-sm text-muted-foreground">
                No events recorded.
              </p>
            )}
            <ol className="space-y-3">
              {orderedExecutionEvents(run.events).map(event => (
                <li key={event.id} className="rounded-lg border p-3 text-sm">
                  <div className="flex flex-wrap justify-between gap-2">
                    <span className="font-medium">
                      #{event.sequence} · {event.type.replace(/_/g, " ")}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {executionTimestamp(event.at)}
                    </span>
                  </div>
                  <p className="mt-2">{event.summary}</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {event.actorId === null
                      ? "System event"
                      : `User #${event.actorId}`}
                  </p>
                </li>
              ))}
            </ol>
          </TabsContent>
        </Tabs>
      </CardContent>
    </Card>
  );
}

export default function Investigations() {
  const [, params] = useRoute<{ runId: string }>("/investigations/:runId");
  const [, navigate] = useLocation();
  const runId = params?.runId;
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
      if (
        ["CONFLICT", "PRECONDITION_FAILED"].includes(
          executionErrorCode(error) ?? ""
        )
      )
        createAttempt.current = null;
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
      if (
        ["CONFLICT", "PRECONDITION_FAILED"].includes(
          executionErrorCode(error) ?? ""
        )
      )
        commandAttempt.current = null;
      setFailure(executionErrorCopy(error, "mutation"));
      await refresh();
    } finally {
      setConfirmation(null);
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  return (
    <div className="mx-auto max-w-7xl space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-start gap-3">
          <ClipboardList className="mt-1 h-6 w-6 text-primary" />
          <div>
            <h1 className="text-2xl font-bold tracking-tight">
              Investigations
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Supervise deterministic review of completed reconciliation jobs.
            </p>
          </div>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void refresh()}
          disabled={fetching || pending}
        >
          <RefreshCw
            className={`mr-2 h-4 w-4 ${fetching ? "animate-spin" : ""}`}
          />
          Refresh server state
        </Button>
      </div>
      <div className="flex items-start gap-2 rounded-lg border bg-primary/5 p-4 text-sm">
        <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
        <p>
          {INVESTIGATION_BOUNDARY_COPY} All requests use your session tenant;
          portal organisation overrides are not used here.
        </p>
      </div>
      {access.isLoading ? (
        <Notice>
          <Loader2 className="mr-2 inline h-4 w-4 animate-spin" />
          Checking investigation access…
        </Notice>
      ) : access.error ? (
        <Notice error>{executionErrorCopy(access.error, "access")}</Notice>
      ) : !access.data ? (
        <Notice error>
          Investigation access has not been confirmed. Refresh to retry.
        </Notice>
      ) : !access.data.enabled ? (
        <Notice>
          <strong className="text-foreground">
            Investigations are disabled.
          </strong>{" "}
          The server feature is off. No investigation can be created or
          processed from this page.
          {access.data.reason && (
            <span className="mt-1 block">{access.data.reason}</span>
          )}
        </Notice>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <Badge variant="outline">Feature enabled</Badge>
            <Badge variant="outline">
              {access.data.canOperate
                ? "Operations permitted by server"
                : "Read-only access"}
            </Badge>
            <span className="text-muted-foreground">
              {access.data.workflowVersion}
            </span>
          </div>
          {access.data.reason && <Notice>{access.data.reason}</Notice>}
          {!access.data.canOperate && (
            <Notice>
              You can inspect investigations. The server has not granted
              permission to create investigations or send commands.
            </Notice>
          )}
          {fetching && (
            <Notice>
              Syncing server state… Mutations are disabled until refresh
              finishes.
            </Notice>
          )}
          {stale && (
            <Notice error>
              Stale page: current server state has not been confirmed. Refresh
              before sending a command or creating an investigation.
            </Notice>
          )}
          {message && <Notice>{message}</Notice>}
          {failure && <Notice error>{failure}</Notice>}
          <Card>
            <CardHeader>
              <CardTitle className="text-base">
                Create from a completed job
              </CardTitle>
              <CardDescription>
                Enter an existing job ID in your session tenant. The server
                verifies that the job is completed and captures a minimized
                snapshot. Do not enter customer data.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form
                onSubmit={event => {
                  event.preventDefault();
                  void createInvestigation();
                }}
                className="flex flex-wrap items-end gap-3"
              >
                <div className="space-y-2">
                  <Label htmlFor="investigation-job-id">
                    Completed reconciliation job ID
                  </Label>
                  <Input
                    id="investigation-job-id"
                    inputMode="numeric"
                    autoComplete="off"
                    placeholder="Job ID"
                    value={jobInput}
                    onChange={event => setJobInput(event.target.value)}
                    disabled={!access.data.canOperate || pending || fetching}
                    aria-invalid={jobInput.length > 0 && jobId === null}
                    className="w-64"
                  />
                </div>
                <Button type="submit" disabled={!canCreate}>
                  {create.isPending
                    ? "Waiting for server…"
                    : "Create investigation"}
                </Button>
                {jobInput && jobId === null && (
                  <p className="text-sm text-destructive">
                    Enter a positive whole-number job ID.
                  </p>
                )}
              </form>
            </CardContent>
          </Card>
          <div className="grid items-start gap-6 lg:grid-cols-[minmax(260px,340px)_minmax(0,1fr)]">
            <Card>
              <CardHeader className="space-y-3">
                <CardTitle className="text-base">Investigation inbox</CardTitle>
                <CardDescription>
                  Latest 50 investigations. State filters apply to this loaded
                  window.
                </CardDescription>
                <div className="space-y-2">
                  <Label htmlFor="investigation-state">Filter by state</Label>
                  <select
                    id="investigation-state"
                    value={filter}
                    onChange={event =>
                      setFilter(event.target.value as ExecutionState | "all")
                    }
                    className="h-9 w-full rounded-md border bg-background px-3 text-sm"
                  >
                    <option value="all">All states</option>
                    {Object.entries(EXECUTION_STATE_LABELS).map(
                      ([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      )
                    )}
                  </select>
                </div>
              </CardHeader>
              <CardContent className="space-y-3">
                {inbox.isLoading ? (
                  <Notice>Loading investigation inbox…</Notice>
                ) : inbox.error ? (
                  <Notice error>
                    {executionErrorCopy(inbox.error, "inbox")}
                  </Notice>
                ) : inbox.data === undefined ? (
                  <Notice error>Inbox response has not been confirmed.</Notice>
                ) : !inbox.data.length ? (
                  <Notice>
                    No investigations yet. Create one from an existing completed
                    job when operations access is available.
                  </Notice>
                ) : !visibleItems.length ? (
                  <Notice>
                    No investigations in this state among the latest 50.
                  </Notice>
                ) : (
                  visibleItems.map(item => (
                    <Link
                      key={item.id}
                      href={`/investigations/${encodeURIComponent(item.id)}`}
                      aria-current={item.id === runId ? "page" : undefined}
                      className={`block space-y-2 rounded-lg border p-3 transition-colors hover:bg-muted/40 ${item.id === runId ? "border-primary bg-primary/5" : ""}`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-sm font-semibold">
                          Job #{item.jobId}
                        </span>
                        <StateBadge state={item.state} />
                      </div>
                      <p className="break-all font-mono text-xs">{item.id}</p>
                      <p className="text-xs text-muted-foreground">
                        Owner #{item.ownerUserId} · Revision {item.revision} ·{" "}
                        {item.exceptionCount} exceptions
                      </p>
                      <p className="text-xs text-muted-foreground">
                        Updated {executionTimestamp(item.updatedAt)}
                      </p>
                    </Link>
                  ))
                )}
              </CardContent>
            </Card>
            <div className="min-w-0">
              {!runId ? (
                <Notice>
                  Select an investigation to inspect its summary, evidence and
                  timeline.
                </Notice>
              ) : detail.isLoading ? (
                <Notice>Loading investigation detail…</Notice>
              ) : detail.error ? (
                <Notice error>
                  {executionErrorCopy(detail.error, "detail")}
                </Notice>
              ) : detail.data ? (
                <InvestigationDetail
                  key={detail.data.run.id}
                  detail={detail.data}
                  actions={actions}
                  busy={pending || fetching || stale}
                  onCommand={askCommand}
                />
              ) : (
                <Notice error>
                  Investigation detail has not been confirmed by the server.
                </Notice>
              )}
            </div>
          </div>
        </>
      )}
      <AlertDialog
        open={confirmation !== null}
        onOpenChange={open => {
          if (!open && !pending) setConfirmation(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirmation
                ? EXECUTION_COMMAND_LABELS[confirmation.command]
                : "Confirm investigation command"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirmation?.command === "acknowledge"
                ? REVIEW_PACK_BOUNDARY_COPY
                : "This sends a supervision command to the server. Pause and cancellation can remain pending until the worker reaches a checkpoint. Financial records and exception statuses are unchanged."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {confirmation && (
            <p className="break-all text-xs text-muted-foreground">
              Run {confirmation.runId} · Expected revision{" "}
              {confirmation.expectedRevision}
              <br />
              Snapshot {confirmation.expectedSnapshotDigest}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>Back</AlertDialogCancel>
            <Button
              onClick={() => void confirmCommand()}
              disabled={
                pending ||
                fetching ||
                stale ||
                !confirmation ||
                !actions.includes(confirmation.command)
              }
            >
              {pending ? "Waiting for server…" : "Confirm request"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
