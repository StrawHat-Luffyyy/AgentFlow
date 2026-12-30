// The console's calls. What the /v1 contract covers goes through the SDK. The rest is deliberately outside
// the contract (ARCHITECTURE.md, Decision 5) and goes through `request`: signing in and accounts (/auth/...,
// /me/...), /ready, /runtime/providers, /reference-workflows/... and /runs/:id/report.pdf.
import {
  AgentFlowClient, AgentFlowError as ApiError,
  type Approval, type ApiFailure, type CreateRunRequest, type ReconcileToolExecutionRequest, type Run, type RunUsage, type UsageSeries, type WorkflowDetail,
} from "@agentflow/sdk";

/** `status` 0 means the API could not be reached at all. */
export { ApiError };
export type { Approval, Attempt, JsonValue, RunEvent as HistoryEvent, RunSummary, Step, ToolExecution } from "@agentflow/sdk";
export type RunDetail = Run;
export type OwnerUsageSeries = UsageSeries;
export type UsageTotals = UsageSeries["totals"];
export type UsageRecord = RunUsage["usage"][number];
export type ServerUsageSummary = RunUsage["summary"];
export type StepUsageSummary = ServerUsageSummary["byStep"][number];
export type WorkflowSummary = Awaited<ReturnType<AgentFlowClient["listWorkflows"]>>["workflows"][number];
export type WorkflowVersionSummary = WorkflowDetail["versions"][number];

const apiBase = import.meta.env.VITE_API_BASE_URL || "/api";
const v1 = new AgentFlowClient({ baseUrl: apiBase, credentials: "include" });

export interface RunFilters {
  status?: string[];
  workflowId?: string;
  from?: string;
  to?: string;
}

export interface Readiness {
  status: string;
  database?: string;
  queue?: string;
}

export interface ProviderAvailability {
  workers: number;
  providers: Array<{ name: string; models: string[]; workerCount: number; lastSeenAt: string }>;
}

export interface ReferenceSetup {
  workflowId: string;
  workflowVersionId: string;
  workflowName: string;
  version: number;
  created: boolean;
  mode: string;
  provider: string;
  model: string;
}

const unreachable = (cause: unknown) => new ApiError(0, { error: "UNREACHABLE", message: "AgentFlow API is unreachable" }, { cause });

/** Calls a route outside the /v1 contract. */
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${apiBase}${path}`, { ...init, credentials: "include" }).catch((cause: unknown) => { throw unreachable(cause); });
  const body: unknown = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(response.status, body as ApiFailure);
  return body as T;
}

const post = <T>(path: string, body?: unknown) => request<T>(path, {
  method: "POST", ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
});

/** What the sign-in page can offer on this installation. */
export interface SignInMethods { signUp: boolean; passwordReset: boolean; provider: { name: string; signUp: boolean } | null }

export interface Account {
  username: string;
  /** Null until confirmed. */
  email: string | null;
  /** "operator": set by the installation's configuration. "none": signs in only through the provider. */
  password: "set" | "none" | "operator";
  emailAvailable: boolean;
  provider: { name: string; connected: boolean } | null;
}

export const api = {
  // Outside the /v1 contract.
  login: (username: string, password: string) =>
    post<{ user: { id: string; username: string; roles: string[] } }>("/auth/login", { username, password }),
  logout: () => post<{ status: string }>("/auth/logout"),
  signInMethods: () => request<SignInMethods>("/auth/methods"),
  signUp: (email: string) => post<{ status: string }>("/auth/sign-up", { email }),
  completeSignUp: (token: string, password: string) => post<{ user: { username: string } }>("/auth/sign-up/complete", { token, password }),
  requestPasswordReset: (login: string) => post<{ status: string }>("/auth/password-reset", { login }),
  completePasswordReset: (token: string, password: string) => post<{ user: { username: string } }>("/auth/password-reset/complete", { token, password }),
  startProviderSignIn: () => post<{ url: string }>("/auth/oidc/start"),
  account: () => request<Account>("/me/account"),
  changePassword: (currentPassword: string, newPassword: string) => post<{ status: string }>("/me/password", { currentPassword, newPassword }),
  changeEmail: (email: string, currentPassword: string) => post<{ status: string }>("/me/email", { email, currentPassword }),
  confirmEmail: (token: string) => post<{ email: string }>("/me/email/confirm", { token }),
  connectProvider: (currentPassword: string) => post<{ url: string }>("/me/provider/connect", { currentPassword }),
  disconnectProvider: (currentPassword: string) => post<{ status: string }>("/me/provider/disconnect", { currentPassword }),
  ready: () => request<Readiness>("/ready"),
  runtimeProviders: () => request<ProviderAvailability>("/runtime/providers"),
  setupReference: (body: { mode: "scripted" } | { mode: "live"; provider: string; model: string }) =>
    post<ReferenceSetup>("/reference-workflows/cloud-comparison", body),
  /** Server-rendered report PDF; null when the API has no PDF renderer (503), so the caller falls back to window.print(). */
  getReportPdf: async (id: string): Promise<Blob | null> => {
    const response = await fetch(`${apiBase}/runs/${id}/report.pdf`, { credentials: "include" })
      .catch((cause: unknown) => { throw unreachable(cause); });
    if (response.status === 503) return null;
    if (!response.ok) throw new ApiError(response.status, { message: "Report PDF failed" });
    return response.blob();
  },

  // The /v1 contract.
  me: () => v1.getCaller(),
  listRuns: ({ status, ...filters }: RunFilters = {}) =>
    v1.listRuns({ limit: 100, ...filters, ...(status?.length ? { status: status.join(",") } : {}) }),
  listApprovals: () => v1.listPendingApprovals(),
  getOwnerUsage: (from: string, to: string) => v1.getUsage({ from, to }),
  reconcileToolExecution: (id: string, decision: ReconcileToolExecutionRequest) => v1.reconcileToolExecution(id, decision),
  getToolExecutions: (id: string) => v1.listRunToolExecutions(id),
  getRun: (id: string) => v1.getRun(id),
  getAttempts: (id: string) => v1.listRunAttempts(id),
  getApprovals: (id: string) => v1.listRunApprovals(id),
  getHistory: (id: string) => v1.listRunEvents(id),
  getUsage: (id: string) => v1.getRunUsage(id),
  listWorkflows: () => v1.listWorkflows(),
  getWorkflow: (id: string) => v1.getWorkflow(id),
  createRun: (body: CreateRunRequest) => v1.createRun(body),
  controlRun: (id: string, command: "pause" | "resume" | "cancel") => v1[`${command}Run`](id),
  decideApproval: (approval: Approval, decision: "APPROVE" | "REJECT") => v1.decideApproval(approval.id, {
    decisionRequestId: crypto.randomUUID(),
    decision,
    proposalHash: approval.proposalHash,
    payloadHash: approval.payloadHash,
  }),
};
