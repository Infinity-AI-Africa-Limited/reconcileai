import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  EXECUTION_VERSION,
  type ExecutionAccess,
  type ExecutionDetail,
  type ExecutionListItem,
  type ExecutionState,
} from "@shared/durableExecution";
import {
  completedJobId,
  EXECUTION_COMMAND_LABELS,
  EXECUTION_STALE_MS,
  EXECUTION_STATE_LABELS,
  executionErrorCopy,
  executionEventCoverage,
  executionPageIsStale,
  executionStateLabel,
  filterExecutionInbox,
  INVESTIGATION_BOUNDARY_COPY,
  orderedExecutionEvents,
  permittedExecutionActions,
  REVIEW_PACK_BOUNDARY_COPY,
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
      steps: ["verify_snapshot", "validate_results", "prepare_review_pack"].map(
        key => ({
          key: key as
            | "verify_snapshot"
            | "validate_results"
            | "prepare_review_pack",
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

describe("execution state and financial authority wording", () => {
  it("labels all contract states, including server-pending transitions", () => {
    expect(Object.keys(EXECUTION_STATE_LABELS)).toHaveLength(10);
    expect(executionStateLabel("pausing")).toBe("Pause requested");
    expect(executionStateLabel("cancelling")).toBe("Cancellation requested");
    expect(executionStateLabel("needs_review")).toBe("Review pack ready");
    expect(executionStateLabel("completed")).toBe("Investigation complete");
  });
  it("uses receipt acknowledgement, never a financial approval action", () => {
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
  it("keeps snapshot facts separate from review-pack observations and links exceptions only to the fixed route", () => {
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
  it("does not present completion as exception resolution", () => {
    expect(detailHtml(detailFixture("completed"))).toContain(
      "no exception resolution or financial approval was performed"
    );
    expect(detailHtml(detailFixture("pausing"))).toContain("not yet paused");
    expect(detailHtml(detailFixture("cancelling"))).toContain(
      "not yet cancelled"
    );
  });
});

describe("server-granted permitted actions", () => {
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
  ] as const)("offers only supervision commands for %s", (state, commands) => {
    expect(
      permittedExecutionActions(ACCESS, detailFixture(state), fresh)
    ).toEqual(commands);
  });
  it("requires both access and selected-run operation flags, without roles", () => {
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
  it("blocks all mutations while refetching or stale", () => {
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
  it("blocks acknowledgement for stale evidence, absent review pack, or unfinished checkpoints", () => {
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

describe("event high-water and stale page handling", () => {
  it("accepts a complete out-of-order timeline and sorts a copy", () => {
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
    "flags incomplete or invalid coverage %j against %s",
    (sequences, highWaterMark) => {
      expect(
        executionEventCoverage(
          (sequences as number[]).map(sequence => ({ sequence })),
          highWaterMark as number
        ).hasGap
      ).toBe(true);
    }
  );
  it("does not allow commands with a timeline gap", () => {
    const detail = detailFixture();
    detail.highWaterMark = 3;
    expect(permittedExecutionActions(ACCESS, detail, fresh)).toEqual([]);
    expect(detailHtml(detail)).toContain("Timeline incomplete");
  });
  it("marks failed, never-loaded or aged queries stale", () => {
    expect(executionPageIsStale(NOW, NOW + EXECUTION_STALE_MS - 1)).toBe(false);
    expect(executionPageIsStale(NOW, NOW + EXECUTION_STALE_MS)).toBe(true);
    expect(executionPageIsStale(0, NOW)).toBe(true);
    expect(executionPageIsStale(NOW, NOW, true)).toBe(true);
  });
});

describe("inbox filters and job ID input", () => {
  it("filters the loaded window without changing source rows", () => {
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
  ])("rejects non-job IDs %j", input => {
    expect(completedJobId(input)).toBeNull();
  });
  it("accepts only safe positive whole-number IDs", () => {
    expect(completedJobId("303")).toBe(303);
    expect(completedJobId(" 303 ")).toBe(303);
  });
});

describe("page states without a browser or backend", () => {
  it("shows feature disabled distinctly and disables dependent queries", () => {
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
  it("keeps loading, denied, error and empty distinct", () => {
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
  it("uses only the server's canOperate flag for read-only access", () => {
    hooks.access.data = { ...ACCESS, canOperate: false };
    const html = page();
    expect(html).toContain("Read-only access");
    expect(html).toMatch(
      /<button[^>]*disabled=""[^>]*>Create investigation<\/button>/
    );
  });
  it("shows stale/refetch indicators and removes mutation controls while syncing", () => {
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
  it("selects a run using only runId and has no mutation side effects in render", () => {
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
  it("does not display denied detail as a missing selection or an empty inbox", () => {
    hooks.runId = "synthetic-investigation";
    hooks.detail.error = { data: { code: "FORBIDDEN" } };
    expect(page()).toContain("Access denied");
    expect(page()).not.toContain("Select an investigation");
  });
  it("does not expose backend error payloads in generic failure copy", () => {
    expect(
      executionErrorCopy({ message: "synthetic raw payload" }, "mutation")
    ).not.toContain("synthetic raw payload");
    expect(
      executionErrorCopy({ data: { code: "CONFLICT" } }, "mutation")
    ).toContain("review the current revision");
  });
});
