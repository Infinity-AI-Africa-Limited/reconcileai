/**
 * The sidebar links Investigations only on the server's answer for this
 * session. The hook is rendered with stand-ins for the session, the portal and
 * the tRPC client. Lives in client/src/lib because that is the client path
 * vitest collects.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  user: null as { organizationId: number | null } | null,
  viewAsOrg: null as { id: number } | null,
  access: {} as { data?: { enabled: boolean }; isError?: boolean },
  accessQuery: vi.fn(),
}));
vi.mock("@/_core/hooks/useAuth", () => ({
  useAuth: () => ({ user: harness.user }),
}));
vi.mock("@/contexts/PortalContext", () => ({
  usePortalContext: () => ({ viewAsOrg: harness.viewAsOrg }),
}));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    execution: {
      access: {
        useQuery: (...args: unknown[]) => {
          harness.accessQuery(...args);
          return harness.access;
        },
      },
    },
  },
}));

import { useNavFeatures } from "@/hooks/useNavFeatures";

function Probe() {
  return createElement("output", null, useNavFeatures().join(","));
}
function features(): string {
  return renderToStaticMarkup(createElement(Probe)).replace(/<\/?output>/g, "");
}
function askedServer(): boolean {
  return (harness.accessQuery.mock.lastCall?.[1] as { enabled: boolean }).enabled;
}

beforeEach(() => {
  vi.clearAllMocks();
  harness.user = { organizationId: 101 };
  harness.viewAsOrg = null;
  harness.access = { data: { enabled: true }, isError: false };
});

describe("when the server says Investigations is on for this session", () => {
  it("should link it", () => {
    expect(features()).toBe("investigations");
    expect(askedServer()).toBe(true);
  });
});

describe("when the server has not confirmed it is on", () => {
  it("should not link it while the answer is loading", () => {
    harness.access = { data: undefined, isError: false };
    expect(features()).toBe("");
  });

  it("should not link it when the server says it is off", () => {
    harness.access = { data: { enabled: false }, isError: false };
    expect(features()).toBe("");
  });

  it("should not link it when the last check failed, even with an earlier yes cached", () => {
    harness.access = { data: { enabled: true }, isError: true };
    expect(features()).toBe("");
  });
});

describe("when the server would refuse the question", () => {
  it("should not ask, or link it, inside a tenant's portal", () => {
    harness.viewAsOrg = { id: 202 };
    expect(features()).toBe("");
    expect(askedServer()).toBe(false);
  });

  it("should not ask, or link it, for an account with no organisation", () => {
    harness.user = { organizationId: null };
    expect(features()).toBe("");
    expect(askedServer()).toBe(false);
  });

  it("should not ask, or link it, before anyone is signed in", () => {
    harness.user = null;
    expect(features()).toBe("");
    expect(askedServer()).toBe(false);
  });
});
