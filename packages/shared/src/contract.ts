// The public HTTP API under /v1: every operation with the schemas of what it takes and answers.
// The API builds its routes from this table, and the OpenAPI document is generated from it, so neither
// can describe something the other does not do. Within /v1 changes are additive only
// (ARCHITECTURE.md, Decision 5); `pnpm openapi:check` refuses the others.
import { z } from "zod";
import {
  acceptInvitationSchema,
  apiScopes,
  approvalDecisionSchema,
  changeMemberSchema,
  changeWebhookEndpointSchema,
  claimStepSchema,
  completeStepSchema,
  createApiKeySchema,
  createInvitationSchema,
  createRunSchema,
  createWebhookEndpointSchema,
  createWorkflowSchema,
  createWorkflowVersionSchema,
  effectClasses,
  failStepSchema,
  heartbeatStepSchema,
  memberRoles,
  reconciliationDecisionSchema,
  rotateApiKeySchema,
  rotateWebhookSecretSchema,
  runControls,
  runLifecycles,
  runWaitReasons,
  stepKinds,
  stepStatuses,
  webhookEventTypes,
  type ApiScope,
} from "./index.js";

/** Names of the response schemas in the OpenAPI document. */
export const namedSchemas = z.registry<{ id: string }>();
const named = <Schema extends z.ZodType>(id: string, schema: Schema): Schema => {
  namedSchemas.add(schema, { id });
  return schema;
};

const id = z.uuid();
const timestamp = z.iso.datetime();
const count = z.number().int();
/** JSON whose shape the workflow decides. */
const json = z.unknown();
/** A value that later versions may add to, so clients must accept ones they do not know. */
const openEnum = (values: readonly string[]) => z.string().meta({ "x-extensible-enum": [...values] });

const lifecycle = openEnum(runLifecycles);
const control = openEnum(runControls);
const waitReason = openEnum(runWaitReasons);
const publicStatus = openEnum([
  "QUEUED", "RUNNING", "RETRY_WAIT", "WAITING_APPROVAL", "NEEDS_ATTENTION", "PAUSE_REQUESTED", "PAUSED", "CANCEL_REQUESTED",
  ...runLifecycles.filter((value) => value !== "OPEN"),
]);
const provenance = openEnum(["reported", "estimated", "unknown"]);

export const errorSchema = named("Error", z.object({
  error: z.string().meta({ description: "A stable code, such as VALIDATION_ERROR or NOT_FOUND." }),
  message: z.string().optional(),
  details: z.array(z.looseObject({ code: z.string().optional(), path: z.array(z.union([z.string(), z.number()])), message: z.string() }))
    .optional().meta({ description: "For VALIDATION_ERROR: what is wrong, and where." }),
  requestId: z.string().optional(),
}));

const stepSchema = named("Step", z.object({
  id,
  nodeKey: z.string(),
  position: count,
  kind: openEnum(stepKinds),
  handler: z.string(),
  status: openEnum(stepStatuses),
  effectClass: openEnum(effectClasses),
  toolVersion: z.string().nullable(),
  input: json,
  acceptedOutput: json,
  failure: json,
  attemptCount: count,
  maxAttempts: count,
  nextAttemptAt: timestamp.nullable(),
  leaseEpoch: count,
  leaseOwner: z.string().nullable(),
  leaseExpiresAt: timestamp.nullable(),
  dispatchGeneration: count,
  createdAt: timestamp,
  completedAt: timestamp.nullable(),
}));

const runSchema = named("Run", z.object({
  id,
  workflowId: id,
  workflowName: z.string(),
  workflowVersionId: id,
  workflowVersion: count,
  lifecycle,
  control,
  waitReason,
  publicStatus,
  input: json,
  failure: json,
  startedBy: z.string().nullable().meta({ description: "Who started it. Null for runs from before this was recorded." }),
  stateRevision: count,
  currentCheckpointId: id,
  checkpoint: z.object({
    id, revision: count, parentId: id.nullable(), cursor: z.string().nullable(), reason: z.string(), createdAt: timestamp,
  }),
  maxTokens: z.number().nullable(),
  maxCostUsd: z.number().nullable(),
  providers: z.array(z.string()),
  steps: z.array(stepSchema).meta({ description: "The steps reached so far, in order." }),
  createdAt: timestamp,
  deadlineAt: timestamp,
  finishedAt: timestamp.nullable(),
}));

const runSummarySchema = named("RunSummary", z.object({
  id,
  workflowId: id,
  workflowName: z.string(),
  workflowVersionId: id,
  workflowVersion: count,
  lifecycle,
  control,
  waitReason,
  publicStatus,
  failure: json,
  maxTokens: z.number().nullable(),
  maxCostUsd: z.number().nullable(),
  providers: z.array(z.string()),
  stepCount: count,
  completedStepCount: count,
  attemptCount: count,
  inputTokens: count,
  outputTokens: count,
  savedByReplayTokens: count,
  savedByCacheTokens: count,
  createdAt: timestamp,
  deadlineAt: timestamp,
  finishedAt: timestamp.nullable(),
}));

const runListSchema = named("RunList", z.object({
  runs: z.array(runSummarySchema),
  total: count.meta({ description: "Matching runs, counted up to 10,000." }),
  totalCapped: z.boolean().meta({ description: "Whether there are more than `total` says." }),
  limit: count,
  offset: count,
  nextCursor: z.string().nullable().meta({ description: "Pass as `cursor` for the next page. Null on the last one." }),
}));

const attemptSchema = named("Attempt", z.object({
  id,
  stepId: id,
  stepKey: z.string(),
  stepPosition: count,
  attemptNo: count,
  epoch: count,
  workerId: z.string(),
  claimedBy: z.string().nullable().meta({ description: "Who claimed it through the API. Null for AgentFlow's own workers." }),
  status: openEnum(["RUNNING", "SUCCEEDED", "FAILED", "ABANDONED", "CANCELLED"]),
  startedAt: timestamp,
  deadlineAt: timestamp,
  finishedAt: timestamp.nullable(),
  errorClass: z.string().nullable(),
  retryable: z.boolean().nullable(),
  error: json,
}));

const runEventSchema = named("RunEvent", z.object({
  id,
  sequence: count,
  stepId: id.nullable(),
  attemptId: id.nullable(),
  type: z.string(),
  payload: json,
  createdAt: timestamp,
}));

const approvalSchema = named("Approval", z.object({
  id,
  runId: id,
  stepId: id,
  generation: count,
  status: openEnum(["PENDING", "APPROVED", "REJECTED", "EXPIRED", "CANCELLED"]),
  proposal: json,
  proposalHash: z.string(),
  payload: json,
  payloadHash: z.string(),
  reviewerRole: z.string(),
  expiresAt: timestamp,
  decision: openEnum(["APPROVE", "REJECT"]).nullable(),
  decisionAt: timestamp.nullable(),
  decidedBy: z.string().nullable(),
  decidedRole: z.string().nullable(),
  decisionRequestId: id.nullable(),
  decisionBlocked: z.string().nullable().meta({ description: "Why the caller may not decide it, whatever their role, or null." }),
  createdAt: timestamp,
}));

const toolExecutionSchema = named("ToolExecution", z.object({
  id,
  runId: id,
  stepId: id,
  attemptId: id,
  effectOrdinal: count,
  toolName: z.string(),
  toolVersion: z.string(),
  effectClass: openEnum(effectClasses),
  requestHash: z.string(),
  idempotencyRecordId: id,
  idempotencyKey: z.string(),
  idempotencyStatus: openEnum(["PREPARED", "IN_FLIGHT", "SUCCEEDED", "FAILED_FINAL", "UNKNOWN"]),
  invocationStatus: z.string().meta({ description: "UNKNOWN waits for someone to reconcile it. It is never sent again on its own." }),
  receiverId: z.string().nullable(),
  receipt: json,
  sentAt: timestamp.nullable(),
  completedAt: timestamp.nullable(),
  createdAt: timestamp,
}));

/** Written by PostgreSQL inside a JSON value, with an offset. */
const jsonTimestamp = z.iso.datetime({ offset: true });
const harnessOperationSchema = named("HarnessOperation", z.object({
  id,
  stepId: id,
  ordinal: count,
  kind: openEnum(["LLM", "TOOL"]),
  turn: count.nullable(),
  maxTurns: count.nullable(),
  status: openEnum(["PENDING", "RUNNING", "SUCCEEDED", "FAILED"]),
  output: json,
  calls: z.array(z.object({
    id,
    attemptId: id,
    callNo: count,
    provider: z.string(),
    adapterVersion: z.string(),
    requestedModel: z.string(),
    resolvedModel: z.string().nullable(),
    status: openEnum(["IN_FLIGHT", "SUCCEEDED", "FAILED", "UNKNOWN"]),
    accepted: z.boolean(),
    providerRequestId: z.string().nullable(),
    finishReason: z.string().nullable(),
    startedAt: jsonTimestamp,
    finishedAt: jsonTimestamp.nullable(),
  })),
  createdAt: timestamp,
  completedAt: timestamp.nullable(),
}));

const usageTotals = {
  billedCalls: count,
  unreportedCalls: count.meta({ description: "Billed calls whose provider reported no counts. They are not in the sums, and never estimated." }),
  billedInputTokens: count,
  billedOutputTokens: count,
  billedCachedInputTokens: count,
  billedReasoningTokens: count,
  replayedCalls: count,
  savedByReplayInputTokens: count,
  savedByReplayOutputTokens: count,
  cacheHitCalls: count,
  savedByCacheInputTokens: count,
  savedByCacheOutputTokens: count,
};
const usageByModel = z.array(z.object({ provider: z.string(), model: z.string(), ...usageTotals }));
const provenanceCounts = z.object({ reported: count, estimated: count, unknown: count });
const cacheLookups = z.object({ hits: count, misses: count, off: count });
const cacheScope = openEnum(["run", "version", "off"]);

const runUsageSchema = named("RunUsage", z.object({
  usage: z.array(z.object({
    id,
    stepId: id,
    attemptId: id,
    providerCallId: id,
    provider: z.string(),
    model: z.string(),
    provenance,
    inputTokens: count.nullable(),
    outputTokens: count.nullable(),
    cachedInputTokens: count.nullable(),
    reasoningTokens: count.nullable(),
    totalTokens: count.nullable(),
    createdAt: timestamp,
  })),
  replays: z.array(z.object({
    id,
    stepId: id,
    attemptId: id,
    harnessOperationId: id,
    sourceProviderCallId: id.nullable(),
    sourceHarnessOperationId: id.nullable(),
    source: openEnum(["JOURNAL", "CACHE_RUN", "CACHE_VERSION"]),
    provider: z.string(),
    model: z.string(),
    provenance,
    savedInputTokens: count.nullable(),
    savedOutputTokens: count.nullable(),
    savedCachedInputTokens: count.nullable(),
    savedReasoningTokens: count.nullable(),
    savedTotalTokens: count.nullable(),
    createdAt: timestamp,
  })),
  summary: z.object({
    ...usageTotals,
    provenance: provenanceCounts,
    cacheScope: cacheScope.nullable(),
    cacheLookups,
    byStep: z.array(z.object({ stepId: id, ...usageTotals, cacheLookups })),
    byModel: usageByModel,
    budget: z.object({
      tokensUsed: count,
      maxTokens: z.number().nullable(),
      costUsd: z.number().nullable(),
      maxCostUsd: z.number().nullable(),
      unreportedCalls: count,
      unpricedCalls: count,
    }).nullable(),
  }),
}));

const usageSeriesSchema = named("UsageSeries", z.object({
  from: timestamp,
  to: timestamp,
  totals: z.object(usageTotals),
  provenance: provenanceCounts,
  days: z.array(z.object({ day: z.string().meta({ description: "A UTC day, YYYY-MM-DD." }), ...usageTotals })),
  byModel: usageByModel,
}));

const workflowSchema = named("Workflow", z.object({ id, name: z.string(), description: z.string(), createdAt: timestamp }));
/** As stored. Later versions add kinds of step, so only what every step has is described. */
const storedStepSchema = named("WorkflowStep", z.looseObject({ key: z.string(), kind: openEnum(stepKinds), handler: z.string() }));
const workflowVersionSchema = named("WorkflowVersion", z.object({
  id,
  workflowId: id,
  version: count,
  definition: z.object({ steps: z.array(storedStepSchema), cacheScope: cacheScope.optional() }),
  definitionHash: z.string(),
  createdAt: timestamp,
}));

const limitsSchema = named("Limits", z.object({
  limits: z.object({
    maxOpenRuns: z.number().nullable(),
    maxRunningSteps: z.number().nullable(),
    maxTokensPerDay: z.number().nullable(),
    maxTokensPerRun: z.number().nullable(),
    requestsPerMinute: z.number().nullable(),
  }).meta({ description: "Null means unlimited." }),
  separateApprovers: z.boolean().meta({ description: "Whether someone other than who started a run must decide its approvals." }),
  inUse: z.object({ openRuns: count, runningSteps: count, tokensToday: count }),
}));

const scopes = z.array(openEnum(apiScopes));
const reviewerRoles = z.array(z.string());
const memberRole = openEnum([...memberRoles, "owner"]);

const apiKeySchema = named("ApiKey", z.object({
  id: z.string(),
  name: z.string(),
  scopes,
  reviewerRoles,
  createdBy: z.string(),
  createdAt: timestamp,
  expiresAt: timestamp.nullable(),
  lastUsedAt: timestamp.nullable(),
  revokedAt: timestamp.nullable(),
  rotatedFrom: z.string().nullable(),
}));
const issuedKeySchema = named("IssuedApiKey", z.object({
  key: apiKeySchema,
  token: z.string().meta({ description: "Shown here and never again." }),
}));

const memberSchema = named("Member", z.object({
  id: id.nullable().meta({ description: "Null for the owner, who cannot be changed or removed." }),
  principalId: z.string(),
  name: z.string(),
  role: memberRole,
  reviewerRoles,
  joinedAt: timestamp,
}));
const invitationSchema = named("Invitation", z.object({
  id,
  name: z.string(),
  role: memberRole,
  reviewerRoles,
  createdBy: z.string(),
  createdAt: timestamp,
  expiresAt: timestamp,
}));
const activeKeys = z.array(z.object({ id: z.string(), name: z.string() }))
  .meta({ description: "API keys this person created that still work." });
const tenant = { orgId: id, environmentId: id };

const webhookEventType = openEnum([...webhookEventTypes, "webhook.test"]);
const webhookEndpointSchema = named("WebhookEndpoint", z.object({
  id,
  url: z.string(),
  description: z.string(),
  events: z.array(openEnum(webhookEventTypes)).meta({ description: "Empty means all, later ones included." }),
  enabled: z.boolean().meta({ description: "While false, no events are recorded for it, and what is still pending waits." }),
  createdBy: z.string(),
  createdAt: timestamp,
}));
const issuedWebhookSchema = named("IssuedWebhookEndpoint", z.object({
  endpoint: webhookEndpointSchema,
  secret: z.string().meta({ description: "Verifies the signatures. Shown here and never again." }),
}));
const webhookDeliverySchema = named("WebhookDelivery", z.object({
  id,
  endpointId: id,
  eventId: id,
  eventType: webhookEventType,
  status: openEnum(["PENDING", "SUCCEEDED", "DEAD"]).meta({ description: "DEAD means every attempt failed. It is sent again only on request." }),
  attemptCount: count,
  nextAttemptAt: timestamp.nullable(),
  lastAttemptAt: timestamp.nullable(),
  lastStatus: count.nullable().meta({ description: "The HTTP status of the last answer, if there was one." }),
  lastError: z.string().nullable().meta({ description: "A code such as HTTP_500, OUTBOUND_TIMEOUT or DESTINATION_NOT_ALLOWED." }),
  createdAt: timestamp,
  deliveredAt: timestamp.nullable(),
}));
/** What a receiver is sent. The triggers of migration 0028 write `data`. */
export const webhookEventSchema = named("WebhookEvent", z.object({
  id: id.meta({ description: "The same each time this event is sent. Use it to skip one that was handled already." }),
  type: webhookEventType,
  timestamp: timestamp.meta({ description: "When it happened. Events can arrive out of order." }),
  data: z.object({
    runId: id.optional(),
    workflowId: id.optional(),
    workflowVersionId: id.optional(),
    status: publicStatus.optional().meta({ description: "The run's `publicStatus` when it happened." }),
    approvalId: id.optional(),
    reviewerRole: z.string().optional(),
    expiresAt: timestamp.optional().meta({ description: "When the approval expires." }),
  }).meta({ description: "Ids and states only: ask the API for the rest. Empty for `webhook.test`." }),
}));

const claimedStepSchema = named("ClaimedStep", z.object({
  attemptId: id.meta({ description: "Names this claim in the calls that follow." }),
  runId: id,
  stepId: id,
  stepKey: z.string(),
  handler: z.string(),
  effectClass: openEnum(effectClasses),
  input: json.meta({ description: "The run's input for the first step, otherwise what the step before returned." }),
  attemptNo: count,
  maxAttempts: count,
  idempotencyKey: z.string().meta({ description: "The same for every attempt at this step. Send it with an external write, so the receiver can tell a repeat." }),
  leaseMs: count.meta({ description: "The claim is lost this long after it was made, unless a heartbeat renews it." }),
  leaseExpiresAt: timestamp,
  deadlineAt: timestamp.meta({ description: "When the attempt times out, whether or not the lease is renewed." }),
}));
const settledStepSchema = named("SettledStep", z.object({
  attemptId: id,
  runId: id,
  stepStatus: openEnum(stepStatuses).meta({ description: "UNKNOWN waits for someone to reconcile the write. CANCELLED means the run was cancelled and the result discarded." }),
  nextAttemptAt: timestamp.nullable(),
}));

const approvalListSchema = named("ApprovalList", z.object({ approvals: z.array(approvalSchema) }));

const doneSchema = named("Done", z.object({ status: z.literal("ok") }));

export interface Operation {
  method: "get" | "post" | "patch" | "delete";
  /** Relative to /v1. The only parameter in a path is `{id}`. */
  path: string;
  /** Null: any caller. */
  scope: ApiScope | null;
  /** API keys are refused. */
  peopleOnly?: true;
  summary: string;
  description?: string;
  /** What `{id}` looks like, if it is not a UUID. */
  id?: z.ZodType<string>;
  query?: z.ZodObject;
  /** A field the schema does not know is refused, at any depth: a limit with a typo in its name must not be dropped. */
  body?: z.ZodType;
  /** 200 unless given. */
  status?: 201;
  response: z.ZodType;
}

const apiKeyId = z.string().regex(/^[a-f0-9]{16}$/);
/** Creation time in microseconds and id of the last run of a page: its place in the listing order. */
export const runCursorPattern = /^\d{1,16}_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const operations = {
  getCaller: {
    method: "get", path: "/me", scope: null, summary: "Who the caller is, and what they may do",
    response: named("Caller", z.object({ id: z.string(), roles: reviewerRoles, scopes, username: z.string().optional() })),
  },
  listOrganizations: {
    method: "get", path: "/organizations", scope: null, peopleOnly: true, summary: "Where the caller can act",
    description: "An API key belongs to one environment and is refused.",
    response: named("OrganizationList", z.object({
      organizations: z.array(z.object({
        id, name: z.string(), role: memberRole, environments: z.array(z.object({ id, name: z.string() })),
      })),
      current: z.object(tenant).nullable(),
    })),
  },

  createWorkflow: {
    method: "post", path: "/workflows", scope: "workflows:write", summary: "Create a workflow",
    body: createWorkflowSchema, status: 201, response: workflowSchema,
  },
  listWorkflows: {
    method: "get", path: "/workflows", scope: "runs:read", summary: "List workflows, newest first",
    response: named("WorkflowList", z.object({
      workflows: z.array(workflowSchema.extend({ latestVersion: count.nullable(), versionCount: count })),
    })),
  },
  getWorkflow: {
    method: "get", path: "/workflows/{id}", scope: "runs:read", summary: "A workflow with its versions",
    response: named("WorkflowDetail", workflowSchema.extend({
      versions: z.array(z.object({
        id, version: count, stepCount: count, providers: z.array(z.string()), steps: z.array(storedStepSchema), createdAt: timestamp,
      })),
    })),
  },
  createWorkflowVersion: {
    method: "post", path: "/workflows/{id}/versions", scope: "workflows:write", summary: "Register a version of a workflow",
    description: "A version cannot be changed. A `version` or a definition that already exists answers 409. Without `version`, the answer is the version that has this definition, or else a new one with the next number.",
    body: createWorkflowVersionSchema, status: 201, response: workflowVersionSchema,
  },

  createRun: {
    method: "post", path: "/runs", scope: "runs:write", summary: "Start a run",
    description: "Repeating a `creationKey` with the same body answers with the run it started before. With a different body it answers 409.",
    body: createRunSchema, status: 201, response: runSchema,
  },
  listRuns: {
    method: "get", path: "/runs", scope: "runs:read", summary: "List runs, newest first",
    query: z.object({
      limit: z.coerce.number().int().min(1).max(100).default(50),
      offset: z.coerce.number().int().min(0).default(0).meta({ deprecated: true, description: "Use `cursor`, which costs the same on every page." }),
      cursor: z.string().regex(runCursorPattern).optional().meta({ description: "`nextCursor` of the previous page." }),
      status: z.string().regex(/^[A-Z_]+(,[A-Z_]+)*$/).optional()
        .meta({ description: "Values of `publicStatus`, separated by commas, such as RUNNING,WAITING_APPROVAL." }),
      workflowId: z.string().uuid().optional(),
      from: z.coerce.date().optional().meta({ description: "Created at or after." }),
      to: z.coerce.date().optional().meta({ description: "Created before." }),
    }),
    response: runListSchema,
  },
  getRun: {
    method: "get", path: "/runs/{id}", scope: "runs:read", summary: "A run with its steps", response: runSchema,
  },
  pauseRun: {
    method: "post", path: "/runs/{id}/pause", scope: "runs:write", summary: "Pause a run",
    description: "A step that is running finishes and is kept.", response: runSchema,
  },
  resumeRun: {
    method: "post", path: "/runs/{id}/resume", scope: "runs:write", summary: "Resume a paused run", response: runSchema,
  },
  cancelRun: {
    method: "post", path: "/runs/{id}/cancel", scope: "runs:write", summary: "Cancel a run",
    description: "The result of a step that is running is discarded.", response: runSchema,
  },
  listRunEvents: {
    method: "get", path: "/runs/{id}/history", scope: "runs:read", summary: "What happened in a run, in order",
    response: named("RunEventList", z.object({ events: z.array(runEventSchema) })),
  },
  listRunAttempts: {
    method: "get", path: "/runs/{id}/attempts", scope: "runs:read", summary: "Every attempt at the steps of a run",
    response: named("AttemptList", z.object({ attempts: z.array(attemptSchema) })),
  },
  listRunApprovals: {
    method: "get", path: "/runs/{id}/approvals", scope: "runs:read", summary: "The approvals of a run",
    response: approvalListSchema,
  },
  listRunToolExecutions: {
    method: "get", path: "/runs/{id}/tool-executions", scope: "runs:read", summary: "The external writes of a run",
    response: named("ToolExecutionList", z.object({ executions: z.array(toolExecutionSchema) })),
  },
  listRunHarnessOperations: {
    method: "get", path: "/runs/{id}/harness-operations", scope: "runs:read", summary: "The model and tool calls of a run's agent steps",
    response: named("HarnessOperationList", z.object({ operations: z.array(harnessOperationSchema) })),
  },
  getRunUsage: {
    method: "get", path: "/runs/{id}/usage", scope: "runs:read", summary: "Tokens a run was billed for and saved, and its budget",
    response: runUsageSchema,
  },

  listPendingApprovals: {
    method: "get", path: "/approvals", scope: "runs:read", summary: "Pending approvals the caller's reviewer roles can decide",
    query: z.object({ runId: z.string().uuid().optional() }),
    response: approvalListSchema,
  },
  decideApproval: {
    method: "post", path: "/approvals/{id}/decisions", scope: "approvals:decide", summary: "Approve or reject",
    description: "Also needs the reviewer role the approval names. The hashes bind the decision to what was reviewed. " +
      "Repeating a `decisionRequestId` answers with the recorded decision.",
    body: approvalDecisionSchema,
    response: named("DecisionResult", z.object({ replayed: z.boolean(), run: runSchema, approvals: z.array(approvalSchema) })),
  },
  reconcileToolExecution: {
    method: "post", path: "/tool-executions/{id}/reconcile", scope: "effects:reconcile", summary: "Settle an external write whose outcome is unknown",
    description: "Confirming needs both `receiverId` and `receipt`. For a remote step, `receipt` becomes what the step returned.",
    body: reconciliationDecisionSchema, response: runSchema,
  },

  claimStep: {
    method: "post", path: "/step-attempts/claim", scope: "steps:execute", summary: "Claim the oldest ready remote step",
    description: "`step` is null when no step with one of these handlers is ready, or the environment runs as many steps as it may. " +
      "Then wait before asking again: a second is enough, and requests are limited per environment.",
    body: claimStepSchema, response: named("StepClaim", z.object({ step: claimedStepSchema.nullable() })),
  },
  heartbeatStep: {
    method: "post", path: "/step-attempts/{id}/heartbeat", scope: "steps:execute", summary: "Renew a claim",
    description: "Send one every third of `leaseMs`. 409 means the claim is lost: stop the work, because its result would be refused.",
    body: heartbeatStepSchema, response: named("StepLease", z.object({ attemptId: id, leaseMs: count, leaseExpiresAt: timestamp })),
  },
  completeStep: {
    method: "post", path: "/step-attempts/{id}/complete", scope: "steps:execute", summary: "Record what a claimed step returned",
    description: "`output` becomes the input of the next step. Repeating the call with the same output is safe. 409 means the claim is lost and nothing was recorded.",
    body: completeStepSchema, response: settledStepSchema,
  },
  failStep: {
    method: "post", path: "/step-attempts/{id}/fail", scope: "steps:execute", summary: "Record that a claimed step failed",
    description: "Runs it again if `retryable`, while attempts are left. A step declared `UNSAFE_WRITE` waits for someone to reconcile it instead, " +
      "unless `effect` is `NONE`: nothing was written.",
    body: failStepSchema, response: settledStepSchema,
  },

  getUsage: {
    method: "get", path: "/usage", scope: "runs:read", summary: "Usage of the environment per UTC day",
    query: z.object({
      from: z.coerce.date().optional().meta({ description: "30 days before `to` unless given, at most 92." }),
      to: z.coerce.date().optional().meta({ description: "Now unless given." }),
    }),
    response: usageSeriesSchema,
  },
  getLimits: {
    method: "get", path: "/limits", scope: "runs:read", summary: "The environment's limits, and how much of each is in use",
    response: limitsSchema,
  },

  listApiKeys: {
    method: "get", path: "/api-keys", scope: "keys:manage", summary: "List API keys, without their secrets",
    response: named("ApiKeyList", z.object({ keys: z.array(apiKeySchema) })),
  },
  createApiKey: {
    method: "post", path: "/api-keys", scope: "keys:manage", summary: "Issue an API key",
    description: "Give either `role` or `scopes`. Nobody can grant more than they hold.",
    body: createApiKeySchema, status: 201, response: issuedKeySchema,
  },
  rotateApiKey: {
    method: "post", path: "/api-keys/{id}/rotate", scope: "keys:manage", summary: "Replace an API key with one that grants the same",
    id: apiKeyId, body: rotateApiKeySchema, status: 201, response: issuedKeySchema,
  },
  revokeApiKey: {
    method: "delete", path: "/api-keys/{id}", scope: "keys:manage", summary: "Revoke an API key at once",
    description: "Keys it created stay valid.", id: apiKeyId, response: apiKeySchema,
  },

  listWebhookEndpoints: {
    method: "get", path: "/webhook-endpoints", scope: "webhooks:manage", summary: "List webhook endpoints, newest first",
    response: named("WebhookEndpointList", z.object({ endpoints: z.array(webhookEndpointSchema) })),
  },
  createWebhookEndpoint: {
    method: "post", path: "/webhook-endpoints", scope: "webhooks:manage", summary: "Have events sent to an address",
    description: "The address must use https and lead to the public internet. 409 if webhooks are off on this installation, or the environment has as many endpoints as it may.",
    body: createWebhookEndpointSchema, status: 201, response: issuedWebhookSchema,
  },
  changeWebhookEndpoint: {
    method: "patch", path: "/webhook-endpoints/{id}", scope: "webhooks:manage", summary: "Change a webhook endpoint",
    description: "What is left out stays as it is. The secret stays the same.",
    body: changeWebhookEndpointSchema, response: webhookEndpointSchema,
  },
  deleteWebhookEndpoint: {
    method: "delete", path: "/webhook-endpoints/{id}", scope: "webhooks:manage", summary: "Delete a webhook endpoint",
    description: "What was not delivered yet is dropped.", response: doneSchema,
  },
  rotateWebhookSecret: {
    method: "post", path: "/webhook-endpoints/{id}/rotate-secret", scope: "webhooks:manage", summary: "Replace the secret of a webhook endpoint",
    description: "During the overlap, deliveries carry a signature for each secret.",
    body: rotateWebhookSecretSchema, response: issuedWebhookSchema,
  },
  testWebhookEndpoint: {
    method: "post", path: "/webhook-endpoints/{id}/test", scope: "webhooks:manage", summary: "Send a test event",
    description: "Queues a `webhook.test`, whatever events the endpoint asked for.", status: 201, response: webhookDeliverySchema,
  },
  listWebhookDeliveries: {
    method: "get", path: "/webhook-endpoints/{id}/deliveries", scope: "webhooks:manage", summary: "What was sent to an endpoint, newest first",
    query: z.object({
      limit: z.coerce.number().int().min(1).max(100).default(50),
      cursor: z.string().regex(/^\d{1,18}$/).optional().meta({ description: "`nextCursor` of the previous page." }),
      status: z.enum(["PENDING", "SUCCEEDED", "DEAD"]).optional(),
    }),
    response: named("WebhookDeliveryList", z.object({ deliveries: z.array(webhookDeliverySchema), nextCursor: z.string().nullable() })),
  },
  redeliverWebhook: {
    method: "post", path: "/webhook-deliveries/{id}/redeliver", scope: "webhooks:manage", summary: "Send an event again",
    description: "With the same event id, at once, and with all its retries.", response: webhookDeliverySchema,
  },

  listMembers: {
    method: "get", path: "/members", scope: "members:manage", summary: "The owner and the members",
    response: named("MemberList", z.object({ members: z.array(memberSchema) })),
  },
  changeMember: {
    method: "patch", path: "/members/{id}", scope: "members:manage", summary: "Change what a member may do",
    body: changeMemberSchema,
    response: named("MemberChange", z.object({ member: memberSchema, invitationsRevoked: count, activeKeys })),
  },
  removeMember: {
    method: "delete", path: "/members/{id}", scope: "members:manage", summary: "Remove a member at once",
    query: z.object({
      revokeKeys: z.enum(["true", "false"]).default("false").meta({ description: "Whether to revoke the API keys they created too." }),
    }),
    response: named("MemberRemoval", z.object({ invitationsRevoked: count, activeKeys, keysRevoked: count })),
  },
  listInvitations: {
    method: "get", path: "/invitations", scope: "members:manage", summary: "List the open invitations",
    response: named("InvitationList", z.object({ invitations: z.array(invitationSchema) })),
  },
  createInvitation: {
    method: "post", path: "/invitations", scope: "members:manage", summary: "Invite someone",
    description: "Nobody can grant more than they hold.", body: createInvitationSchema, status: 201,
    response: named("IssuedInvitation", z.object({
      invitation: invitationSchema, token: z.string().meta({ description: "Works once. Shown here and never again." }),
    })),
  },
  acceptInvitation: {
    method: "post", path: "/invitations/accept", scope: null, peopleOnly: true, summary: "Accept an invitation with an existing login",
    description: "An API key is refused.", body: acceptInvitationSchema,
    response: named("Membership", z.object({ member: memberSchema, ...tenant })),
  },
  revokeInvitation: {
    method: "delete", path: "/invitations/{id}", scope: "members:manage", summary: "Revoke an open invitation",
    response: doneSchema,
  },
  listAuditLog: {
    method: "get", path: "/audit-log", scope: "audit:read", summary: "Access and administration, newest first",
    query: z.object({
      limit: z.coerce.number().int().min(1).max(100).default(50),
      cursor: z.string().regex(/^\d{1,18}$/).optional().meta({ description: "`nextCursor` of the previous page." }),
    }),
    response: named("AuditLog", z.object({
      entries: z.array(z.object({
        id: z.string(), actorId: z.string().nullable(), action: z.string(), target: z.string().nullable(), detail: json,
        address: z.string().nullable(), requestId: z.string().nullable(), createdAt: timestamp,
      })),
      nextCursor: z.string().nullable(),
    })),
  },
} as const satisfies Record<string, Operation>;

export type Operations = typeof operations;
export type OperationName = keyof Operations;

type Parsed<Name extends OperationName, Part extends "query" | "body"> =
  Operations[Name] extends Record<Part, infer Schema extends z.ZodType> ? z.output<Schema> : undefined;

/** What a handler receives. `id` is empty for an operation without one in its path. */
export interface OperationInput<Name extends OperationName> {
  id: string;
  query: Parsed<Name, "query">;
  body: Parsed<Name, "body">;
}

/** Fields of `given` that parsing dropped because the schema does not know them, as validation issues. */
export function unknownFields(given: unknown, parsed: unknown, path: Array<string | number> = []): z.core.$ZodIssue[] {
  // The same object means the schema takes any JSON here.
  if (given === parsed || given === null || parsed === null || typeof given !== "object" || typeof parsed !== "object") return [];
  if (Array.isArray(given)) return given.flatMap((entry, index) => unknownFields(entry, (parsed as unknown[])[index], [...path, index]));
  const keys = Object.keys(given).filter((key) => !Object.hasOwn(parsed, key));
  return [
    ...(keys.length === 0 ? [] : [{
      code: "unrecognized_keys" as const, keys, path, input: given as Record<string, unknown>, message: `Unknown field: ${keys.join(", ")}`,
    }]),
    ...Object.entries(given).flatMap(([key, value]) =>
      unknownFields(value, (parsed as Record<string, unknown>)[key], [...path, key])),
  ];
}
