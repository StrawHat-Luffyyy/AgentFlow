// Generated from apps/api/openapi.v1.json by `pnpm openapi`. Do not edit.
import type { RequestOptions } from "./client.js";

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface ApiFailure {
  /** A stable code, such as VALIDATION_ERROR or NOT_FOUND. */
  error: string;
  message?: string;
  /** For VALIDATION_ERROR: what is wrong, and where. */
  details?: Array<{
    code?: string;
    path: Array<string | number>;
    message: string;
    [field: string]: JsonValue | undefined;
  }>;
  requestId?: string;
}

export interface Step {
  id: string;
  nodeKey: string;
  position: number;
  kind: "DETERMINISTIC" | "APPROVAL" | "TOOL" | "AGENT" | "REMOTE" | (string & {});
  handler: string;
  status: "PENDING" | "READY" | "RUNNING" | "RETRY_WAIT" | "WAITING_APPROVAL" | "UNKNOWN" | "SUCCEEDED" | "FAILED" | "CANCELLED" | (string & {});
  effectClass: "PURE" | "REPEATABLE_READ" | "RECEIVER_IDEMPOTENT_WRITE" | "TRANSACTIONAL_LOCAL_WRITE" | "RECONCILIABLE_WRITE" | "UNSAFE_WRITE" | (string & {});
  toolVersion: string | null;
  input: JsonValue;
  acceptedOutput: JsonValue;
  failure: JsonValue;
  attemptCount: number;
  maxAttempts: number;
  nextAttemptAt: string | null;
  leaseEpoch: number;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  dispatchGeneration: number;
  createdAt: string;
  completedAt: string | null;
}

export interface Run {
  id: string;
  workflowId: string;
  workflowName: string;
  workflowVersionId: string;
  workflowVersion: number;
  lifecycle: "OPEN" | "SUCCEEDED" | "FAILED" | "CANCELLED" | "TIMED_OUT" | "BUDGET_EXCEEDED" | (string & {});
  control: "RUN" | "PAUSE_REQUESTED" | "PAUSED" | "CANCEL_REQUESTED" | (string & {});
  waitReason: "NONE" | "RETRY" | "APPROVAL" | "RECONCILIATION" | (string & {});
  publicStatus: "QUEUED" | "RUNNING" | "RETRY_WAIT" | "WAITING_APPROVAL" | "NEEDS_ATTENTION" | "PAUSE_REQUESTED" | "PAUSED" | "CANCEL_REQUESTED" | "SUCCEEDED" | "FAILED" | "CANCELLED" | "TIMED_OUT" | "BUDGET_EXCEEDED" | (string & {});
  input: JsonValue;
  failure: JsonValue;
  /** Who started it. Null for runs from before this was recorded. */
  startedBy: string | null;
  stateRevision: number;
  currentCheckpointId: string;
  checkpoint: {
    id: string;
    revision: number;
    parentId: string | null;
    cursor: string | null;
    reason: string;
    createdAt: string;
  };
  maxTokens: number | null;
  maxCostUsd: number | null;
  providers: string[];
  /** The steps reached so far, in order. */
  steps: Step[];
  createdAt: string;
  deadlineAt: string;
  finishedAt: string | null;
}

export interface RunSummary {
  id: string;
  workflowId: string;
  workflowName: string;
  workflowVersionId: string;
  workflowVersion: number;
  lifecycle: "OPEN" | "SUCCEEDED" | "FAILED" | "CANCELLED" | "TIMED_OUT" | "BUDGET_EXCEEDED" | (string & {});
  control: "RUN" | "PAUSE_REQUESTED" | "PAUSED" | "CANCEL_REQUESTED" | (string & {});
  waitReason: "NONE" | "RETRY" | "APPROVAL" | "RECONCILIATION" | (string & {});
  publicStatus: "QUEUED" | "RUNNING" | "RETRY_WAIT" | "WAITING_APPROVAL" | "NEEDS_ATTENTION" | "PAUSE_REQUESTED" | "PAUSED" | "CANCEL_REQUESTED" | "SUCCEEDED" | "FAILED" | "CANCELLED" | "TIMED_OUT" | "BUDGET_EXCEEDED" | (string & {});
  failure: JsonValue;
  maxTokens: number | null;
  maxCostUsd: number | null;
  providers: string[];
  stepCount: number;
  completedStepCount: number;
  attemptCount: number;
  inputTokens: number;
  outputTokens: number;
  savedByReplayTokens: number;
  savedByCacheTokens: number;
  createdAt: string;
  deadlineAt: string;
  finishedAt: string | null;
}

export interface RunList {
  runs: RunSummary[];
  /** Matching runs, counted up to 10,000. */
  total: number;
  /** Whether there are more than `total` says. */
  totalCapped: boolean;
  limit: number;
  offset: number;
  /** Pass as `cursor` for the next page. Null on the last one. */
  nextCursor: string | null;
}

export interface Attempt {
  id: string;
  stepId: string;
  stepKey: string;
  stepPosition: number;
  attemptNo: number;
  epoch: number;
  workerId: string;
  /** Who claimed it through the API. Null for AgentFlow's own workers. */
  claimedBy: string | null;
  status: "RUNNING" | "SUCCEEDED" | "FAILED" | "ABANDONED" | "CANCELLED" | (string & {});
  startedAt: string;
  deadlineAt: string;
  finishedAt: string | null;
  errorClass: string | null;
  retryable: boolean | null;
  error: JsonValue;
}

export interface RunEvent {
  id: string;
  sequence: number;
  stepId: string | null;
  attemptId: string | null;
  type: string;
  payload: JsonValue;
  createdAt: string;
}

export interface Approval {
  id: string;
  runId: string;
  stepId: string;
  generation: number;
  status: "PENDING" | "APPROVED" | "REJECTED" | "EXPIRED" | "CANCELLED" | (string & {});
  proposal: JsonValue;
  proposalHash: string;
  payload: JsonValue;
  payloadHash: string;
  reviewerRole: string;
  expiresAt: string;
  decision: "APPROVE" | "REJECT" | (string & {}) | null;
  decisionAt: string | null;
  decidedBy: string | null;
  decidedRole: string | null;
  decisionRequestId: string | null;
  /** Why the caller may not decide it, whatever their role, or null. */
  decisionBlocked: string | null;
  createdAt: string;
}

export interface ToolExecution {
  id: string;
  runId: string;
  stepId: string;
  attemptId: string;
  effectOrdinal: number;
  toolName: string;
  toolVersion: string;
  effectClass: "PURE" | "REPEATABLE_READ" | "RECEIVER_IDEMPOTENT_WRITE" | "TRANSACTIONAL_LOCAL_WRITE" | "RECONCILIABLE_WRITE" | "UNSAFE_WRITE" | (string & {});
  requestHash: string;
  idempotencyRecordId: string;
  idempotencyKey: string;
  idempotencyStatus: "PREPARED" | "IN_FLIGHT" | "SUCCEEDED" | "FAILED_FINAL" | "UNKNOWN" | (string & {});
  /** UNKNOWN waits for someone to reconcile it. It is never sent again on its own. */
  invocationStatus: string;
  receiverId: string | null;
  receipt: JsonValue;
  sentAt: string | null;
  completedAt: string | null;
  createdAt: string;
}

export interface HarnessOperation {
  id: string;
  stepId: string;
  ordinal: number;
  kind: "LLM" | "TOOL" | (string & {});
  turn: number | null;
  maxTurns: number | null;
  status: "PENDING" | "RUNNING" | "SUCCEEDED" | "FAILED" | (string & {});
  output: JsonValue;
  calls: Array<{
    id: string;
    attemptId: string;
    callNo: number;
    provider: string;
    adapterVersion: string;
    requestedModel: string;
    resolvedModel: string | null;
    status: "IN_FLIGHT" | "SUCCEEDED" | "FAILED" | "UNKNOWN" | (string & {});
    accepted: boolean;
    providerRequestId: string | null;
    finishReason: string | null;
    startedAt: string;
    finishedAt: string | null;
  }>;
  createdAt: string;
  completedAt: string | null;
}

export interface RunUsage {
  usage: Array<{
    id: string;
    stepId: string;
    attemptId: string;
    providerCallId: string;
    provider: string;
    model: string;
    provenance: "reported" | "estimated" | "unknown" | (string & {});
    inputTokens: number | null;
    outputTokens: number | null;
    cachedInputTokens: number | null;
    reasoningTokens: number | null;
    totalTokens: number | null;
    createdAt: string;
  }>;
  replays: Array<{
    id: string;
    stepId: string;
    attemptId: string;
    harnessOperationId: string;
    sourceProviderCallId: string | null;
    sourceHarnessOperationId: string | null;
    source: "JOURNAL" | "CACHE_RUN" | "CACHE_VERSION" | (string & {});
    provider: string;
    model: string;
    provenance: "reported" | "estimated" | "unknown" | (string & {});
    savedInputTokens: number | null;
    savedOutputTokens: number | null;
    savedCachedInputTokens: number | null;
    savedReasoningTokens: number | null;
    savedTotalTokens: number | null;
    createdAt: string;
  }>;
  summary: {
    billedCalls: number;
    /** Billed calls whose provider reported no counts. They are not in the sums, and never estimated. */
    unreportedCalls: number;
    billedInputTokens: number;
    billedOutputTokens: number;
    billedCachedInputTokens: number;
    billedReasoningTokens: number;
    replayedCalls: number;
    savedByReplayInputTokens: number;
    savedByReplayOutputTokens: number;
    cacheHitCalls: number;
    savedByCacheInputTokens: number;
    savedByCacheOutputTokens: number;
    provenance: {
      reported: number;
      estimated: number;
      unknown: number;
    };
    cacheScope: "run" | "version" | "off" | (string & {}) | null;
    cacheLookups: {
      hits: number;
      misses: number;
      off: number;
    };
    byStep: Array<{
      stepId: string;
      billedCalls: number;
      /** Billed calls whose provider reported no counts. They are not in the sums, and never estimated. */
      unreportedCalls: number;
      billedInputTokens: number;
      billedOutputTokens: number;
      billedCachedInputTokens: number;
      billedReasoningTokens: number;
      replayedCalls: number;
      savedByReplayInputTokens: number;
      savedByReplayOutputTokens: number;
      cacheHitCalls: number;
      savedByCacheInputTokens: number;
      savedByCacheOutputTokens: number;
      cacheLookups: {
        hits: number;
        misses: number;
        off: number;
      };
    }>;
    byModel: Array<{
      provider: string;
      model: string;
      billedCalls: number;
      /** Billed calls whose provider reported no counts. They are not in the sums, and never estimated. */
      unreportedCalls: number;
      billedInputTokens: number;
      billedOutputTokens: number;
      billedCachedInputTokens: number;
      billedReasoningTokens: number;
      replayedCalls: number;
      savedByReplayInputTokens: number;
      savedByReplayOutputTokens: number;
      cacheHitCalls: number;
      savedByCacheInputTokens: number;
      savedByCacheOutputTokens: number;
    }>;
    budget: {
      tokensUsed: number;
      maxTokens: number | null;
      costUsd: number | null;
      maxCostUsd: number | null;
      unreportedCalls: number;
      unpricedCalls: number;
    } | null;
  };
}

export interface UsageSeries {
  from: string;
  to: string;
  totals: {
    billedCalls: number;
    /** Billed calls whose provider reported no counts. They are not in the sums, and never estimated. */
    unreportedCalls: number;
    billedInputTokens: number;
    billedOutputTokens: number;
    billedCachedInputTokens: number;
    billedReasoningTokens: number;
    replayedCalls: number;
    savedByReplayInputTokens: number;
    savedByReplayOutputTokens: number;
    cacheHitCalls: number;
    savedByCacheInputTokens: number;
    savedByCacheOutputTokens: number;
  };
  provenance: {
    reported: number;
    estimated: number;
    unknown: number;
  };
  days: Array<{
    /** A UTC day, YYYY-MM-DD. */
    day: string;
    billedCalls: number;
    /** Billed calls whose provider reported no counts. They are not in the sums, and never estimated. */
    unreportedCalls: number;
    billedInputTokens: number;
    billedOutputTokens: number;
    billedCachedInputTokens: number;
    billedReasoningTokens: number;
    replayedCalls: number;
    savedByReplayInputTokens: number;
    savedByReplayOutputTokens: number;
    cacheHitCalls: number;
    savedByCacheInputTokens: number;
    savedByCacheOutputTokens: number;
  }>;
  byModel: Array<{
    provider: string;
    model: string;
    billedCalls: number;
    /** Billed calls whose provider reported no counts. They are not in the sums, and never estimated. */
    unreportedCalls: number;
    billedInputTokens: number;
    billedOutputTokens: number;
    billedCachedInputTokens: number;
    billedReasoningTokens: number;
    replayedCalls: number;
    savedByReplayInputTokens: number;
    savedByReplayOutputTokens: number;
    cacheHitCalls: number;
    savedByCacheInputTokens: number;
    savedByCacheOutputTokens: number;
  }>;
}

export interface Workflow {
  id: string;
  name: string;
  description: string;
  createdAt: string;
}

export interface WorkflowStep {
  key: string;
  kind: "DETERMINISTIC" | "APPROVAL" | "TOOL" | "AGENT" | "REMOTE" | (string & {});
  handler: string;
  [field: string]: JsonValue;
}

export interface WorkflowVersion {
  id: string;
  workflowId: string;
  version: number;
  definition: {
    steps: WorkflowStep[];
    cacheScope?: "run" | "version" | "off" | (string & {});
  };
  definitionHash: string;
  createdAt: string;
}

export interface Limits {
  /** Null means unlimited. */
  limits: {
    maxOpenRuns: number | null;
    maxRunningSteps: number | null;
    maxTokensPerDay: number | null;
    maxTokensPerRun: number | null;
    requestsPerMinute: number | null;
  };
  /** Whether someone other than who started a run must decide its approvals. */
  separateApprovers: boolean;
  inUse: {
    openRuns: number;
    runningSteps: number;
    tokensToday: number;
  };
}

export interface ApiKey {
  id: string;
  name: string;
  scopes: Array<"runs:read" | "runs:write" | "workflows:write" | "approvals:decide" | "effects:reconcile" | "keys:manage" | "members:manage" | "audit:read" | "steps:execute" | "webhooks:manage" | (string & {})>;
  reviewerRoles: string[];
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  rotatedFrom: string | null;
}

export interface IssuedApiKey {
  key: ApiKey;
  /** Shown here and never again. */
  token: string;
}

export interface Member {
  /** Null for the owner, who cannot be changed or removed. */
  id: string | null;
  principalId: string;
  name: string;
  role: "viewer" | "developer" | "operator" | "reviewer" | "admin" | "owner" | (string & {});
  reviewerRoles: string[];
  joinedAt: string;
}

export interface Invitation {
  id: string;
  name: string;
  role: "viewer" | "developer" | "operator" | "reviewer" | "admin" | "owner" | (string & {});
  reviewerRoles: string[];
  createdBy: string;
  createdAt: string;
  expiresAt: string;
}

export interface WebhookEndpoint {
  id: string;
  url: string;
  description: string;
  /** Empty means all, later ones included. */
  events: Array<"run.succeeded" | "run.failed" | "run.cancelled" | "run.timed_out" | "run.budget_exceeded" | "run.needs_attention" | "approval.requested" | (string & {})>;
  /** While false, no events are recorded for it, and what is still pending waits. */
  enabled: boolean;
  createdBy: string;
  createdAt: string;
}

export interface IssuedWebhookEndpoint {
  endpoint: WebhookEndpoint;
  /** Verifies the signatures. Shown here and never again. */
  secret: string;
}

export interface WebhookDelivery {
  id: string;
  endpointId: string;
  eventId: string;
  eventType: "run.succeeded" | "run.failed" | "run.cancelled" | "run.timed_out" | "run.budget_exceeded" | "run.needs_attention" | "approval.requested" | "webhook.test" | (string & {});
  /** DEAD means every attempt failed. It is sent again only on request. */
  status: "PENDING" | "SUCCEEDED" | "DEAD" | (string & {});
  attemptCount: number;
  nextAttemptAt: string | null;
  lastAttemptAt: string | null;
  /** The HTTP status of the last answer, if there was one. */
  lastStatus: number | null;
  /** A code such as HTTP_500, OUTBOUND_TIMEOUT or DESTINATION_NOT_ALLOWED. */
  lastError: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

export interface WebhookEvent {
  /** The same each time this event is sent. Use it to skip one that was handled already. */
  id: string;
  type: "run.succeeded" | "run.failed" | "run.cancelled" | "run.timed_out" | "run.budget_exceeded" | "run.needs_attention" | "approval.requested" | "webhook.test" | (string & {});
  /** When it happened. Events can arrive out of order. */
  timestamp: string;
  /** Ids and states only: ask the API for the rest. Empty for `webhook.test`. */
  data: {
    runId?: string;
    workflowId?: string;
    workflowVersionId?: string;
    /** The run's `publicStatus` when it happened. */
    status?: "QUEUED" | "RUNNING" | "RETRY_WAIT" | "WAITING_APPROVAL" | "NEEDS_ATTENTION" | "PAUSE_REQUESTED" | "PAUSED" | "CANCEL_REQUESTED" | "SUCCEEDED" | "FAILED" | "CANCELLED" | "TIMED_OUT" | "BUDGET_EXCEEDED" | (string & {});
    approvalId?: string;
    reviewerRole?: string;
    /** When the approval expires. */
    expiresAt?: string;
  };
}

export interface ClaimedStep {
  /** Names this claim in the calls that follow. */
  attemptId: string;
  runId: string;
  stepId: string;
  stepKey: string;
  handler: string;
  effectClass: "PURE" | "REPEATABLE_READ" | "RECEIVER_IDEMPOTENT_WRITE" | "TRANSACTIONAL_LOCAL_WRITE" | "RECONCILIABLE_WRITE" | "UNSAFE_WRITE" | (string & {});
  /** The run's input for the first step, otherwise what the step before returned. */
  input: JsonValue;
  attemptNo: number;
  maxAttempts: number;
  /** The same for every attempt at this step. Send it with an external write, so the receiver can tell a repeat. */
  idempotencyKey: string;
  /** The claim is lost this long after it was made, unless a heartbeat renews it. */
  leaseMs: number;
  leaseExpiresAt: string;
  /** When the attempt times out, whether or not the lease is renewed. */
  deadlineAt: string;
}

export interface SettledStep {
  attemptId: string;
  runId: string;
  /** UNKNOWN waits for someone to reconcile the write. CANCELLED means the run was cancelled and the result discarded. */
  stepStatus: "PENDING" | "READY" | "RUNNING" | "RETRY_WAIT" | "WAITING_APPROVAL" | "UNKNOWN" | "SUCCEEDED" | "FAILED" | "CANCELLED" | (string & {});
  nextAttemptAt: string | null;
}

export interface ApprovalList {
  approvals: Approval[];
}

export interface Done {
  status: "ok";
}

export interface Caller {
  id: string;
  roles: string[];
  scopes: Array<"runs:read" | "runs:write" | "workflows:write" | "approvals:decide" | "effects:reconcile" | "keys:manage" | "members:manage" | "audit:read" | "steps:execute" | "webhooks:manage" | (string & {})>;
  username?: string;
}

export interface OrganizationList {
  organizations: Array<{
    id: string;
    name: string;
    role: "viewer" | "developer" | "operator" | "reviewer" | "admin" | "owner" | (string & {});
    environments: Array<{
      id: string;
      name: string;
    }>;
  }>;
  current: {
    orgId: string;
    environmentId: string;
  } | null;
}

export interface WorkflowList {
  workflows: Array<{
    id: string;
    name: string;
    description: string;
    createdAt: string;
    latestVersion: number | null;
    versionCount: number;
  }>;
}

export interface WorkflowDetail {
  id: string;
  name: string;
  description: string;
  createdAt: string;
  versions: Array<{
    id: string;
    version: number;
    stepCount: number;
    providers: string[];
    steps: WorkflowStep[];
    createdAt: string;
  }>;
}

export interface RunEventList {
  events: RunEvent[];
}

export interface AttemptList {
  attempts: Attempt[];
}

export interface ToolExecutionList {
  executions: ToolExecution[];
}

export interface HarnessOperationList {
  operations: HarnessOperation[];
}

export interface DecisionResult {
  replayed: boolean;
  run: Run;
  approvals: Approval[];
}

export interface StepClaim {
  step: ClaimedStep | null;
}

export interface StepLease {
  attemptId: string;
  leaseMs: number;
  leaseExpiresAt: string;
}

export interface ApiKeyList {
  keys: ApiKey[];
}

export interface WebhookEndpointList {
  endpoints: WebhookEndpoint[];
}

export interface WebhookDeliveryList {
  deliveries: WebhookDelivery[];
  nextCursor: string | null;
}

export interface MemberList {
  members: Member[];
}

export interface MemberChange {
  member: Member;
  invitationsRevoked: number;
  /** API keys this person created that still work. */
  activeKeys: Array<{
    id: string;
    name: string;
  }>;
}

export interface MemberRemoval {
  invitationsRevoked: number;
  /** API keys this person created that still work. */
  activeKeys: Array<{
    id: string;
    name: string;
  }>;
  keysRevoked: number;
}

export interface InvitationList {
  invitations: Invitation[];
}

export interface IssuedInvitation {
  invitation: Invitation;
  /** Works once. Shown here and never again. */
  token: string;
}

export interface Membership {
  member: Member;
  orgId: string;
  environmentId: string;
}

export interface AuditLog {
  entries: Array<{
    id: string;
    actorId: string | null;
    action: string;
    target: string | null;
    detail: JsonValue;
    address: string | null;
    requestId: string | null;
    createdAt: string;
  }>;
  nextCursor: string | null;
}

export type CreateWorkflowRequest = {
  name: string;
  /** Default: "" */
  description?: string | undefined;
};

export type CreateWorkflowVersionRequest = {
  version?: number | undefined;
  /** Default: {"steps":[{"key":"generate-summary","kind":"DETERMINISTIC","handler":"generate-summary"},{"key":"finalize","kind":"DETERMINISTIC","handler":"finalize"}]} */
  definition?: {
    steps: Array<{
      key: string;
      /** Default: "DETERMINISTIC" */
      kind?: "DETERMINISTIC" | undefined;
      handler: "generate-summary" | "finalize" | "select-aws-sources" | "select-azure-sources" | "select-gcp-sources" | "collect-sources" | "generate-cloud-report" | (string & {});
    } | {
      key: string;
      kind: "APPROVAL";
      handler: "approval";
      reviewerRole: string;
      expiresAfterMs: number;
    } | {
      key: string;
      kind: "TOOL";
      handler: "publish-report" | "publish-approved-report" | (string & {});
      /** Default: "1" */
      toolVersion?: string | undefined;
      effectClass: "RECEIVER_IDEMPOTENT_WRITE" | "UNSAFE_WRITE";
    } | {
      key: string;
      kind: "AGENT";
      handler: "agent";
      provider: string;
      model: string;
      instructions: string;
      /** Default: [] */
      allowedTools?: string[] | undefined;
      /** Default: 10 */
      maxTurns?: number | undefined;
      maxOutputTokens?: number | undefined;
      temperature?: number | undefined;
      seed?: number | undefined;
      outputKey?: string | undefined;
      inputs?: string[] | undefined;
    } | {
      key: string;
      kind: "REMOTE";
      handler: string;
      effectClass: "PURE" | "REPEATABLE_READ" | "RECEIVER_IDEMPOTENT_WRITE" | "UNSAFE_WRITE";
      /** Default: 60000 */
      timeoutMs?: number | undefined;
    }>;
    cacheScope?: "run" | "version" | "off" | undefined;
  } | undefined;
};

export type CreateRunRequest = {
  workflowVersionId: string;
  input: object;
  creationKey?: string | undefined;
  /** Default: 300000 */
  deadlineMs?: number | undefined;
  /** Default: {"maxAttempts":3,"initialBackoffMs":1000,"multiplier":2,"maxBackoffMs":30000} */
  retryPolicy?: {
    /** Default: 3 */
    maxAttempts?: number | undefined;
    /** Default: 1000 */
    initialBackoffMs?: number | undefined;
    /** Default: 2 */
    multiplier?: number | undefined;
    /** Default: 30000 */
    maxBackoffMs?: number | undefined;
  } | undefined;
  maxTokens?: number | undefined;
  maxCostUsd?: number | undefined;
};

export type ListRunsQuery = {
  /** Default: 50 */
  limit?: number | undefined;
  /**
   * Use `cursor`, which costs the same on every page.
   * Default: 0
   * @deprecated
   */
  offset?: number | undefined;
  /** `nextCursor` of the previous page. */
  cursor?: string | undefined;
  /** Values of `publicStatus`, separated by commas, such as RUNNING,WAITING_APPROVAL. */
  status?: string | undefined;
  workflowId?: string | undefined;
  /** Created at or after. */
  from?: string | undefined;
  /** Created before. */
  to?: string | undefined;
};

export type ListPendingApprovalsQuery = {
  runId?: string | undefined;
};

export type DecideApprovalRequest = {
  decisionRequestId: string;
  decision: "APPROVE" | "REJECT";
  proposalHash: string;
  payloadHash: string;
};

export type ReconcileToolExecutionRequest = {
  resolution: "CONFIRM_SUCCEEDED" | "FAIL_FINAL";
  receiverId?: string | undefined;
  receipt?: object | undefined;
};

export type ClaimStepRequest = {
  workerId: string;
  handlers: string[];
  /** Default: 60000 */
  leaseMs?: number | undefined;
};

export type HeartbeatStepRequest = {
  /** Default: 60000 */
  leaseMs?: number | undefined;
};

export type CompleteStepRequest = {
  output: object;
};

export type FailStepRequest = {
  /** Default: "STEP_FAILED" */
  code?: string | undefined;
  message: string;
  retryable: boolean;
  retryAfterMs?: number | undefined;
  /** Default: "UNKNOWN" */
  effect?: "NONE" | "UNKNOWN" | undefined;
};

export type GetUsageQuery = {
  /** 30 days before `to` unless given, at most 92. */
  from?: string | undefined;
  /** Now unless given. */
  to?: string | undefined;
};

export type CreateApiKeyRequest = {
  name: string;
  role?: "viewer" | "developer" | "operator" | "reviewer" | "worker" | "admin" | undefined;
  scopes?: Array<"runs:read" | "runs:write" | "workflows:write" | "approvals:decide" | "effects:reconcile" | "keys:manage" | "members:manage" | "audit:read" | "steps:execute" | "webhooks:manage"> | undefined;
  /** Default: [] */
  reviewerRoles?: string[] | undefined;
  expiresAt?: string | undefined;
};

export type RotateApiKeyRequest = {
  /** Default: 86400000 */
  overlapMs?: number | undefined;
};

export type CreateWebhookEndpointRequest = {
  url: string;
  /** Default: "" */
  description?: string | undefined;
  /** Default: [] */
  events?: Array<"run.succeeded" | "run.failed" | "run.cancelled" | "run.timed_out" | "run.budget_exceeded" | "run.needs_attention" | "approval.requested"> | undefined;
  /** Default: true */
  enabled?: boolean | undefined;
};

export type ChangeWebhookEndpointRequest = {
  url?: string | undefined;
  description?: string | undefined;
  events?: Array<"run.succeeded" | "run.failed" | "run.cancelled" | "run.timed_out" | "run.budget_exceeded" | "run.needs_attention" | "approval.requested"> | undefined;
  enabled?: boolean | undefined;
};

export type RotateWebhookSecretRequest = {
  /** Default: 86400000 */
  overlapMs?: number | undefined;
};

export type ListWebhookDeliveriesQuery = {
  /** Default: 50 */
  limit?: number | undefined;
  /** `nextCursor` of the previous page. */
  cursor?: string | undefined;
  status?: "PENDING" | "SUCCEEDED" | "DEAD" | undefined;
};

export type ChangeMemberRequest = {
  role: "viewer" | "developer" | "operator" | "reviewer" | "admin";
  reviewerRoles: string[];
};

export type RemoveMemberQuery = {
  /**
   * Whether to revoke the API keys they created too.
   * Default: "false"
   */
  revokeKeys?: "true" | "false" | undefined;
};

export type CreateInvitationRequest = {
  name: string;
  role: "viewer" | "developer" | "operator" | "reviewer" | "admin";
  /** Default: [] */
  reviewerRoles?: string[] | undefined;
  /** Default: 604800000 */
  expiresInMs?: number | undefined;
};

export type AcceptInvitationRequest = {
  token: string;
};

export type ListAuditLogQuery = {
  /** Default: 50 */
  limit?: number | undefined;
  /** `nextCursor` of the previous page. */
  cursor?: string | undefined;
};

/** Every operation of the `/v1` API. */
export abstract class Operations {
  protected abstract send<Answer>(
    method: string, path: string, given: { id?: string; query?: object | undefined; body?: object | undefined }, options?: RequestOptions,
  ): Promise<Answer>;

  /** Who the caller is, and what they may do. */
  getCaller(options?: RequestOptions): Promise<Caller> {
    return this.send("GET", "/me", {}, options);
  }

  /**
   * Where the caller can act.
   * An API key belongs to one environment and is refused.
   */
  listOrganizations(options?: RequestOptions): Promise<OrganizationList> {
    return this.send("GET", "/organizations", {}, options);
  }

  /**
   * Create a workflow.
   * Needs the scope `workflows:write`.
   */
  createWorkflow(body: CreateWorkflowRequest, options?: RequestOptions): Promise<Workflow> {
    return this.send("POST", "/workflows", { body }, options);
  }

  /**
   * List workflows, newest first.
   * Needs the scope `runs:read`.
   */
  listWorkflows(options?: RequestOptions): Promise<WorkflowList> {
    return this.send("GET", "/workflows", {}, options);
  }

  /**
   * A workflow with its versions.
   * Needs the scope `runs:read`.
   */
  getWorkflow(id: string, options?: RequestOptions): Promise<WorkflowDetail> {
    return this.send("GET", "/workflows/{id}", { id }, options);
  }

  /**
   * Register a version of a workflow.
   * A version cannot be changed. A `version` or a definition that already exists answers 409. Without `version`, the answer is the version that has this definition, or else a new one with the next number.
   * Needs the scope `workflows:write`.
   */
  createWorkflowVersion(id: string, body?: CreateWorkflowVersionRequest, options?: RequestOptions): Promise<WorkflowVersion> {
    return this.send("POST", "/workflows/{id}/versions", { id, body }, options);
  }

  /**
   * Start a run.
   * Repeating a `creationKey` with the same body answers with the run it started before. With a different body it answers 409.
   * Needs the scope `runs:write`.
   */
  createRun(body: CreateRunRequest, options?: RequestOptions): Promise<Run> {
    return this.send("POST", "/runs", { body }, options);
  }

  /**
   * List runs, newest first.
   * Needs the scope `runs:read`.
   */
  listRuns(query?: ListRunsQuery, options?: RequestOptions): Promise<RunList> {
    return this.send("GET", "/runs", { query }, options);
  }

  /**
   * A run with its steps.
   * Needs the scope `runs:read`.
   */
  getRun(id: string, options?: RequestOptions): Promise<Run> {
    return this.send("GET", "/runs/{id}", { id }, options);
  }

  /**
   * Pause a run.
   * A step that is running finishes and is kept.
   * Needs the scope `runs:write`.
   */
  pauseRun(id: string, options?: RequestOptions): Promise<Run> {
    return this.send("POST", "/runs/{id}/pause", { id }, options);
  }

  /**
   * Resume a paused run.
   * Needs the scope `runs:write`.
   */
  resumeRun(id: string, options?: RequestOptions): Promise<Run> {
    return this.send("POST", "/runs/{id}/resume", { id }, options);
  }

  /**
   * Cancel a run.
   * The result of a step that is running is discarded.
   * Needs the scope `runs:write`.
   */
  cancelRun(id: string, options?: RequestOptions): Promise<Run> {
    return this.send("POST", "/runs/{id}/cancel", { id }, options);
  }

  /**
   * What happened in a run, in order.
   * Needs the scope `runs:read`.
   */
  listRunEvents(id: string, options?: RequestOptions): Promise<RunEventList> {
    return this.send("GET", "/runs/{id}/history", { id }, options);
  }

  /**
   * Every attempt at the steps of a run.
   * Needs the scope `runs:read`.
   */
  listRunAttempts(id: string, options?: RequestOptions): Promise<AttemptList> {
    return this.send("GET", "/runs/{id}/attempts", { id }, options);
  }

  /**
   * The approvals of a run.
   * Needs the scope `runs:read`.
   */
  listRunApprovals(id: string, options?: RequestOptions): Promise<ApprovalList> {
    return this.send("GET", "/runs/{id}/approvals", { id }, options);
  }

  /**
   * The external writes of a run.
   * Needs the scope `runs:read`.
   */
  listRunToolExecutions(id: string, options?: RequestOptions): Promise<ToolExecutionList> {
    return this.send("GET", "/runs/{id}/tool-executions", { id }, options);
  }

  /**
   * The model and tool calls of a run's agent steps.
   * Needs the scope `runs:read`.
   */
  listRunHarnessOperations(id: string, options?: RequestOptions): Promise<HarnessOperationList> {
    return this.send("GET", "/runs/{id}/harness-operations", { id }, options);
  }

  /**
   * Tokens a run was billed for and saved, and its budget.
   * Needs the scope `runs:read`.
   */
  getRunUsage(id: string, options?: RequestOptions): Promise<RunUsage> {
    return this.send("GET", "/runs/{id}/usage", { id }, options);
  }

  /**
   * Pending approvals the caller's reviewer roles can decide.
   * Needs the scope `runs:read`.
   */
  listPendingApprovals(query?: ListPendingApprovalsQuery, options?: RequestOptions): Promise<ApprovalList> {
    return this.send("GET", "/approvals", { query }, options);
  }

  /**
   * Approve or reject.
   * Also needs the reviewer role the approval names. The hashes bind the decision to what was reviewed. Repeating a `decisionRequestId` answers with the recorded decision.
   * Needs the scope `approvals:decide`.
   */
  decideApproval(id: string, body: DecideApprovalRequest, options?: RequestOptions): Promise<DecisionResult> {
    return this.send("POST", "/approvals/{id}/decisions", { id, body }, options);
  }

  /**
   * Settle an external write whose outcome is unknown.
   * Confirming needs both `receiverId` and `receipt`. For a remote step, `receipt` becomes what the step returned.
   * Needs the scope `effects:reconcile`.
   */
  reconcileToolExecution(id: string, body: ReconcileToolExecutionRequest, options?: RequestOptions): Promise<Run> {
    return this.send("POST", "/tool-executions/{id}/reconcile", { id, body }, options);
  }

  /**
   * Claim the oldest ready remote step.
   * `step` is null when no step with one of these handlers is ready, or the environment runs as many steps as it may. Then wait before asking again: a second is enough, and requests are limited per environment.
   * Needs the scope `steps:execute`.
   */
  claimStep(body: ClaimStepRequest, options?: RequestOptions): Promise<StepClaim> {
    return this.send("POST", "/step-attempts/claim", { body }, options);
  }

  /**
   * Renew a claim.
   * Send one every third of `leaseMs`. 409 means the claim is lost: stop the work, because its result would be refused.
   * Needs the scope `steps:execute`.
   */
  heartbeatStep(id: string, body?: HeartbeatStepRequest, options?: RequestOptions): Promise<StepLease> {
    return this.send("POST", "/step-attempts/{id}/heartbeat", { id, body }, options);
  }

  /**
   * Record what a claimed step returned.
   * `output` becomes the input of the next step. Repeating the call with the same output is safe. 409 means the claim is lost and nothing was recorded.
   * Needs the scope `steps:execute`.
   */
  completeStep(id: string, body: CompleteStepRequest, options?: RequestOptions): Promise<SettledStep> {
    return this.send("POST", "/step-attempts/{id}/complete", { id, body }, options);
  }

  /**
   * Record that a claimed step failed.
   * Runs it again if `retryable`, while attempts are left. A step declared `UNSAFE_WRITE` waits for someone to reconcile it instead, unless `effect` is `NONE`: nothing was written.
   * Needs the scope `steps:execute`.
   */
  failStep(id: string, body: FailStepRequest, options?: RequestOptions): Promise<SettledStep> {
    return this.send("POST", "/step-attempts/{id}/fail", { id, body }, options);
  }

  /**
   * Usage of the environment per UTC day.
   * Needs the scope `runs:read`.
   */
  getUsage(query?: GetUsageQuery, options?: RequestOptions): Promise<UsageSeries> {
    return this.send("GET", "/usage", { query }, options);
  }

  /**
   * The environment's limits, and how much of each is in use.
   * Needs the scope `runs:read`.
   */
  getLimits(options?: RequestOptions): Promise<Limits> {
    return this.send("GET", "/limits", {}, options);
  }

  /**
   * List API keys, without their secrets.
   * Needs the scope `keys:manage`.
   */
  listApiKeys(options?: RequestOptions): Promise<ApiKeyList> {
    return this.send("GET", "/api-keys", {}, options);
  }

  /**
   * Issue an API key.
   * Give either `role` or `scopes`. Nobody can grant more than they hold.
   * Needs the scope `keys:manage`.
   */
  createApiKey(body: CreateApiKeyRequest, options?: RequestOptions): Promise<IssuedApiKey> {
    return this.send("POST", "/api-keys", { body }, options);
  }

  /**
   * Replace an API key with one that grants the same.
   * Needs the scope `keys:manage`.
   */
  rotateApiKey(id: string, body?: RotateApiKeyRequest, options?: RequestOptions): Promise<IssuedApiKey> {
    return this.send("POST", "/api-keys/{id}/rotate", { id, body }, options);
  }

  /**
   * Revoke an API key at once.
   * Keys it created stay valid.
   * Needs the scope `keys:manage`.
   */
  revokeApiKey(id: string, options?: RequestOptions): Promise<ApiKey> {
    return this.send("DELETE", "/api-keys/{id}", { id }, options);
  }

  /**
   * List webhook endpoints, newest first.
   * Needs the scope `webhooks:manage`.
   */
  listWebhookEndpoints(options?: RequestOptions): Promise<WebhookEndpointList> {
    return this.send("GET", "/webhook-endpoints", {}, options);
  }

  /**
   * Have events sent to an address.
   * The address must use https and lead to the public internet. 409 if webhooks are off on this installation, or the environment has as many endpoints as it may.
   * Needs the scope `webhooks:manage`.
   */
  createWebhookEndpoint(body: CreateWebhookEndpointRequest, options?: RequestOptions): Promise<IssuedWebhookEndpoint> {
    return this.send("POST", "/webhook-endpoints", { body }, options);
  }

  /**
   * Change a webhook endpoint.
   * What is left out stays as it is. The secret stays the same.
   * Needs the scope `webhooks:manage`.
   */
  changeWebhookEndpoint(id: string, body?: ChangeWebhookEndpointRequest, options?: RequestOptions): Promise<WebhookEndpoint> {
    return this.send("PATCH", "/webhook-endpoints/{id}", { id, body }, options);
  }

  /**
   * Delete a webhook endpoint.
   * What was not delivered yet is dropped.
   * Needs the scope `webhooks:manage`.
   */
  deleteWebhookEndpoint(id: string, options?: RequestOptions): Promise<Done> {
    return this.send("DELETE", "/webhook-endpoints/{id}", { id }, options);
  }

  /**
   * Replace the secret of a webhook endpoint.
   * During the overlap, deliveries carry a signature for each secret.
   * Needs the scope `webhooks:manage`.
   */
  rotateWebhookSecret(id: string, body?: RotateWebhookSecretRequest, options?: RequestOptions): Promise<IssuedWebhookEndpoint> {
    return this.send("POST", "/webhook-endpoints/{id}/rotate-secret", { id, body }, options);
  }

  /**
   * Send a test event.
   * Queues a `webhook.test`, whatever events the endpoint asked for.
   * Needs the scope `webhooks:manage`.
   */
  testWebhookEndpoint(id: string, options?: RequestOptions): Promise<WebhookDelivery> {
    return this.send("POST", "/webhook-endpoints/{id}/test", { id }, options);
  }

  /**
   * What was sent to an endpoint, newest first.
   * Needs the scope `webhooks:manage`.
   */
  listWebhookDeliveries(id: string, query?: ListWebhookDeliveriesQuery, options?: RequestOptions): Promise<WebhookDeliveryList> {
    return this.send("GET", "/webhook-endpoints/{id}/deliveries", { id, query }, options);
  }

  /**
   * Send an event again.
   * With the same event id, at once, and with all its retries.
   * Needs the scope `webhooks:manage`.
   */
  redeliverWebhook(id: string, options?: RequestOptions): Promise<WebhookDelivery> {
    return this.send("POST", "/webhook-deliveries/{id}/redeliver", { id }, options);
  }

  /**
   * The owner and the members.
   * Needs the scope `members:manage`.
   */
  listMembers(options?: RequestOptions): Promise<MemberList> {
    return this.send("GET", "/members", {}, options);
  }

  /**
   * Change what a member may do.
   * Needs the scope `members:manage`.
   */
  changeMember(id: string, body: ChangeMemberRequest, options?: RequestOptions): Promise<MemberChange> {
    return this.send("PATCH", "/members/{id}", { id, body }, options);
  }

  /**
   * Remove a member at once.
   * Needs the scope `members:manage`.
   */
  removeMember(id: string, query?: RemoveMemberQuery, options?: RequestOptions): Promise<MemberRemoval> {
    return this.send("DELETE", "/members/{id}", { id, query }, options);
  }

  /**
   * List the open invitations.
   * Needs the scope `members:manage`.
   */
  listInvitations(options?: RequestOptions): Promise<InvitationList> {
    return this.send("GET", "/invitations", {}, options);
  }

  /**
   * Invite someone.
   * Nobody can grant more than they hold.
   * Needs the scope `members:manage`.
   */
  createInvitation(body: CreateInvitationRequest, options?: RequestOptions): Promise<IssuedInvitation> {
    return this.send("POST", "/invitations", { body }, options);
  }

  /**
   * Accept an invitation with an existing login.
   * An API key is refused.
   */
  acceptInvitation(body: AcceptInvitationRequest, options?: RequestOptions): Promise<Membership> {
    return this.send("POST", "/invitations/accept", { body }, options);
  }

  /**
   * Revoke an open invitation.
   * Needs the scope `members:manage`.
   */
  revokeInvitation(id: string, options?: RequestOptions): Promise<Done> {
    return this.send("DELETE", "/invitations/{id}", { id }, options);
  }

  /**
   * Access and administration, newest first.
   * Needs the scope `audit:read`.
   */
  listAuditLog(query?: ListAuditLogQuery, options?: RequestOptions): Promise<AuditLog> {
    return this.send("GET", "/audit-log", { query }, options);
  }
}
