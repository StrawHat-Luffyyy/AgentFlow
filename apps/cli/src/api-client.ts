import {
  AgentFlowClient, AgentFlowError, type CreateApiKeyRequest, type CreateRunRequest, type CreateWorkflowRequest,
  type CreateWorkflowVersionRequest, type DecideApprovalRequest, type ListRunsQuery, type ReconcileToolExecutionRequest,
} from "@agentflow/sdk";
import type { ZodType } from "zod";
import { apiError, CliError, ExitCode, type ApiErrorContext } from "./errors.js";
import type { CliIO } from "./io.js";
import type { Output } from "./output/emit.js";
import { healthSchema, loginSchema, okSchema, readySchema, referenceSetupSchema, sourcesSchema } from "./schemas.js";

const SESSION_COOKIE = "agentflow_session";
const DEFAULT_SESSION_MS = 7 * 24 * 60 * 60 * 1000;

export interface ApiClientOptions {
  baseUrl: string;
  auth?: { type: "token" | "session"; secret: () => Promise<string> };
  io: CliIO;
  out: Output;
}

type FailureContext = Pick<ApiErrorContext, "resource" | "requiredRole">;

const runOf = (id: string): FailureContext => ({ resource: { kind: "Run", id } });

/**
 * The only module that speaks HTTP to the AgentFlow API. What the /v1 contract covers goes through the
 * SDK (`call`). The rest is deliberately outside it and goes through `request`: health, signing in and
 * out, and the reference workflow.
 */
export class ApiClient {
  readonly #v1: AgentFlowClient;
  #secret: Promise<string> | undefined;

  constructor(private readonly options: ApiClientOptions) {
    this.#v1 = new AgentFlowClient({ baseUrl: options.baseUrl, fetch: (url, init) => this.#fetch(String(url), init) });
  }

  get baseUrl(): string {
    return this.options.baseUrl;
  }

  // Outside the contract.
  health() { return this.request("GET", "/health", { schema: healthSchema, auth: false }); }
  ready() { return this.request("GET", "/ready", { schema: readySchema, auth: false }); }
  logout() { return this.request("POST", "/auth/logout", { schema: okSchema }); }
  setupReference(body: Record<string, unknown>) {
    return this.request("POST", "/reference-workflows/cloud-comparison", { schema: referenceSetupSchema, body });
  }
  runSources(id: string) { return this.request("GET", `/runs/${id}/sources`, { schema: sourcesSchema, ...runOf(id) }); }

  // The contract.
  me() { return this.call((v1) => v1.getCaller()); }
  createApiKey(body: CreateApiKeyRequest) { return this.call((v1) => v1.createApiKey(body)); }
  revokeApiKey(id: string) { return this.call((v1) => v1.revokeApiKey(id)); }

  listWorkflows() { return this.call((v1) => v1.listWorkflows()); }
  getWorkflow(id: string) { return this.call((v1) => v1.getWorkflow(id), { resource: { kind: "Workflow", id } }); }
  createWorkflow(body: CreateWorkflowRequest) { return this.call((v1) => v1.createWorkflow(body)); }
  publishVersion(id: string, body: CreateWorkflowVersionRequest) {
    return this.call((v1) => v1.createWorkflowVersion(id, body), { resource: { kind: "Workflow", id } });
  }

  listRuns(query: ListRunsQuery) { return this.call((v1) => v1.listRuns(query)); }
  getRun(id: string) { return this.call((v1) => v1.getRun(id), runOf(id)); }
  createRun(body: CreateRunRequest) {
    return this.call((v1) => v1.createRun(body), { resource: { kind: "Workflow version", id: body.workflowVersionId } });
  }
  runHistory(id: string) { return this.call((v1) => v1.listRunEvents(id), runOf(id)); }
  runAttempts(id: string) { return this.call((v1) => v1.listRunAttempts(id), runOf(id)); }
  runToolExecutions(id: string) { return this.call((v1) => v1.listRunToolExecutions(id), runOf(id)); }
  runHarnessOps(id: string) { return this.call((v1) => v1.listRunHarnessOperations(id), runOf(id)); }
  runUsage(id: string) { return this.call((v1) => v1.getRunUsage(id), runOf(id)); }
  controlRun(id: string, command: "pause" | "resume" | "cancel") {
    return this.call((v1) => v1[`${command}Run`](id), runOf(id));
  }

  listApprovals(query: { runId?: string } = {}) { return this.call((v1) => v1.listPendingApprovals(query)); }
  decideApproval(id: string, body: DecideApprovalRequest, requiredRole: string) {
    return this.call((v1) => v1.decideApproval(id, body), { requiredRole, resource: { kind: "Approval", id } });
  }
  reconcile(id: string, body: ReconcileToolExecutionRequest) {
    return this.call((v1) => v1.reconcileToolExecution(id, body), { requiredRole: "operator", resource: { kind: "Tool execution", id } });
  }

  async login(username: string, password: string) {
    const path = "/auth/login";
    const { response, body } = await this.#send("POST", path, { body: { username, password }, auth: false });
    if (!response.ok) {
      if (response.status === 401) {
        throw new CliError("Invalid username or password", ExitCode.AUTH, "INVALID_CREDENTIALS");
      }
      throw apiError(response.status, body, { method: "POST", path });
    }
    const { user } = this.#parse("POST", path, loginSchema, body);
    const cookie = response.headers.getSetCookie().find((line) => line.startsWith(`${SESSION_COOKIE}=`));
    if (!cookie) {
      throw new CliError("Login succeeded but the API returned no session cookie", ExitCode.ERROR, "BAD_RESPONSE");
    }
    const [pair = "", ...attributes] = cookie.split(";").map((part) => part.trim());
    const sessionId = pair.slice(SESSION_COOKIE.length + 1);
    let expiresMs = this.options.io.now() + DEFAULT_SESSION_MS;
    for (const attribute of attributes) {
      const [name = "", value = ""] = attribute.split("=");
      if (name.toLowerCase() === "max-age" && Number.isFinite(Number(value))) {
        expiresMs = this.options.io.now() + Number(value) * 1000;
        break;
      }
      if (name.toLowerCase() === "expires" && !Number.isNaN(Date.parse(value))) expiresMs = Date.parse(value);
    }
    return { user, sessionId, expiresAt: new Date(expiresMs).toISOString() };
  }

  /** Runs one operation of the contract. Its failure becomes the CLI's message and exit code. */
  private async call<T>(operation: (v1: AgentFlowClient) => Promise<T>, context: FailureContext = {}): Promise<T> {
    try {
      return await operation(this.#v1);
    } catch (error) {
      if (error instanceof TypeError && context.resource) throw this.#failure(404, {}, context); // not even an id
      if (!(error instanceof AgentFlowError)) throw error;
      if (error.cause instanceof CliError) throw error.cause; // from #fetch: no connection, or no credential
      if (error.status === 0) throw this.#unreachable(error.message.endsWith("in time") ? "did not answer in time" : "cannot be reached", error.cause);
      if (error.code === "INVALID_ANSWER") {
        throw new CliError(`${this.baseUrl} did not answer as an AgentFlow API. Is the URL right?`, ExitCode.ERROR, "BAD_RESPONSE");
      }
      const message = error.message.replace(/ \(\d+\)$/, "");
      throw this.#failure(error.status, {
        error: error.code,
        ...(message === error.code || message === "Request failed" ? {} : { message }),
        ...(error.details.length > 0 ? { details: error.details } : {}),
      }, context);
    }
  }

  /** Calls a route outside the contract. */
  private async request<T>(
    method: string, path: string, { schema, body: sent, auth, ...context }: FailureContext & { schema: ZodType<T>; body?: unknown; auth?: false },
  ): Promise<T> {
    const { response, body } = await this.#send(method, path, { body: sent, ...(auth === false ? { auth } : {}) });
    if (!response.ok) throw this.#failure(response.status, body, context, method, path);
    return this.#parse(method, path, schema, body);
  }

  async #send(method: string, path: string, { body, auth }: { body?: unknown; auth?: false }) {
    const response = await this.#fetch(`${this.baseUrl}${path}`, {
      method,
      headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }, auth);
    const text = await response.text();
    try {
      return { response, body: text === "" ? undefined : JSON.parse(text) as unknown };
    } catch {
      return { response, body: text as unknown };
    }
  }

  /** Adds the credential, and says what is sent with --verbose. */
  async #fetch(url: string, init: RequestInit = {}, authenticate = true): Promise<Response> {
    const { io, out, auth } = this.options;
    const headers = new Headers(init.headers);
    const request = `${init.method ?? "GET"} ${url.slice(this.baseUrl.length)}`;
    out.debug(`→ ${request}`);
    if (authenticate && auth) {
      const secret = await (this.#secret ??= auth.secret());
      if (auth.type === "token") headers.set("authorization", `Bearer ${secret}`);
      else headers.set("cookie", `${SESSION_COOKIE}=${secret}`);
      out.debug(auth.type === "token" ? "  authorization: Bearer ***" : `  cookie: ${SESSION_COOKIE}=***`);
    }
    const started = io.now();
    try {
      const response = await io.fetch(url, { ...init, headers });
      out.debug(`← ${response.status} ${request} (${io.now() - started}ms)`);
      return response;
    } catch (error) {
      throw this.#unreachable(init.signal?.aborted ? "did not answer in time" : "cannot be reached", error);
    }
  }

  #unreachable(what: string, cause?: unknown): CliError {
    return new CliError(
      `Cannot use the AgentFlow API at ${this.baseUrl}: it ${what}. Is it running?`,
      ExitCode.ERROR, "NETWORK", cause instanceof Error ? { cause: cause.message } : undefined,
    );
  }

  #failure(status: number, body: unknown, context: FailureContext, method = "", path = "/v1") {
    return apiError(status, body, { method, path, ...(this.options.auth ? { authType: this.options.auth.type } : {}), ...context });
  }

  #parse<T>(method: string, path: string, schema: ZodType<T>, body: unknown): T {
    const result = schema.safeParse(body);
    if (!result.success) {
      throw new CliError(
        `Unexpected response from ${method} ${path} — CLI and API versions may differ`,
        ExitCode.ERROR,
        "BAD_RESPONSE",
        result.error.issues,
      );
    }
    return result.data;
  }
}
