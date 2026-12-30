import type { ClaimedStep, CreateWorkflowVersionRequest, JsonValue } from "./generated.js";

export type WorkflowDefinition = NonNullable<CreateWorkflowVersionRequest["definition"]>;
type StepDefinition = WorkflowDefinition["steps"][number];
type RemoteStepDefinition = Extract<StepDefinition, { kind: "REMOTE" }>;
type ApprovalStepDefinition = Extract<StepDefinition, { kind: "APPROVAL" }>;

/** What a value becomes when it travels as JSON: a Date arrives as a string. */
export type Json<Value> =
  Value extends { toJSON(): infer Sent } ? Json<Sent>
  : Value extends object ? { [Key in keyof Value]: Json<Value[Key]> }
  : Value;

/** What a handler knows of the step besides its input. */
export interface StepContext extends Omit<ClaimedStep, "input"> {
  /** Fires when the step is no longer this worker's. Stop then: another worker may have it, and the result would be refused. */
  readonly signal: AbortSignal;
}

/**
 * Runs a step and returns its output, an object that JSON can hold. The input's type is a promise of
 * the workflow, not a check: whoever starts a run chooses its input. An error it throws is tried again
 * while attempts are left, unless it is a StepError that says otherwise.
 */
export type StepHandler<Input = any, Output extends object = object> = (input: Input, step: StepContext) => Output | Promise<Output>;

export interface StepErrorOptions {
  /** Recorded with the failure, in capitals: `CARD_DECLINED`. */
  code?: string | undefined;
  /** Whether another attempt could succeed. True unless given. */
  retryable?: boolean | undefined;
  /** Wait at least this long before the next attempt. */
  retryAfterMs?: number | undefined;
  /**
   * `NONE`: nothing was written. Say so only if you know it. Without it, a failed `UNSAFE_WRITE` is
   * not tried again, and the run waits for someone to find out what happened.
   */
  effect?: "NONE" | undefined;
  cause?: unknown;
}

/** Thrown by a handler to say how its step failed. */
export class StepError extends Error {
  override readonly name = "StepError";
  readonly code: string | undefined;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;
  readonly effect: "NONE" | undefined;

  constructor(message: string, { code, retryable = true, retryAfterMs, effect, cause }: StepErrorOptions = {}) {
    super(message, { cause });
    if (code !== undefined && !/^[A-Z][A-Z0-9_]{0,99}$/.test(code)) throw new TypeError(`Not a failure code: ${code}`);
    this.code = code;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
    this.effect = effect;
  }
}

export interface OwnStep<Input, Output extends object> {
  /**
   * What workers ask for. It names code for the whole environment, not for this workflow: two workflows
   * may share a handler, but must not use one name for different code.
   */
  handler: string;
  /** The step's name in the workflow. The handler's unless given. */
  key?: string | undefined;
  /** Decides whether the step may run again after its worker disappeared: all but `UNSAFE_WRITE` do. */
  effectClass: RemoteStepDefinition["effectClass"];
  /** How long one attempt may take. A minute unless given. */
  timeoutMs?: number | undefined;
  run: StepHandler<Input, Output>;
}

/**
 * A workflow: data for AgentFlow (`definition`) and code for your workers (`handlers`). `Next` is what
 * the next step gets: the run's input first, then what the step before returned.
 */
export class WorkflowBuilder<Next> {
  constructor(
    readonly name: string,
    readonly description: string,
    readonly definition: WorkflowDefinition,
    readonly handlers: Readonly<Record<string, StepHandler>>,
  ) {}

  /** Adds a step that your own worker runs. */
  step<Output extends object>({ handler, key = handler, effectClass, timeoutMs, run }: OwnStep<Next, Output>): WorkflowBuilder<Json<Output>> {
    return this.#with(
      { key, kind: "REMOTE", handler, effectClass, ...(timeoutMs === undefined ? {} : { timeoutMs }) },
      mergeHandlers([this.handlers, { [handler]: run }]),
    );
  }

  /** Waits until someone with the reviewer role approves. The next step gets what this one got. */
  approval(step: Pick<ApprovalStepDefinition, "key" | "reviewerRole" | "expiresAfterMs">): WorkflowBuilder<Next> {
    return this.#with({ ...step, kind: "APPROVAL", handler: "approval" }, this.handlers);
  }

  /** Adds a step that AgentFlow's workers run, such as an `AGENT`. Name what it returns if later steps use it. */
  builtIn<Output extends object = { [key: string]: JsonValue }>(
    step: Exclude<StepDefinition, RemoteStepDefinition | ApprovalStepDefinition>,
  ): WorkflowBuilder<Output> {
    return this.#with(step, this.handlers);
  }

  #with<Output>(step: StepDefinition, handlers: Readonly<Record<string, StepHandler>>): WorkflowBuilder<Output> {
    return new WorkflowBuilder(this.name, this.description, { ...this.definition, steps: [...this.definition.steps, step] }, handlers);
  }
}

/** Starts a workflow without steps. Each method that adds one returns a new workflow. */
export function defineWorkflow<Input extends object = { [key: string]: JsonValue }>(
  { name, description = "", cacheScope }: { name: string; description?: string | undefined; cacheScope?: WorkflowDefinition["cacheScope"] },
): WorkflowBuilder<Input> {
  return new WorkflowBuilder(name, description, { steps: [], ...(cacheScope === undefined ? {} : { cacheScope }) }, {});
}

/** All handlers under their names. Refuses one name for two functions, since only one of them would ever run. */
export function mergeHandlers(sets: ReadonlyArray<Readonly<Record<string, StepHandler>>>): Record<string, StepHandler> {
  const merged = new Map<string, StepHandler>();
  for (const [name, handler] of sets.flatMap((set) => Object.entries(set))) {
    if ((merged.get(name) ?? handler) !== handler) throw new TypeError(`Two different handlers are called ${name}`);
    merged.set(name, handler);
  }
  return Object.fromEntries(merged);
}
