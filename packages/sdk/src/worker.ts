// Runs REMOTE steps over /v1/step-attempts (ARCHITECTURE.md, Decision 3). examples/remote-worker.mjs is
// the reference for the protocol: change what happens on a lost claim or a shutdown in both.
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { AgentFlowError, type AgentFlowClient } from "./client.js";
import type { ClaimedStep, FailStepRequest, SettledStep } from "./generated.js";
import { mergeHandlers, StepError, type StepHandler } from "./workflow.js";

export interface WorkerOptions {
  /** Its token must be an API key with the role `worker`. */
  client: AgentFlowClient;
  /** Runs the handlers of these workflows. */
  workflows?: ReadonlyArray<{ readonly handlers: Readonly<Record<string, StepHandler>> }> | undefined;
  /** Handlers by name, for steps of workflows that are defined elsewhere. */
  handlers?: Readonly<Record<string, StepHandler>> | undefined;
  /** Shown with each attempt. The host and process id unless given. */
  workerId?: string | undefined;
  /** How long a claim holds without a heartbeat: 30 seconds unless given. Longer means fewer requests and slower recovery. */
  leaseMs?: number | undefined;
  /** How long to wait when there is no work: a second unless given. */
  pollMs?: number | undefined;
  /** Stop on SIGINT and SIGTERM. True unless given. */
  handleSignals?: boolean | undefined;
  logger?: { info(message: string): void; error(message: string): void } | undefined;
}

const requestTimeoutMs = 10_000;

/** Runs one step at a time. Start more workers, here or in other processes, to run more. */
export class Worker {
  readonly #client: AgentFlowClient;
  readonly #handlers: Map<string, StepHandler>;
  readonly #workerId: string;
  readonly #leaseMs: number;
  readonly #pollMs: number;
  readonly #handleSignals: boolean;
  readonly #logger: NonNullable<WorkerOptions["logger"]>;
  readonly #stopping = new AbortController();
  #started = false;

  constructor({
    client, workflows = [], handlers = {}, workerId = `${hostname()}-${process.pid}`.slice(-100),
    leaseMs = 30_000, pollMs = 1_000, handleSignals = true, logger = console,
  }: WorkerOptions) {
    this.#client = client;
    this.#handlers = new Map(Object.entries(mergeHandlers([...workflows.map((workflow) => workflow.handlers), handlers])));
    if (this.#handlers.size === 0) throw new TypeError("A worker needs at least one handler");
    this.#workerId = workerId;
    this.#leaseMs = leaseMs;
    this.#pollMs = pollMs;
    this.#handleSignals = handleSignals;
    this.#logger = logger;
  }

  /** Takes no more steps. `run` returns once the step in hand is finished. */
  stop(): void {
    this.#stopping.abort();
  }

  /** Works until `stop`. Throws if AgentFlow refuses this worker altogether, for example its key. */
  async run(): Promise<void> {
    if (this.#started) throw new Error("A worker runs once");
    this.#started = true;
    const stop = () => this.stop();
    const signals = this.#handleSignals ? ["SIGINT", "SIGTERM"] as const : [];
    for (const signal of signals) process.on(signal, stop);
    this.#logger.info(`${this.#workerId} takes steps for: ${[...this.#handlers.keys()].join(", ")}`);
    try {
      while (!this.#stopping.signal.aborted) {
        let waitMs = this.#pollMs;
        try {
          // Not cut short by `stop`: the claim could be made and its answer lost.
          const { step } = await this.#client.claimStep(
            { workerId: this.#workerId, handlers: [...this.#handlers.keys()], leaseMs: this.#leaseMs }, { timeoutMs: requestTimeoutMs },
          );
          if (step) {
            this.#logger.info(`${step.stepKey} attempt ${step.attemptNo}: claimed`);
            await this.#work(step);
            continue;
          }
        } catch (error) {
          if (!(error instanceof AgentFlowError) || [400, 401, 403].includes(error.status)) throw error;
          this.#logger.error(`Could not claim: ${error.message}`);
          waitMs = this.#waitAfter(error);
        }
        await sleep(waitMs, undefined, { signal: this.#stopping.signal }).catch(() => {});
      }
    } finally {
      for (const signal of signals) process.off(signal, stop);
    }
  }

  async #work({ input, ...step }: ClaimedStep): Promise<void> {
    const lost = new AbortController();
    // Three heartbeats to a lease, so one that gets lost does no harm.
    const heartbeat = setInterval(() => {
      this.#client.heartbeatStep(step.attemptId, { leaseMs: this.#leaseMs }, { timeoutMs: requestTimeoutMs }).catch((error: unknown) => {
        if (error instanceof AgentFlowError && error.status === 409) lost.abort(error);
      });
    }, this.#leaseMs / 3);
    const attempt = `${step.stepKey} attempt ${step.attemptNo}`;
    try {
      let output: object | undefined;
      let failure: FailStepRequest | undefined;
      try {
        output = await this.#handlers.get(step.handler)!(input, { ...step, signal: lost.signal });
      } catch (error) {
        // What the handler threw then is most likely that it was told to stop.
        lost.signal.throwIfAborted();
        failure = describeFailure(error);
        this.#logger.error(`${attempt} failed: ${failure.message}`);
      }
      const { stepStatus } = failure ? await this.#fail(step.attemptId, failure) : await this.#complete(step.attemptId, output!);
      this.#logger.info(`${attempt}: ${stepStatus}`);
    } catch (error) {
      this.#logger.error(`${attempt} is no longer ours: ${messageOf(error)}`);
    } finally {
      clearInterval(heartbeat);
    }
  }

  async #complete(attemptId: string, output: object): Promise<SettledStep> {
    try {
      return await this.#report(() => this.#client.completeStep(attemptId, { output }, { timeoutMs: requestTimeoutMs }));
    } catch (error) {
      if (error instanceof AgentFlowError && error.status !== 400 && error.status !== 413) throw error;
      // The claim still holds, and running the step again would return the same. No word on the effect: the handler ran.
      this.#logger.error(`The output cannot be recorded: ${messageOf(error)}`);
      return this.#fail(attemptId, describeFailure(new StepError(`The output cannot be recorded: ${messageOf(error)}`, { code: "INVALID_OUTPUT", retryable: false })));
    }
  }

  #fail(attemptId: string, failure: FailStepRequest): Promise<SettledStep> {
    return this.#report(() => this.#client.failStep(attemptId, failure, { timeoutMs: requestTimeoutMs }));
  }

  /** Sends a result until it is answered. Sending it twice is safe. A refusal (4xx) will not change, so it is not repeated. */
  async #report(send: () => Promise<SettledStep>): Promise<SettledStep> {
    for (;;) {
      try {
        return await send();
      } catch (error) {
        const passing = error instanceof AgentFlowError && (error.status < 400 || error.status >= 500 || error.status === 429);
        if (!passing || this.#stopping.signal.aborted) throw error;
        await sleep(this.#waitAfter(error), undefined, { signal: this.#stopping.signal }).catch(() => {});
      }
    }
  }

  #waitAfter(error: AgentFlowError): number {
    return Math.max(this.#pollMs, error.retryAfterMs ?? 0);
  }
}

const messageOf = (error: unknown) => String((error instanceof Error && error.message) || error);

function describeFailure(error: unknown): FailStepRequest {
  // PostgreSQL cannot store U+0000 or half of a surrogate pair, so the API refuses both.
  const message = messageOf(error).replaceAll("\0", "").slice(0, 1_000).toWellFormed().trim() || "The step failed";
  if (!(error instanceof StepError)) return { message, retryable: true };
  const { code, retryable, retryAfterMs, effect } = error;
  return { message, retryable, code, retryAfterMs, effect };
}
