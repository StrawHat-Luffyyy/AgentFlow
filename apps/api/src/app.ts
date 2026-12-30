import { createHash, randomUUID } from "node:crypto";
import { accountRoutes, type AccountFeatures } from "./account-routes.js";
import {
  addressLoginThrottle,
  authenticationMiddleware,
  createLoginThrottle,
  hashPassword,
  defaultLoginThrottle,
  loginThrottleKey,
  parseCookies,
  readCredentials,
  sessionTokenHash,
  startSession,
  verifyAbsentUserPassword,
  verifyPassword,
  type AuthenticatedPrincipal,
  type Credential,
  type LoginThrottleOptions,
} from "./auth.js";
import { OverloadedError, createRateLimiter, withTimeout } from "./limiter.js";
import type { Database } from "@agentflow/db";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  QuotaExceededError,
  createRun,
  createWorkflow,
  createWorkflowVersion,
  isTransientInfrastructureError,
  decideApproval,
  controlRun,
  acceptInvitation,
  assertInvitationOpen,
  assertNameFree,
  changeMember,
  changeWebhookEndpoint,
  claimRemoteStep,
  completeRemoteStep,
  createApiKey,
  createWebhookEndpoint,
  deleteWebhookEndpoint,
  createInvitation,
  failRemoteStep,
  findAccount,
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
  listWebhookDeliveries,
  listWebhookEndpoints,
  redeliverWebhook,
  rotateWebhookSecret,
  testWebhookEndpoint,
  listAvailableProviders,
  getEnvironmentLimits,
  heartbeatRemoteStep,
  homeTenant,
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
  operations,
  unknownFields,
  type Operation,
  type OperationInput,
  type OperationName,
} from "@agentflow/shared/contract";
import {
  createAccountSchema,
  type ApiScope,
  type ModelPriceTable,
} from "@agentflow/shared";
import { PluginRegistry } from "@agentflow/plugins";
import type { Queue } from "bullmq";
import { openApiDocument } from "./openapi.js";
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
  /** Sign-up, email and sign-in through a provider; each is off unless given. */
  accounts?: AccountFeatures;
  /** What webhook secrets are derived from (AGENTFLOW_WEBHOOK_KEY). Without it no endpoint can be created. */
  webhookKey?: string;
  /** What may be used in a workflow besides the built-in handlers. The workers must have the same. */
  plugins?: PluginRegistry;
}

/** The tenant every data-access call below must be given. Behind `requires`, there always is one. */
function tenantOf(response: express.Response): TenantScope {
  return response.locals.tenant as TenantScope;
}

/** Whom to count a request against. An account that belongs to no organisation counts for itself. */
const callerOf = (response: express.Response) =>
  (response.locals.tenant as TenantScope | undefined)?.environmentId ?? principalOf(response).id;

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
  const accounts = accountRoutes(database, options.accounts ?? {}, options.loginThrottle ?? defaultLoginThrottle);
  const plugins = options.plugins ?? new PluginRegistry();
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
    const user = await findAccount(database, username);
    const valid = await (user?.passwordHash ? verifyPassword(password, user.passwordHash) : verifyAbsentUserPassword(password));
    const actor = { id: user?.id ?? null, address: request.ip, requestId: response.locals.requestId };
    const tenant = user ? await homeTenant(database, user) : null;
    if (!user || !valid) {
      await recordAudit(database, tenant, actor, { action: "SIGN_IN_FAILED" });
      response.status(401).json({ error: "INVALID_CREDENTIALS" });
      return;
    }
    loginThrottle.reset(throttleKey);
    addressThrottle.forgive(address);

    await startSession(database, user, tenant, actor, "password", request, response);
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
        await assertNameFree(transaction, username);
        const created = await transaction.query(
          `INSERT INTO web_users (id, username, password_hash, roles, home_environment_id) VALUES ($1, $2, $3, '{}', $4)
           ON CONFLICT DO NOTHING`, [id, username, passwordHash, environmentId]);
        if (created.rowCount === 0) throw new ConflictError("This username is taken");
      });
    addressThrottle.forgive(address);
    response.status(201).json({ user: { id, username }, member, ...tenant });
  });

  accounts.open(app);

  // Says what the source already does, so it needs no credential.
  const openApi = openApiDocument();
  app.get("/v1/openapi.json", (_request, response) => { response.json(openApi); });

  app.use(authenticationMiddleware(database, credentials));
  // Where the request acts: for an API key, its environment; for anyone else the one they ask for with
  // this header, or by default the one that invited them, or their personal one. A personal one never
  // changes, so one lookup per principal is enough; only principals that can sign in reach this. A failed lookup is not kept. A membership is read every time.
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
  /**
   * Serves an operation of the contract at its /v1 path, and at the older path without the prefix, which
   * stays for one minor release after /v1 ships. The older one still ignores fields it does not know.
   */
  function serve<Name extends OperationName>(
    name: Name, handler: (input: OperationInput<Name>, request: express.Request, response: express.Response) => unknown,
  ): void {
    const { method, path, scope, peopleOnly, id = z.string().uuid(), query, body, status }: Operation = operations[name];
    const nothing = z.object({});
    for (const prefix of ["/v1", ""]) {
      const parse = (schema: z.ZodType, given: unknown) => {
        const parsed = schema.parse(given);
        // Schemas that reshape what they are given refuse unknown fields themselves.
        const unknown = prefix && schema instanceof z.ZodObject ? unknownFields(given, parsed) : [];
        if (unknown.length > 0) throw new z.ZodError(unknown);
        return parsed;
      };
      app[method](prefix + path.replace("{id}", ":id"), ...(scope ? [requires(scope)] : []), async (request: express.Request, response: express.Response) => {
        if (peopleOnly && principalOf(response).id.startsWith("key:")) throw new ForbiddenError("This is for people, not for API keys");
        const input = {
          id: path.includes("{id}") ? id.parse(request.params.id) : "",
          query: query || prefix ? parse(query ?? nothing, request.query) : undefined,
          body: body || prefix ? parse(body ?? nothing, request.body ?? {}) : undefined,
        } as OperationInput<Name>;
        const answer = await handler(input, request, response);
        if (!response.headersSent) response.status(status ?? 200).json(answer);
      });
    }
  }

  serve("getCaller", (_input, _request, response) => {
    const principal = principalOf(response);
    return {
      id: principal.id,
      roles: principal.roles,
      scopes: principal.scopes,
      ...(principal.username ? { username: principal.username } : {}),
    };
  });
  accounts.own(app);
  // Advisory worker/provider readiness for the operations UI; never used to gate execution.
  app.get("/runtime/providers", async (_request: express.Request, response: express.Response) => {
    response.json(await listAvailableProviders(database));
  });

  for (const { name, corpus, ensure } of plugins.references) {
    if (corpus) {
      app.get(`/reference-corpora/${corpus.name}`, (_request, response) => {
        response.json(corpus.manifest);
      });
    }
    app.post(`/reference-workflows/${name}`, requires("workflows:write"), async (request, response) => {
      const result = await ensure(database, request.body ?? {}, { ...tenantOf(response), ownerId: response.locals.principal.id });
      response.status(result.created ? 201 : 200).json(result);
    });
  }

  // Part of the reference workflow, not of the contract.
  app.get("/runs/:id/sources", requires("runs:read"), async (request: express.Request, response: express.Response) => {
    const runId = z.string().uuid().parse(request.params.id);
    response.json({ sources: await getRunSources(database, tenantOf(response), runId) });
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

  serve("createWorkflow", ({ body }, _request, response) =>
    createWorkflow(database, tenantOf(response), { ...body, ownerId: principalOf(response).id }));
  serve("listWorkflows", (_input, _request, response) => listWorkflows(database, tenantOf(response)));
  serve("getWorkflow", ({ id }, _request, response) => getWorkflow(database, tenantOf(response), id));
  serve("createWorkflowVersion", ({ id, body }, _request, response) => {
    plugins.assertSupported(body.definition);
    return createWorkflowVersion(database, tenantOf(response), id, body.version, body.definition);
  });

  serve("createRun", ({ body }, _request, response) => createRun(database, tenantOf(response), {
    ...body,
    startedBy: principalOf(response).id,
    // Prevent global creation-key collisions or cross-owner replay. API keys and members share their
    // environment's creation keys, so a request repeated after a rotation still finds its run.
    ...(body.creationKey === undefined ? {} : {
      creationKey: createHash("sha256").update(JSON.stringify([principalOf(response).tenant?.environmentId ?? principalOf(response).id, body.creationKey])).digest("hex"),
    }),
  }, { modelPrices: options.modelPrices ?? {}, limits: options.runLimits ?? {} }));

  serve("listRuns", ({ query }, _request, response) => listRuns(database, tenantOf(response), {
    limit: query.limit,
    offset: query.offset,
    ...(query.cursor ? { cursor: query.cursor } : {}),
    ...(query.status ? { statuses: query.status.split(",") } : {}),
    ...(query.workflowId ? { workflowId: query.workflowId } : {}),
    ...(query.from ? { createdFrom: query.from } : {}),
    ...(query.to ? { createdTo: query.to } : {}),
  }));

  serve("getRun", ({ id }, _request, response) => getRun(database, tenantOf(response), id));
  serve("pauseRun", ({ id }, _request, response) => controlRun(database, tenantOf(response), id, "pause"));
  serve("resumeRun", ({ id }, _request, response) => controlRun(database, tenantOf(response), id, "resume"));
  serve("cancelRun", ({ id }, _request, response) => controlRun(database, tenantOf(response), id, "cancel"));

  serve("listRunEvents", async ({ id }, _request, response) => ({ events: await getRunHistory(database, tenantOf(response), id) }));
  serve("listRunAttempts", async ({ id }, _request, response) => ({ attempts: await getRunAttempts(database, tenantOf(response), id) }));
  serve("listRunApprovals", async ({ id }, _request, response) =>
    ({ approvals: await getRunApprovals(database, tenantOf(response), id, principalOf(response).id) }));
  serve("listRunToolExecutions", async ({ id }, _request, response) =>
    ({ executions: await getRunToolExecutions(database, tenantOf(response), id) }));
  serve("listRunHarnessOperations", async ({ id }, _request, response) =>
    ({ operations: await getRunHarnessOperations(database, tenantOf(response), id) }));

  serve("getRunUsage", async ({ id }, _request, response) => {
    const usage = await getRunUsage(database, tenantOf(response), id);
    const replays = await getRunReplays(database, tenantOf(response), id);
    const cache = await getRunCacheLookups(database, tenantOf(response), id);
    const budget = await getRunBudget(database, tenantOf(response), id);
    return { usage, replays, summary: { ...summarizeRunUsage(usage, replays, cache), budget } };
  });

  // Read-only: only the operator of the installation changes limits (`pnpm limits`).
  serve("getLimits", async (_input, _request, response) => {
    const { limits, separateApprovers, inUse } = await getEnvironmentLimits(database, tenantOf(response), options.runLimits ?? {});
    return {
      limits: { ...limits, maxTokensPerRun: options.runLimits?.maxTokens ?? null, requestsPerMinute: options.requestsPerMinute ?? null },
      separateApprovers,
      inUse,
    };
  });

  // Environment-wide usage by UTC day; reporting only, read from persisted usage_records and replays.
  serve("getUsage", ({ query }, _request, response) => {
    const day = 86_400_000;
    const to = query.to ?? new Date();
    const from = query.from ?? new Date(to.getTime() - 30 * day);
    if (from >= to || to.getTime() - from.getTime() > 92 * day) {
      response.status(400).json({ error: "VALIDATION_ERROR", message: "from must precede to by at most 92 days" });
      return;
    }
    return getOwnerUsageSeries(database, tenantOf(response), { from, to });
  });

  serve("reconcileToolExecution", ({ id, body }, _request, response) =>
    reconcileToolExecution(database, tenantOf(response), id, body, principalOf(response).id));

  // The remote worker protocol. PostgreSQL decides every claim; these steps are never in the queue.
  serve("claimStep", async ({ body }, _request, response) => ({
    step: await claimRemoteStep(database, tenantOf(response), principalOf(response).id, body, options.runLimits ?? {}),
  }));
  serve("heartbeatStep", ({ id, body }, _request, response) =>
    heartbeatRemoteStep(database, tenantOf(response), principalOf(response).id, id, body.leaseMs));
  serve("completeStep", ({ id, body }, _request, response) =>
    completeRemoteStep(database, tenantOf(response), principalOf(response).id, id, body.output));
  serve("failStep", ({ id, body }, _request, response) =>
    failRemoteStep(database, tenantOf(response), principalOf(response).id, id, body));

  serve("listPendingApprovals", async ({ query }, _request, response) => {
    const principal = principalOf(response);
    return {
      approvals: await listPendingApprovals(database, tenantOf(response), {
        roles: principal.roles,
        viewerId: principal.id,
        ...(query.runId === undefined ? {} : { runId: query.runId }),
      }),
    };
  });

  serve("decideApproval", async ({ id, body }, request, response) => {
    const principal = principalOf(response);
    const role = await getApprovalReviewerRole(database, tenantOf(response), id);
    if (!principal.roles.includes(role)) return deny(request, response, `reviewer role ${role}`);
    try {
      return await decideApproval(database, tenantOf(response), id, body, { id: principal.id, role });
    } catch (error) {
      if (!(error instanceof ForbiddenError)) throw error;
      return deny(request, response, "someone other than who started the run", { message: error.message, detail: { approvalId: id } });
    }
  });

  serve("listApiKeys", async (_input, _request, response) => ({ keys: await listApiKeys(database, tenantOf(response)) }));
  serve("createApiKey", ({ body: { expiresAt, ...key } }, request, response) => createApiKey(
    database, tenantOf(response), actorOf(request, response), grantOf(response), { ...key, expiresAt: expiresAt ?? null }));
  serve("rotateApiKey", ({ id, body }, request, response) =>
    rotateApiKey(database, tenantOf(response), actorOf(request, response), grantOf(response), id, body.overlapMs));
  serve("revokeApiKey", ({ id }, request, response) => revokeApiKey(database, tenantOf(response), actorOf(request, response), id));

  serve("listWebhookEndpoints", async (_input, _request, response) => ({ endpoints: await listWebhookEndpoints(database, tenantOf(response)) }));
  serve("createWebhookEndpoint", ({ body }, request, response) =>
    createWebhookEndpoint(database, tenantOf(response), actorOf(request, response), grantOf(response), options.webhookKey, body));
  serve("changeWebhookEndpoint", ({ id, body }, request, response) =>
    changeWebhookEndpoint(database, tenantOf(response), actorOf(request, response), grantOf(response), id, body));
  serve("deleteWebhookEndpoint", async ({ id }, request, response) => {
    await deleteWebhookEndpoint(database, tenantOf(response), actorOf(request, response), grantOf(response), id);
    return { status: "ok" };
  });
  serve("rotateWebhookSecret", ({ id, body }, request, response) =>
    rotateWebhookSecret(database, tenantOf(response), actorOf(request, response), grantOf(response), options.webhookKey, id, body.overlapMs));
  serve("testWebhookEndpoint", ({ id }, _request, response) => testWebhookEndpoint(database, tenantOf(response), id));
  serve("listWebhookDeliveries", ({ id, query }, _request, response) => listWebhookDeliveries(database, tenantOf(response), id, query));
  serve("redeliverWebhook", ({ id }, _request, response) => redeliverWebhook(database, tenantOf(response), id));

  serve("listOrganizations", async (_input, _request, response) => {
    const { id, homeEnvironmentId } = principalOf(response);
    return {
      organizations: await listOrganizations(database, id, { personal: homeEnvironmentId === undefined }),
      current: tenantOf(response) ?? null,
    };
  });

  serve("listMembers", async (_input, _request, response) => ({ members: await listMembers(database, tenantOf(response)) }));
  serve("changeMember", ({ id, body }, request, response) =>
    changeMember(database, tenantOf(response), actorOf(request, response), grantOf(response), id, body));
  serve("removeMember", ({ id, query }, request, response) => removeMember(
    database, tenantOf(response), actorOf(request, response), grantOf(response), id, { revokeKeys: query.revokeKeys === "true" }));

  serve("listInvitations", async (_input, _request, response) => ({ invitations: await listInvitations(database, tenantOf(response)) }));
  serve("createInvitation", ({ body }, request, response) =>
    createInvitation(database, tenantOf(response), actorOf(request, response), grantOf(response), body));
  // For someone who can already sign in. Their membership adds to what they have; it moves nothing.
  serve("acceptInvitation", async ({ body }, request, response) => {
    const principal = principalOf(response);
    const { member, tenant } = await acceptInvitation(
      database, body.token, { ...actorOf(request, response), name: principal.username ?? principal.id });
    return { member, ...tenant };
  });
  serve("revokeInvitation", async ({ id }, request, response) => {
    await revokeInvitation(database, tenantOf(response), actorOf(request, response), id);
    return { status: "ok" };
  });

  serve("listAuditLog", ({ query }, _request, response) => listAuditLog(database, tenantOf(response), {
    limit: query.limit, ...(query.cursor ? { cursor: query.cursor } : {}),
  }));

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
