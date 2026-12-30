// Which routes the console calls: /v1 for everything the contract covers, and nothing else outside it by accident.
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../../apps/web/src/api.js";
import { operations, type Operation } from "../../packages/shared/src/contract.ts";

const id = "6f1c1b0e-6d0c-4c55-9d2f-0f6f6b0e6a11";
afterEach(() => vi.unstubAllGlobals());

it("calls the contract's operations under /v1, and only these routes outside it", async () => {
  const called: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    expect(init.credentials).toBe("include");
    called.push(`${init.method ?? "GET"} ${url.replace(/\?.*/, "").replace(id, "{id}")}`);
    return Response.json({});
  });
  const given: Partial<Record<keyof typeof api, unknown[]>> = {
    controlRun: [id, "pause"], decideApproval: [{ id, proposalHash: "p", payloadHash: "q" }, "APPROVE"], reconcileToolExecution: [id, { resolution: "FAIL_FINAL" }],
    listRuns: [{ status: ["FAILED"] }], createRun: [{ workflowVersionId: id, input: {} }],
  };
  for (const [name, call] of Object.entries(api)) await (call as (...args: any[]) => Promise<unknown>)(...(given[name as keyof typeof api] ?? [id, id]));

  const contract = Object.values(operations as Record<string, Operation>).map(({ method, path }) => `${method.toUpperCase()} /api/v1${path}`);
  expect(called.filter((route) => route.includes("/v1/") && !contract.includes(route))).toEqual([]);
  expect(called.filter((route) => !route.includes("/v1/")).sort()).toEqual([
    "GET /api/auth/methods", "GET /api/me/account", "GET /api/ready", "GET /api/runs/{id}/report.pdf", "GET /api/runtime/providers",
    "POST /api/auth/login", "POST /api/auth/logout", "POST /api/auth/oidc/start", "POST /api/auth/password-reset", "POST /api/auth/password-reset/complete",
    "POST /api/auth/sign-up", "POST /api/auth/sign-up/complete", "POST /api/me/email", "POST /api/me/email/confirm", "POST /api/me/password",
    "POST /api/me/provider/connect", "POST /api/me/provider/disconnect", "POST /api/reference-workflows/cloud-comparison",
  ]);
});
