import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  addressLoginThrottle,
  authenticationMiddleware,
  createLoginThrottle,
  hashPassword,
  homeTenant,
  defaultLoginThrottle,
  loginThrottleKey,
  parseCookies,
  readCredentials,
  sessionCookieOptions,
  sessionMaxAgeMs,
  sessionTokenHash,
  verifyAbsentUserPassword,
  verifyPassword,
  type AuthenticatedPrincipal,
  type Credential,
  type LoginThrottleOptions,
} from "./auth.js";
import { OverloadedError, createRateLimiter, withTimeout } from "./limiter.js";
import { withTransaction, type Database } from "@agentflow/db";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  QuotaExceededError,
  createRun,
  createWorkflow,
  createWorkflowVersion,
  isTransientInfrastructureError,
  runCursorPattern,
  decideApproval,
  controlRun,
  acceptInvitation,
  assertInvitationOpen,
  changeMember,
  createApiKey,
  createInvitation,
  getApprovalReviewerRole,
  getRun,
  getRunAttempts,
  getRunApprovals,
  getRunHistory,
  getRunHarnessOperations,
  getRunSources,
  getRunToolExecutions,
  getOwnerUsageSeries,
  getRunBudget,
  getRunCacheLookups,
  getRunReplays,
  getRunUsage,
  getWorkflow,
  listApiKeys,
  listAuditLog,
  listAvailableProviders,
  getEnvironmentLimits,
  listInvitations,
  listMembers,
  listOrganizations,
  listPendingApprovals,
  listRuns,
  listWorkflows,
  membershipIn,
  personalTenant,
  reconcileToolExecution,
  recordAudit,
  removeMember,
  revokeApiKey,
  revokeInvitation,
  rotateApiKey,
  summarizeRunUsage,
  type AuditActor,
  type RunLimits,
  type TenantScope,
} from "@agentflow/runtime";
import {
  acceptInvitationSchema,
  approvalDecisionSchema,
  changeMemberSchema,
  createAccountSchema,
  createApiKeySchema,
  createInvitationSchema,
  createRunSchema,
  createWorkflowSchema,
  createWorkflowVersionSchema,
  reconciliationDecisionSchema,
  rotateApiKeySchema,
  type ApiScope,
  type ModelPriceTable,
} from "@agentflow/shared";
import {
  cloudComparisonCorpusManifest,
  cloudComparisonSetupSchema,
  ensureCloudComparisonWorkflow,
} from "@agentflow/research";
import type { Queue } from "bullmq";
import { PdfRendererUnavailableError, hasReport, playwrightReportRenderer, type ReportPdfRenderer } from "./report-pdf.js";
import express from "express";
import { z } from "zod";

export interface AppOptions {
  /** Operator-configured model prices for run cost budgets (AGENTFLOW_MODEL_PRICES). */
  modelPrices?: ModelPriceTable;
  /** Failed-login limits for POST /auth/login (defaults: 5 failures per IP and username per 15 minutes). */
  loginThrottle?: LoginThrottleOptions;
  /** Renders GET /runs/:id/report.pdf; defaults to headless Chromium, which answers 503 without AGENTFLOW_WEB_URL. */
  reportPdf?: ReportPdfRenderer;
  /** Ceilings on what one caller may start. main.ts always sets them; tests may leave them out. */
  runLimits?: RunLimits;
  /** Authenticated requests per environment and minute; absent = unlimited. */
  requestsPerMinute?: number;
  /** Express `trust proxy`: how many proxies, or which addresses, may set X-Forwarded-For. */
  trustProxy?: number | string[];
  readinessTimeoutMs?: number;
}

/** The tenant every data-access call below must be given. Behind `requires`, there always is one. */
function tenantOf(response: express.Response): TenantScope {
  return response.locals.tenant as TenantScope;
}

/** Whom to count a request against. An account that belongs to no organisation counts for itself. */
const callerOf = (response: express.Response) =>
  (response.locals.tenant as TenantScope | undefined)?.environmentId ?? principalOf(response).id;

const apiKeyId = z.string().regex(/^[a-f0-9]{16}$/);

const principalOf = (response: express.Response) => response.locals.principal as AuthenticatedPrincipal;

/** Who the audit log says did it. */
const actorOf = (request: express.Request, response: express.Response): AuditActor & { id: string } =>
  ({ id: principalOf(response).id, address: request.ip, requestId: response.locals.requestId });

const grantOf = (response: express.Response) =>
  ({ scopes: principalOf(response).scopes, reviewerRoles: principalOf(response).roles });

export function createApp(
  database: Database,
  queue: Queue,
  credentials: readonly Credential[] = readCredentials(),
  options: AppOptions = {},
): express.Express {
  const app = express();
  app.disable("x-powered-by");
  // One spelling per route. Tenant isolation does not depend on this: it is enforced in SQL.
  app.set("case sensitive routing", true);
  app.set("strict routing", true);
  if (options.trustProxy !== undefined) app.set("trust proxy", options.trustProxy);
  const loginThrottle = createLoginThrottle(options.loginThrottle ?? defaultLoginThrottle);
  const addressThrottle = createLoginThrottle(addressLoginThrottle);
  const readinessTimeoutMs = options.readinessTimeoutMs ?? 2_000;

  app.use((request, response, next) => {
    response.locals.requestId = randomUUID();
    response.set({
      "X-Request-Id": response.locals.requestId,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
      ...(request.secure ? { "Strict-Transport-Security": "max-age=31536000" } : {}),
    });
    next();
  });

  app.get("/health", (_request: express.Request, response: express.Response) => response.json({ status: "ok" }));
  app.get("/ready", async (_request: express.Request, response: express.Response) => {
    const answers = async (check: Promise<unknown>, label: string) => {
      try {
        await withTimeout(check, readinessTimeoutMs, label);
        return "ok";
      } catch {
        return "unavailable";
      }
    };
    const [databaseState, queueState] = await Promise.all([
      answers(database.query("SELECT 1"), "PostgreSQL"),
      // A round trip, not waitUntilReady: that stays resolved after a connection is later lost.
      answers(queue.client.then((client) => client.info()), "Redis"),
    ]);
    const ready = databaseState === "ok" && queueState === "ok";
    response.status(ready ? 200 : 503)
      .json({ status: ready ? "ready" : "not_ready", database: databaseState, queue: queueState });
  });

  app.post("/auth/login", express.json({ limit: "10kb" }), async (request: express.Request, response: express.Response) => {
    const loginSchema = z.object({
      username: z.string().min(1).max(100),
      password: z.string().min(1).max(1000),
    });
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "INVALID_REQUEST_BODY", details: parsed.error.issues });
      return;
    }
    const { username, password } = parsed.data;
    const throttleKey = loginThrottleKey(request.ip, username);
    const address = request.ip ?? "unknown";
    const retryAfterMs = Math.max(loginThrottle.retryAfterMs(throttleKey), addressThrottle.retryAfterMs(address));
    if (retryAfterMs > 0) {
      response.setHeader("Retry-After", String(Math.ceil(retryAfterMs / 1000)));
      response.status(429).json({ error: "TOO_MANY_LOGIN_ATTEMPTS" });
      return;
    }
    // Counted before the slow check and forgiven on success, so parallel guesses cannot slip past.
    loginThrottle.recordFailure(throttleKey);
    addressThrottle.recordFailure(address);
    const userResult = await database.query<{
      id: string;
      username: string;
      password_hash: string;
      roles: string[];
      homeEnvironmentId: string | null;
    }>(
      "SELECT id, username, password_hash, roles, home_environment_id AS \"homeEnvironmentId\" FROM web_users WHERE LOWER(username) = LOWER($1)",
      [username],
    );
    const user = userResult.rows[0];
    const valid = await (user ? verifyPassword(password, user.password_hash) : verifyAbsentUserPassword(password));
    const actor = { id: user?.id ?? null, address: request.ip, requestId: response.locals.requestId };
    const tenant = user ? await homeTenant(database, user) : null;
    if (!user || !valid) {
      await recordAudit(database, tenant, actor, { action: "SIGN_IN_FAILED" });
      response.status(401).json({ error: "INVALID_CREDENTIALS" });
      return;
    }
    loginThrottle.reset(throttleKey);
    addressThrottle.forgive(address);

    // Expired sessions are never valid again; prune them whenever a new one is created.
    await database.query("DELETE FROM web_sessions WHERE expires_at <= NOW()");
    const sessionId = randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + sessionMaxAgeMs);
    await withTransaction(database, async (transaction) => {
      await transaction.query(
        "INSERT INTO web_sessions (id, user_id, expires_at) VALUES ($1, $2, $3)",
        [sessionTokenHash(sessionId), user.id, expiresAt],
      );
      await recordAudit(transaction, tenant, actor, { action: "SIGN_IN" });
    });
    // Secure in production, and whenever this request itself arrived over HTTPS.
    response.cookie("agentflow_session", sessionId, sessionCookieOptions(process.env.NODE_ENV === "production" || request.secure));
    response.json({
      user: {
        id: user.id,
        username: user.username,
        roles: user.roles,
      },
    });
  });

  app.post("/auth/logout", async (request: express.Request, response: express.Response) => {
    const cookies = parseCookies(request.header("cookie"));
    const sessionId = cookies["agentflow_session"];
    if (sessionId) {
      const ended = await database.query<{ id: string; homeEnvironmentId: string | null }>(
        `DELETE FROM web_sessions s USING web_users u WHERE s.id = $1 AND u.id = s.user_id
         RETURNING u.id, u.home_environment_id AS "homeEnvironmentId"`, [sessionTokenHash(sessionId)]);
      const user = ended.rows[0];
      if (user) {
        await recordAudit(database, await homeTenant(database, user),
          { id: user.id, address: request.ip, requestId: response.locals.requestId }, { action: "SIGN_OUT" });
      }
    }
    response.clearCookie("agentflow_session", { path: "/" });
    response.json({ status: "ok" });
  });

  // Creates an account for someone who has none. The invitation is what permits it, so this is not
  // open sign-up. Someone with a login accepts at /invitations/accept instead.
  app.post("/auth/accept-invitation", express.json({ limit: "10kb" }), async (request, response) => {
    const address = request.ip ?? "unknown";
    const retryAfterMs = addressThrottle.retryAfterMs(address);
    if (retryAfterMs > 0) {
      response.setHeader("Retry-After", String(Math.ceil(retryAfterMs / 1000)));
      response.status(429).json({ error: "TOO_MANY_LOGIN_ATTEMPTS" });
      return;
    }
    const { token, username, password } = createAccountSchema.parse(request.body);
    addressThrottle.recordFailure(address);
    await assertInvitationOpen(database, token); // before hashing, which is expensive
    const id = `user:${randomUUID()}`;
    const passwordHash = await hashPassword(password);
    const { member, tenant } = await acceptInvitation(
      database, token, { id, name: username, address: request.ip, requestId: response.locals.requestId },
      async (transaction, { environmentId }) => {
        const created = await transaction.query(
          `INSERT INTO web_users (id, username, password_hash, roles, home_environment_id) VALUES ($1, $2, $3, '{}', $4)
           ON CONFLICT DO NOTHING`, [id, username, passwordHash, environmentId]);
        if (created.rowCount === 0) throw new ConflictError("This username is taken");
      });
    addressThrottle.forgive(address);
    response.status(201).json({ user: { id, username }, member, ...tenant });
  });

  app.use(authenticationMiddleware(database, credentials));
  // Where the request acts: for an API key, its environment; for anyone else the one they ask for with
  // this header, or by default the one that invited them, or their personal one. A personal one never
  // changes, so one lookup per principal is enough; only principals that can sign in reach this, so
  // the map stays small. A failed lookup is not kept. A membership is read every time.
  const tenants = new Map<string, Promise<TenantScope>>();
  function personalTenantOf(id: string): Promise<TenantScope> {
    let tenant = tenants.get(id);
    if (!tenant) {
      tenant = personalTenant(database, id);
      tenants.set(id, tenant);
      tenant.catch(() => tenants.delete(id));
    }
    return tenant;
  }
  app.use(async (request, response, next) => {
    const principal = principalOf(response);
    const asked = z.string().uuid().toLowerCase().optional().parse(request.header("x-agentflow-environment"));
    const own = principal.tenant ?? (principal.homeEnvironmentId ? undefined : await personalTenantOf(principal.id));
    response.locals.tenant = own;
    const target = asked ?? own?.environmentId ?? principal.homeEnvironmentId!;
    if (target === own?.environmentId) return next();
    const membership = principal.tenant ? null : await membershipIn(database, principal.id, target);
    if (membership) {
      response.locals.tenant = membership.tenant;
      // Only what the membership grants: a person's own roles do not count in someone else's organisation.
      response.locals.principal = {
        ...principal, tenant: membership.tenant, scopes: membership.grant.scopes, roles: [...membership.grant.reviewerRoles],
      } satisfies AuthenticatedPrincipal;
    }
    response.locals.wrongEnvironment = !membership && asked !== undefined;
    next();
  });
  if (options.requestsPerMinute !== undefined) {
    const waitFor = createRateLimiter(options.requestsPerMinute);
    app.use((_request, response, next) => {
      const waitMs = waitFor(callerOf(response));
      if (waitMs === 0) return next();
      response.setHeader("Retry-After", String(Math.ceil(waitMs / 1000)));
      response.status(429).json({ error: "RATE_LIMITED", message: "Too many requests; try again shortly" });
    });
  }

  // After the limiter, so guessing ids is limited too.
  app.use((_request, response, next) => {
    if (!response.locals.wrongEnvironment) return next();
    response.status(404).json({ error: "NOT_FOUND", message: "Environment not found" });
  });

  const denialReported = createRateLimiter(1);
  /** Answers 403, and records it once a minute per caller and route. */
  async function deny(request: express.Request, response: express.Response, required: string, reason: { message?: string; detail?: Record<string, unknown> } = {}) {
    const route = `${request.method} ${(request.route as { path: string }).path}`;
    const actor = actorOf(request, response);
    if (denialReported(`${callerOf(response)} ${actor.id} ${route}`) === 0) {
      await recordAudit(database, tenantOf(response) ?? null, actor, { action: "ACCESS_DENIED", target: route, detail: { required, ...reason.detail } });
    }
    response.status(403).json({ error: "FORBIDDEN", message: reason.message ?? `This needs ${required}` });
  }
  const requires = (scope: ApiScope): express.RequestHandler => async (request, response, next) => {
    if (principalOf(response).scopes.includes(scope)) return next();
    await deny(request, response, scope);
  };

  // After authentication, so anonymous callers cannot make the API parse large bodies.
  app.use(express.json({ limit: "1mb" }));
  app.get("/me", (_request, response) => {
    const principal = principalOf(response);
    response.json({
      id: principal.id,
      roles: principal.roles,
      scopes: principal.scopes,
      ...(principal.username ? { username: principal.username } : {}),
    });
  });
  // Advisory worker/provider readiness for the operations UI; never used to gate execution.
  app.get("/runtime/providers", async (_request: express.Request, response: express.Response) => {
    response.json(await listAvailableProviders(database));
  });

  app.get("/reference-corpora/cloud-comparison-v1", (_request, response) => {
    response.json(cloudComparisonCorpusManifest);
  });

  app.post("/reference-workflows/cloud-comparison", requires("workflows:write"), async (request, response) => {
    const setup = cloudComparisonSetupSchema.parse(request.body ?? {});
    const result = await ensureCloudComparisonWorkflow(database, setup, { ...tenantOf(response), ownerId: response.locals.principal.id });
    response.status(result.created ? 201 : 200).json(result);
  });

  app.post("/workflows", requires("workflows:write"), async (request: express.Request, response: express.Response) => {
    const body = createWorkflowSchema.parse(request.body);
    const workflow = await createWorkflow(database, tenantOf(response), { ...body, ownerId: response.locals.principal.id });
    response.status(201).json(workflow);
  });

  app.get("/workflows", requires("runs:read"), async (_request: express.Request, response: express.Response) => {
    response.json(await listWorkflows(database, tenantOf(response)));
  });

  app.get("/workflows/:id", requires("runs:read"), async (request: express.Request, response: express.Response) => {
    const workflowId = z.string().uuid().parse(request.params.id);
    response.json(await getWorkflow(database, tenantOf(response), workflowId));
  });

  app.post("/workflows/:id/versions", requires("workflows:write"), async (request: express.Request, response: express.Response) => {
    const workflowId = z.string().uuid().parse(request.params.id);
    const body = createWorkflowVersionSchema.parse(request.body);
    const version = await createWorkflowVersion(
      database,
      tenantOf(response),
      workflowId,
      body.version,
      body.definition,
    );
    response.status(201).json(version);
  });

  app.post("/runs", requires("runs:write"), async (request: express.Request, response: express.Response) => {
    const body = createRunSchema.parse(request.body);
    const run = await createRun(database, tenantOf(response), {
      ...body,
      startedBy: principalOf(response).id,
      // Prevent global creation-key collisions or cross-owner replay. API keys and members share their
      // environment's creation keys, so a request repeated after a rotation still finds its run.
      ...(body.creationKey === undefined ? {} : {
        creationKey: createHash("sha256").update(JSON.stringify([principalOf(response).tenant?.environmentId ?? principalOf(response).id, body.creationKey])).digest("hex"),
      }),
    }, { modelPrices: options.modelPrices ?? {}, limits: options.runLimits ?? {} });
    response.status(201).json(run);
  });

  app.get("/runs", requires("runs:read"), async (request: express.Request, response: express.Response) => {
    const query = z.object({
      limit: z.coerce.number().int().min(1).max(100).default(50),
      offset: z.coerce.number().int().min(0).default(0),
      // `nextCursor` of the previous page.
      cursor: z.string().regex(runCursorPattern).optional(),
      // Comma-separated public statuses, e.g. status=RUNNING,WAITING_APPROVAL.
      status: z.string().regex(/^[A-Z_]+(,[A-Z_]+)*$/).optional(),
      workflowId: z.string().uuid().optional(),
      from: z.coerce.date().optional(),
      to: z.coerce.date().optional(),
    }).parse(request.query);
    response.json(await listRuns(database, tenantOf(response), {
      limit: query.limit,
      offset: query.offset,
      ...(query.cursor ? { cursor: query.cursor } : {}),
      ...(query.status ? { statuses: query.status.split(",") } : {}),
      ...(query.workflowId ? { workflowId: query.workflowId } : {}),
      ...(query.from ? { createdFrom: query.from } : {}),
      ...(query.to ? { createdTo: query.to } : {}),
    }));
  });

  app.get("/runs/:id", requires("runs:read"), async (request: express.Request, response: express.Response) => {
    const runId = z.string().uuid().parse(request.params.id);
    response.json(await getRun(database, tenantOf(response), runId));
  });

  app.get("/runs/:id/report.pdf", requires("runs:read"), async (request: express.Request, response: express.Response) => {
    const runId = z.string().uuid().parse(request.params.id);
    const run = await getRun(database, tenantOf(response), runId);
    if (!hasReport(run.steps)) {
      response.status(404).json({ error: "REPORT_NOT_FOUND" });
      return;
    }
    const render = options.reportPdf ?? playwrightReportRenderer(undefined);
    let pdf: Buffer;
    try {
      pdf = await render({ runId, cookie: request.header("cookie"), authorization: request.header("authorization"), environmentId: tenantOf(response).environmentId });
    } catch (error) {
      if (!(error instanceof PdfRendererUnavailableError)) throw error;
      response.status(503).json({ error: "PDF_RENDERER_UNAVAILABLE", message: error.message });
      return;
    }
    response.setHeader("Content-Type", "application/pdf");
    response.setHeader("Content-Disposition", `attachment; filename="agentflow-report-${runId}.pdf"`);
    response.setHeader("Cache-Control", "no-store");
    response.send(pdf);
  });

  app.get("/runs/:id/history", requires("runs:read"), async (request: express.Request, response: express.Response) => {
    const runId = z.string().uuid().parse(request.params.id);
    response.json({ events: await getRunHistory(database, tenantOf(response), runId) });
  });

  app.get("/runs/:id/attempts", requires("runs:read"), async (request: express.Request, response: express.Response) => {
    const runId = z.string().uuid().parse(request.params.id);
    response.json({ attempts: await getRunAttempts(database, tenantOf(response), runId) });
  });

  app.get("/runs/:id/approvals", requires("runs:read"), async (request: express.Request, response: express.Response) => {
    const runId = z.string().uuid().parse(request.params.id);
    response.json({ approvals: await getRunApprovals(database, tenantOf(response), runId, principalOf(response).id) });
  });

  app.get("/runs/:id/tool-executions", requires("runs:read"), async (request: express.Request, response: express.Response) => {
    const runId = z.string().uuid().parse(request.params.id);
    response.json({ executions: await getRunToolExecutions(database, tenantOf(response), runId) });
  });

  app.get("/runs/:id/harness-operations", requires("runs:read"), async (request: express.Request, response: express.Response) => {
    const runId = z.string().uuid().parse(request.params.id);
    response.json({ operations: await getRunHarnessOperations(database, tenantOf(response), runId) });
  });

  app.get("/runs/:id/usage", requires("runs:read"), async (request: express.Request, response: express.Response) => {
    const runId = z.string().uuid().parse(request.params.id);
    const usage = await getRunUsage(database, tenantOf(response), runId);
    const replays = await getRunReplays(database, tenantOf(response), runId);
    const cache = await getRunCacheLookups(database, tenantOf(response), runId);
    const budget = await getRunBudget(database, tenantOf(response), runId);
    response.json({ usage, replays, summary: { ...summarizeRunUsage(usage, replays, cache), budget } });
  });

  // Read-only: only the operator of the installation changes limits (`pnpm limits`).
  app.get("/limits", requires("runs:read"), async (_request, response) => {
    const { limits, separateApprovers, inUse } = await getEnvironmentLimits(database, tenantOf(response), options.runLimits ?? {});
    response.json({
      limits: { ...limits, maxTokensPerRun: options.runLimits?.maxTokens ?? null, requestsPerMinute: options.requestsPerMinute ?? null },
      separateApprovers,
      inUse,
    });
  });

  // Environment-wide usage by UTC day; reporting only, read from persisted usage_records and replays.
  app.get("/usage", requires("runs:read"), async (request: express.Request, response: express.Response) => {
    const day = 86_400_000;
    const query = z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() }).parse(request.query);
    const to = query.to ?? new Date();
    const from = query.from ?? new Date(to.getTime() - 30 * day);
    if (from >= to || to.getTime() - from.getTime() > 92 * day) {
      response.status(400).json({ error: "VALIDATION_ERROR", message: "from must precede to by at most 92 days" });
      return;
    }
    response.json(await getOwnerUsageSeries(database, tenantOf(response), { from, to }));
  });

  app.get("/runs/:id/sources", requires("runs:read"), async (request: express.Request, response: express.Response) => {
    const runId = z.string().uuid().parse(request.params.id);
    response.json({ sources: await getRunSources(database, tenantOf(response), runId) });
  });

  app.post("/tool-executions/:id/reconcile", requires("effects:reconcile"), async (request: express.Request, response: express.Response) => {
    const toolExecutionId = z.string().uuid().parse(request.params.id);
    const body = reconciliationDecisionSchema.parse(request.body);
    response.json(await reconcileToolExecution(
      database, tenantOf(response), toolExecutionId, body, (response.locals.principal as AuthenticatedPrincipal).id,
    ));
  });

  app.get("/approvals", requires("runs:read"), async (request: express.Request, response: express.Response) => {
    const query = z.object({ runId: z.string().uuid().optional() }).parse(request.query);
    const principal = response.locals.principal as AuthenticatedPrincipal;
    const approvals = await listPendingApprovals(database, tenantOf(response), {
      roles: principal.roles,
      viewerId: principal.id,
      ...(query.runId === undefined ? {} : { runId: query.runId }),
    });
    response.json({ approvals });
  });

  app.post("/approvals/:id/decisions", requires("approvals:decide"), async (request: express.Request, response: express.Response) => {
    const approvalId = z.string().uuid().parse(request.params.id);
    const body = approvalDecisionSchema.parse(request.body);
    const principal = response.locals.principal as AuthenticatedPrincipal;
    const role = await getApprovalReviewerRole(database, tenantOf(response), approvalId);
    if (!principal.roles.includes(role)) return deny(request, response, `reviewer role ${role}`);
    const reviewer = { id: principal.id, role };
    let decided;
    try {
      decided = await decideApproval(database, tenantOf(response), approvalId, body, reviewer);
    } catch (error) {
      if (!(error instanceof ForbiddenError)) throw error;
      return deny(request, response, "someone other than who started the run", { message: error.message, detail: { approvalId } });
    }
    response.json(decided);
  });

  for (const command of ["pause", "resume", "cancel"] as const) {
    app.post(`/runs/:id/${command}`, requires("runs:write"), async (request: express.Request, response: express.Response) => {
      const runId = z.string().uuid().parse(request.params.id);
      response.json(await controlRun(database, tenantOf(response), runId, command));
    });
  }

  app.get("/api-keys", requires("keys:manage"), async (_request, response) => {
    response.json({ keys: await listApiKeys(database, tenantOf(response)) });
  });

  app.post("/api-keys", requires("keys:manage"), async (request, response) => {
    const { expiresAt, ...key } = createApiKeySchema.parse(request.body);
    response.status(201).json(await createApiKey(
      database, tenantOf(response), actorOf(request, response), grantOf(response), { ...key, expiresAt: expiresAt ?? null },
    ));
  });

  app.post("/api-keys/:id/rotate", requires("keys:manage"), async (request, response) => {
    const { overlapMs } = rotateApiKeySchema.parse(request.body ?? {});
    response.status(201).json(await rotateApiKey(
      database, tenantOf(response), actorOf(request, response), grantOf(response), apiKeyId.parse(request.params.id), overlapMs,
    ));
  });

  app.delete("/api-keys/:id", requires("keys:manage"), async (request, response) => {
    response.json(await revokeApiKey(database, tenantOf(response), actorOf(request, response), apiKeyId.parse(request.params.id)));
  });

  app.get("/organizations", async (_request, response) => {
    const { id, homeEnvironmentId } = principalOf(response);
    if (id.startsWith("key:")) throw new ForbiddenError("An API key belongs to one environment");
    response.json({
      organizations: await listOrganizations(database, id, { personal: homeEnvironmentId === undefined }),
      current: tenantOf(response) ?? null,
    });
  });

  app.get("/members", requires("members:manage"), async (_request, response) => {
    response.json({ members: await listMembers(database, tenantOf(response)) });
  });

  app.patch("/members/:id", requires("members:manage"), async (request, response) => {
    const memberId = z.string().uuid().parse(request.params.id);
    const body = changeMemberSchema.parse(request.body);
    response.json(await changeMember(database, tenantOf(response), actorOf(request, response), grantOf(response), memberId, body));
  });

  app.delete("/members/:id", requires("members:manage"), async (request, response) => {
    const memberId = z.string().uuid().parse(request.params.id);
    const { revokeKeys } = z.object({ revokeKeys: z.enum(["true", "false"]).default("false") }).parse(request.query);
    response.json(await removeMember(
      database, tenantOf(response), actorOf(request, response), grantOf(response), memberId, { revokeKeys: revokeKeys === "true" }));
  });

  app.get("/invitations", requires("members:manage"), async (_request, response) => {
    response.json({ invitations: await listInvitations(database, tenantOf(response)) });
  });

  app.post("/invitations", requires("members:manage"), async (request, response) => {
    const body = createInvitationSchema.parse(request.body);
    response.status(201).json(await createInvitation(database, tenantOf(response), actorOf(request, response), grantOf(response), body));
  });

  // For someone who can already sign in. Their membership adds to what they have; it moves nothing.
  app.post("/invitations/accept", async (request, response) => {
    const principal = principalOf(response);
    if (principal.id.startsWith("key:")) throw new ForbiddenError("Only a person can accept an invitation");
    const { token } = acceptInvitationSchema.parse(request.body);
    const { member, tenant } = await acceptInvitation(
      database, token, { ...actorOf(request, response), name: principal.username ?? principal.id });
    response.json({ member, ...tenant });
  });

  app.delete("/invitations/:id", requires("members:manage"), async (request, response) => {
    await revokeInvitation(database, tenantOf(response), actorOf(request, response), z.string().uuid().parse(request.params.id));
    response.json({ status: "ok" });
  });

  app.get("/audit-log", requires("audit:read"), async (request, response) => {
    const query = z.object({
      limit: z.coerce.number().int().min(1).max(100).default(50),
      cursor: z.string().regex(/^\d{1,18}$/).optional(),
    }).parse(request.query);
    response.json(await listAuditLog(database, tenantOf(response), {
      limit: query.limit, ...(query.cursor ? { cursor: query.cursor } : {}),
    }));
  });

  app.use(
    (error: unknown, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
      if (error instanceof z.ZodError) {
        response.status(400).json({ error: "VALIDATION_ERROR", details: error.issues });
        return;
      }
      if (error instanceof ForbiddenError) {
        response.status(403).json({ error: "FORBIDDEN", message: error.message });
        return;
      }
      if (error instanceof NotFoundError) {
        response.status(404).json({ error: "NOT_FOUND", message: error.message });
        return;
      }
      if (error instanceof QuotaExceededError) {
      response.status(429).json({ error: "QUOTA_EXCEEDED", message: error.message });
      return;
    }
    if (error instanceof OverloadedError) {
      response.setHeader("Retry-After", "5");
      response.status(503).json({ error: "OVERLOADED", message: error.message });
      return;
    }
    if (error instanceof ConflictError) {
        response.status(409).json({ error: "CONFLICT", message: error.message });
        return;
      }
      // Body-parser rejections (malformed JSON, oversized payloads) carry a 4xx status.
      const clientError = error as { status?: unknown; type?: unknown };
      if (typeof clientError.status === "number" && clientError.status >= 400 && clientError.status < 500) {
        response.status(clientError.status).json({
          error: clientError.status === 413 ? "PAYLOAD_TOO_LARGE" : "INVALID_REQUEST_BODY",
          ...(typeof clientError.type === "string" ? { message: clientError.type } : {}),
        });
        return;
      }
      if (isTransientInfrastructureError(error)) {
        console.error("Request failed: PostgreSQL unavailable", { requestId: response.locals.requestId, error });
        response.setHeader("Retry-After", "5");
        response.status(503).json({ error: "UNAVAILABLE", requestId: response.locals.requestId });
        return;
      }
      const databaseError = error as { code?: string; constraint?: string };
      if (databaseError.code === "23505") {
        response.status(409).json({
          error: "CONFLICT",
          message: "A resource with the same immutable identity already exists",
          constraint: databaseError.constraint,
        });
        return;
      }
      console.error("Request failed", { requestId: response.locals.requestId, error });
      response.status(500).json({ error: "INTERNAL_ERROR", requestId: response.locals.requestId });
    },
  );

  return app;
}
