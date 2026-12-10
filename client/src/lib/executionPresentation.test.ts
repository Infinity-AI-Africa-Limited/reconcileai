import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  EXECUTION_STEP_KEYS,
  EXECUTION_VERSION,
  type ExecutionAccess,
  type ExecutionDetail,
  type ExecutionListItem,
  type ExecutionState,
} from "@shared/durableExecution";
import type {
  ActivityFailureCode,
  BlockReasonCode,
} from "../../../server/execution/core";
import {
  completedJobId,
  EXECUTION_COMMAND_LABELS,
  EXECUTION_STALE_MS,
  EXECUTION_STATE_LABELS,
  EXECUTION_STOP_REASONS,
  executionErrorCopy,
  executionEventCoverage,
  executionPageIsStale,
  executionStateLabel,
  executionStopNotice,
  executionStopReasonCopy,
  filterExecutionInbox,
  INVESTIGATION_BOUNDARY_COPY,
  investigationsLinked,
  orderedExecutionEvents,
  permittedExecutionActions,
  REVIEW_PACK_BOUNDARY_COPY,
  shouldAskInvestigationAccess,
} from "./executionPresentation";

// Synthetic, minimized fixtures only. No API, database, credentials or customer records.
const NOW = Date.parse("2026-12-09T12:00:00Z");
const ACCESS: ExecutionAccess = {
  enabled: true,
  canOperate: true,
  reason: null,
  workflowVersion: EXECUTION_VERSION,
};
function detailFixture(
  state: ExecutionState = "needs_review"
): ExecutionDetail {
  return {
    canOperate: true,
    evidenceCurrent: true,
    highWaterMark: 2,
    run: {
      id: "synthetic-investigation",
      organizationId: 101,
      ownerUserId: 202,
      requestKey: "synthetic-request",
      requestDigest: "a".repeat(64),
      workflowVersion: EXECUTION_VERSION,
      snapshotDigest: "b".repeat(64),
      state,
      revision: 3,
      createdAt: NOW,
      updatedAt: NOW,
      deadlineAt: NOW + 60_000,
      leaseOwner: null,
      leaseUntil: null,
      fence: 1,
      snapshot: {
        schemaVersion: 1,
        kind: "completed_job",
        organizationId: 101,
        jobId: 303,
        sourceRevision: "synthetic-revision",
        engineVersion: "synthetic-engine",
        currency: "NGN",
        sourceCount: 10,
        targetCount: 10,
        matchedCount: 9,
        exceptionCount: 1,
        exceptionIds: [404],
      },
      steps: EXECUTION_STEP_KEYS.map(
        key => ({
          key,
          status: "completed",
          inputDigest: "b".repeat(64),
          outputDigest: "c".repeat(64),
          completedAt: NOW,
        })
      ),
      attempts: [],
      evidence: [],
      commandReceipts: [],
      blockedReason: null,
      acknowledgedAt: null,
      acknowledgedBy: null,
      reviewPack: {
        title: "Synthetic review pack",
        observations: ["Stored results contain one exception."],
        exceptionIds: [404],
        financialAuthority: "none",
      },
      events: [
        {
          id: "synthetic-event-1",
          sequence: 1,
          type: "created",
          at: NOW,
          actorId: 202,
          summary: "Synthetic investigation created.",
        },
        {
          id: "synthetic-event-2",
          sequence: 2,
          type: "review_pack_ready",
          at: NOW,
          actorId: null,
          summary: "Synthetic review pack prepared.",
        },
      ],
    },
  };
}
function listFixture(state: ExecutionState, id = state): ExecutionListItem {
  return {
    id,
    state,
    jobId: 303,
    revision: 3,
    ownerUserId: 202,
    updatedAt: NOW,
    exceptionCount: 1,
    snapshotDigest: "b".repeat(64),
  };
}
const fresh = { syncing: false, stale: false };

const hooks = vi.hoisted(() => ({
  runId: undefined as string | undefined,
  access: {} as Record<string, unknown>,
  inbox: {} as Record<string, unknown>,
  detail: {} as Record<string, unknown>,
  accessQuery: vi.fn(),
  inboxQuery: vi.fn(),
  detailQuery: vi.fn(),
  create: vi.fn(),
  command: vi.fn(),
  invalidate: vi.fn(),
}));
vi.mock("wouter", () => ({
  useRoute: () => [!!hooks.runId, hooks.runId ? { runId: hooks.runId } : null],
  useLocation: () => ["/investigations", vi.fn()],
  Link: ({ href, children, ...props }: { href: string; children: unknown }) =>
    createElement("a", { href, ...props }, children as string),
}));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      execution: {
        access: { invalidate: hooks.invalidate },
        list: { invalidate: hooks.invalidate },
        get: { invalidate: hooks.invalidate },
      },
    }),
    execution: {
      access: {
        useQuery: (...args: unknown[]) => {
          hooks.accessQuery(...args);
          return hooks.access;
        },
      },
      list: {
        useQuery: (...args: unknown[]) => {
          hooks.inboxQuery(...args);
          return hooks.inbox;
        },
      },
      get: {
        useQuery: (...args: unknown[]) => {
          hooks.detailQuery(...args);
          return hooks.detail;
        },
      },
      create: {
        useMutation: () => ({ isPending: false, mutateAsync: hooks.create }),
      },
      command: {
        useMutation: () => ({ isPending: false, mutateAsync: hooks.command }),
      },
    },
  },
}));
import Investigations, { InvestigationDetail } from "@/pages/Investigations";

beforeEach(() => {
  vi.clearAllMocks();
  hooks.runId = undefined;
  const query = {
    isLoading: false,
    isFetching: false,
    error: null,
    dataUpdatedAt: Date.now(),
  };
  hooks.access = { ...query, data: { ...ACCESS } };
  hooks.inbox = { ...query, data: [] };
  hooks.detail = { ...query, data: undefined };
});

function page(): string {
  return renderToStaticMarkup(createElement(Investigations));
}
function detailHtml(detail: ExecutionDetail): string {
  return renderToStaticMarkup(
    createElement(InvestigationDetail, {
      detail,
      actions: permittedExecutionActions(ACCESS, detail, fresh),
      busy: false,
      onCommand: vi.fn(),
    })
  );
}

describe("when labelling states and commands", () => {
  it("should label every state, including the server-pending transitions", () => {
    expect(Object.keys(EXECUTION_STATE_LABELS)).toHaveLength(10);
    expect(executionStateLabel("pausing")).toBe("Pause requested");
    expect(executionStateLabel("cancelling")).toBe("Cancellation requested");
    expect(executionStateLabel("needs_review")).toBe("Review pack ready");
    expect(executionStateLabel("completed")).toBe("Investigation complete");
  });
  it("should call acknowledgement a receipt, never a financial approval", () => {
    expect(EXECUTION_COMMAND_LABELS.acknowledge).toBe(
      "Acknowledge review pack"
    );
    expect(REVIEW_PACK_BOUNDARY_COPY).toContain("not financial approval");
    expect(INVESTIGATION_BOUNDARY_COPY).toContain(
      "no source changes, payments or ledger postings"
    );
    expect(INVESTIGATION_BOUNDARY_COPY).toContain(
      "does not mean an exception is resolved"
    );
    expect(Object.values(EXECUTION_COMMAND_LABELS).join(" ")).not.toMatch(
      /approve|resolve|bulk/i
    );
  });
  it("should keep snapshot facts apart from review-pack observations and link exceptions only to the fixed route", () => {
    const html = detailHtml(detailFixture());
    expect(html).toContain("Stored snapshot facts");
    expect(html).toContain("Review pack observations");
    expect(html).toContain("Synthetic review pack");
    expect(html).toContain('href="/exceptions"');
    expect(html).not.toContain('href="/exceptions/404"');
    expect(html).toContain("Financial authority: none");
    expect(html).toContain("Session tenant ID");
    expect(html).toContain("Event high-water mark");
  });
  it("should not present completion as exception resolution", () => {
    expect(detailHtml(detailFixture("completed"))).toContain(
      "no exception resolution or financial approval was performed"
    );
    expect(detailHtml(detailFixture("pausing"))).toContain("not yet paused");
    expect(detailHtml(detailFixture("cancelling"))).toContain(
      "not yet cancelled"
    );
  });
});

describe("when offering the commands the server permits", () => {
  it.each([
    ["queued", ["pause", "cancel"]],
    ["running", ["pause", "cancel"]],
    ["pausing", ["cancel"]],
    ["paused", ["resume", "cancel"]],
    ["needs_review", ["pause", "acknowledge", "cancel"]],
    ["blocked", ["cancel"]],
    ["failed", ["cancel"]],
    ["cancelling", ["cancel"]],
    ["completed", []],
    ["cancelled", []],
  ] as const)("should offer only supervision commands for %s", (state, commands) => {
    expect(
      permittedExecutionActions(ACCESS, detailFixture(state), fresh)
    ).toEqual(commands);
  });
  it("should require both the access and the run's operation flags, never a role", () => {
    const detail = detailFixture();
    expect(
      permittedExecutionActions({ ...ACCESS, canOperate: false }, detail, fresh)
    ).toEqual([]);
    expect(
      permittedExecutionActions(ACCESS, { ...detail, canOperate: false }, fresh)
    ).toEqual([]);
    expect(
      permittedExecutionActions({ ...ACCESS, enabled: false }, detail, fresh)
    ).toEqual([]);
    expect(permittedExecutionActions(undefined, detail, fresh)).toEqual([]);
    expect(permittedExecutionActions(ACCESS, undefined, fresh)).toEqual([]);
  });
  it("should offer nothing while refetching or stale", () => {
    expect(
      permittedExecutionActions(ACCESS, detailFixture(), {
        syncing: true,
        stale: false,
      })
    ).toEqual([]);
    expect(
      permittedExecutionActions(ACCESS, detailFixture(), {
        syncing: false,
        stale: true,
      })
    ).toEqual([]);
  });
  it("should withhold acknowledgement for stale evidence, a missing review pack or unfinished checkpoints", () => {
    const staleEvidence = detailFixture();
    staleEvidence.evidenceCurrent = false;
    const noPack = detailFixture();
    noPack.run.reviewPack = null;
    const incomplete = detailFixture();
    incomplete.run.steps[0].status = "pending";
    for (const detail of [staleEvidence, noPack, incomplete])
      expect(permittedExecutionActions(ACCESS, detail, fresh)).not.toContain(
        "acknowledge"
      );
    expect(detailHtml(staleEvidence)).toContain(
      "Acknowledge review pack is disabled"
    );
  });
});

describe("when checking the timeline and the page's freshness", () => {
  it("should accept a complete out-of-order timeline and sort a copy", () => {
    const events = [...detailFixture().run.events].reverse();
    expect(executionEventCoverage(events, 2)).toEqual({
      latestSequence: 2,
      hasGap: false,
    });
    expect(orderedExecutionEvents(events).map(event => event.sequence)).toEqual(
      [1, 2]
    );
    expect(events[0].sequence).toBe(2);
    expect(executionEventCoverage([], 0).hasGap).toBe(false);
  });
  it.each([
    [[1, 3], 3],
    [[2, 3], 3],
    [[1], 2],
    [[], 1],
    [[1, 1], 2],
    [[1, 2], 1],
    [[1], -1],
    [[1], 1.5],
  ])(
    "should flag incomplete or invalid coverage %j against %s",
    (sequences, highWaterMark) => {
      expect(
        executionEventCoverage(
          (sequences as number[]).map(sequence => ({ sequence })),
          highWaterMark as number
        ).hasGap
      ).toBe(true);
    }
  );
  it("should allow no commands with a timeline gap", () => {
    const detail = detailFixture();
    detail.highWaterMark = 3;
    expect(permittedExecutionActions(ACCESS, detail, fresh)).toEqual([]);
    expect(detailHtml(detail)).toContain("Timeline incomplete");
  });
  it("should mark failed, never-loaded or aged queries stale", () => {
    expect(executionPageIsStale(NOW, NOW + EXECUTION_STALE_MS - 1)).toBe(false);
    expect(executionPageIsStale(NOW, NOW + EXECUTION_STALE_MS)).toBe(true);
    expect(executionPageIsStale(0, NOW)).toBe(true);
    expect(executionPageIsStale(NOW, NOW, true)).toBe(true);
  });
});

describe("when filtering the inbox and reading a job ID", () => {
  it("should filter the loaded window without changing its rows", () => {
    const items = [
      listFixture("queued"),
      listFixture("needs_review"),
      listFixture("completed"),
    ];
    expect(filterExecutionInbox(items, "needs_review")).toEqual([items[1]]);
    expect(filterExecutionInbox(items, "all")).toEqual(items);
    expect(filterExecutionInbox(items, "paused")).toEqual([]);
    expect(items).toHaveLength(3);
  });
  it.each([
    "",
    "0",
    "-1",
    "1.2",
    "1e3",
    "customer@example.test",
    "9007199254740992",
  ])("should reject %j as a job ID", input => {
    expect(completedJobId(input)).toBeNull();
  });
  it("should accept safe positive whole-number IDs", () => {
    expect(completedJobId("303")).toBe(303);
    expect(completedJobId(" 303 ")).toBe(303);
  });
});

describe("when rendering the page without a browser or backend", () => {
  it("should show a disabled feature distinctly and switch off dependent queries", () => {
    hooks.access.data = {
      ...ACCESS,
      enabled: false,
      reason: "Disabled in server configuration.",
    };
    const html = page();
    expect(html).toContain("Investigations are disabled");
    expect(html).not.toContain("No investigations yet");
    expect(html).not.toContain("Create investigation</button>");
    expect(hooks.inboxQuery.mock.lastCall?.[1]).toMatchObject({
      enabled: false,
    });
    expect(hooks.detailQuery.mock.lastCall?.[1]).toMatchObject({
      enabled: false,
    });
    expect(hooks.create).not.toHaveBeenCalled();
    expect(hooks.command).not.toHaveBeenCalled();
  });
  it("should keep loading, denied, error and empty distinct", () => {
    hooks.access = { isLoading: true };
    expect(page()).toContain("Checking investigation access");
    hooks.access = { isLoading: false, error: { data: { code: "FORBIDDEN" } } };
    expect(page()).toContain("Access denied");
    hooks.access = {
      isLoading: false,
      error: { data: { code: "INTERNAL_SERVER_ERROR" } },
    };
    expect(page()).toContain("Unable to load investigation access");
    hooks.access = {
      isLoading: false,
      data: ACCESS,
      dataUpdatedAt: Date.now(),
    };
    expect(page()).toContain("No investigations yet");
    hooks.inbox.error = { data: { code: "FORBIDDEN" } };
    expect(page()).toContain("Access denied");
    expect(page()).not.toContain("No investigations yet");
  });
  it("should take read-only access from the server's canOperate flag alone", () => {
    hooks.access.data = { ...ACCESS, canOperate: false };
    const html = page();
    expect(html).toContain("Read-only access");
    expect(html).toMatch(
      /<button[^>]*disabled=""[^>]*>Create investigation<\/button>/
    );
  });
  it("should show stale and syncing states and remove command buttons meanwhile", () => {
    hooks.runId = "synthetic-investigation";
    hooks.detail.data = detailFixture();
    hooks.inbox.isFetching = true;
    let html = page();
    expect(html).toContain("Syncing server state");
    expect(html).not.toContain("Acknowledge review pack</button>");
    hooks.inbox.isFetching = false;
    hooks.detail.dataUpdatedAt = Date.now() - EXECUTION_STALE_MS - 1;
    html = page();
    expect(html).toContain("Stale page");
    expect(html).not.toContain("Acknowledge review pack</button>");
  });
  it("should select a run by runId alone, with no mutation during render", () => {
    hooks.runId = "synthetic-investigation";
    hooks.detail.data = detailFixture();
    expect(page()).toContain("Investigation detail");
    expect(hooks.detailQuery.mock.lastCall?.[0]).toEqual({
      runId: "synthetic-investigation",
    });
    expect(hooks.inboxQuery.mock.lastCall?.[0]).toEqual({ limit: 50 });
    expect(hooks.create).not.toHaveBeenCalled();
    expect(hooks.command).not.toHaveBeenCalled();
  });
  it("should not show a refused detail as no selection or an empty inbox", () => {
    hooks.runId = "synthetic-investigation";
    hooks.detail.error = { data: { code: "FORBIDDEN" } };
    expect(page()).toContain("Access denied");
    expect(page()).not.toContain("Select an investigation");
  });
  it("should not repeat a backend error's text in failure copy", () => {
    expect(
      executionErrorCopy({ message: "synthetic raw payload" }, "mutation")
    ).not.toContain("synthetic raw payload");
    expect(
      executionErrorCopy({ data: { code: "CONFLICT" } }, "mutation")
    ).toContain("review the current revision");
  });
});

describe("when the server records why it stopped a run", () => {
  it("should have words for every code the server can record", () => {
    // Does not compile when the server gains a stop code with no words here.
    // RETRY_EXHAUSTED is recorded by recoverExpiredRun in server/execution/core.ts.
    const everyCode: Record<
      BlockReasonCode | ActivityFailureCode | "RETRY_EXHAUSTED",
      string
    > = EXECUTION_STOP_REASONS;
    for (const [code, copy] of Object.entries(everyCode)) {
      expect(copy, code).toMatch(/^[A-Z][^_]*\.$/);
      expect(executionStopReasonCopy(code)).toBe(copy);
    }
  });
  it("should name a code it has no words for, and never read an inherited property", () => {
    expect(executionStopReasonCopy("SOMETHING_NEW")).toBe(
      "The server recorded reason SOMETHING_NEW."
    );
    expect(executionStopReasonCopy("toString")).toBe(
      "The server recorded reason toString."
    );
  });
  it("should word the notice for the state the run is in now", () => {
    expect(executionStopNotice("blocked", "CAPACITY_EXCEEDED")).toBe(
      `Investigation blocked. ${EXECUTION_STOP_REASONS.CAPACITY_EXCEEDED}`
    );
    expect(executionStopNotice("failed", "TRANSIENT_FAILURE")).toBe(
      `Investigation failed. ${EXECUTION_STOP_REASONS.TRANSIENT_FAILURE}`
    );
    // Cancelling keeps the recorded reason; the run is no longer blocked.
    expect(executionStopNotice("cancelled", "SOURCE_DRIFT")).toBe(
      `Earlier stop reason: ${EXECUTION_STOP_REASONS.SOURCE_DRIFT}`
    );
  });
  it("should show the words on the run's detail, not the code", () => {
    const blocked = detailFixture("blocked");
    blocked.run.blockedReason = "CAPACITY_EXCEEDED";
    const html = detailHtml(blocked);
    expect(html).toContain("Investigation blocked.");
    expect(html).toContain("reached its size limit");
    expect(html).not.toContain("CAPACITY_EXCEEDED");
  });
});

describe("when deciding whether the sidebar links Investigations", () => {
  it("should ask the server only for an account with its own organisation, outside any portal", () => {
    expect(shouldAskInvestigationAccess(101, false)).toBe(true);
    expect(shouldAskInvestigationAccess(101, true)).toBe(false);
    expect(shouldAskInvestigationAccess(null, false)).toBe(false);
    expect(shouldAskInvestigationAccess(undefined, false)).toBe(false);
    expect(shouldAskInvestigationAccess(0, false)).toBe(false);
  });
  it("should link it only on the server's confirmed on", () => {
    expect(investigationsLinked(ACCESS, false)).toBe(true);
    expect(investigationsLinked({ ...ACCESS, enabled: false }, false)).toBe(
      false
    );
    expect(investigationsLinked(undefined, false)).toBe(false);
    // A failed refetch keeps the last answer in the cache; it no longer counts.
    expect(investigationsLinked(ACCESS, true)).toBe(false);
  });
});
