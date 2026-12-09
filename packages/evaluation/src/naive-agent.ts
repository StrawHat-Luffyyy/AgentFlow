/**
 * The naive agent scripts of the token-proof harness: the way agents are commonly written
 * without a workflow runtime. They run the nine reference steps top to bottom, call the LLM
 * provider directly, and keep everything in memory.
 *
 * - N0:         one fresh prompt per agent step, identical to AgentFlow's (same projected
 *               input, instructions, sampling). Proves per-call parity; any extra tokens are
 *               re-executed work.
 * - N0-history: one chat transcript for the whole run; every agent call resends it, so later
 *               calls also pay for earlier steps' prompts and replies (context bloat).
 * - N1:         N0 plus a JSON checkpoint file written after each completed step and resumed
 *               on restart: what a careful script author adds. No per-call journal, no lock.
 *
 * Failure handling is the usual one: retry a failed step up to three times (the whole step,
 * so the LLM is called again), and after a crash start the script again. Duplicate triggers
 * are not detected. Provider calls go through the same adapter and usage normalization as
 * every other system (MeasuredProvider), so provider-reported usage is directly comparable.
 */
import { randomInt, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { LLMMessage, LLMResponse } from "@agentflow/harness";
import { classifyOperationError } from "@agentflow/runtime";
import { projectAgentInput, type WorkflowStepDefinition } from "@agentflow/shared";
import {
  MeasuredProvider, createProvider, executeCommonOperation, mapProviderError,
  type Evidence, type RealSystem,
} from "./real-common.js";

export type NaiveMode = Extract<RealSystem, "N0" | "N0-history" | "N1">;
type AgentStep = Extract<WorkflowStepDefinition, { kind: "AGENT" }>;

interface Checkpoint { position: number; state: Record<string, unknown> }

export async function runNaiveAgent(options: {
  mode: NaiveMode;
  steps: readonly WorkflowStepDefinition[];
  initialInput: Record<string, unknown>;
  evidence: Evidence;
  retryMs: number;
}): Promise<Record<string, unknown>> {
  const { mode, steps, evidence } = options;
  const checkpointFile = mode === "N1"
    ? join(evidence.config.scratchDir ?? "evaluation-results/.naive-checkpoints", `${evidence.config.trialId}.json`)
    : null;

  // N1 resumes after the last completed step; N0 and N0-history always start at step 1.
  let state = options.initialInput;
  let start = 0;
  if (checkpointFile) {
    const saved = await readCheckpoint(checkpointFile);
    if (saved) { state = saved.state; start = saved.position + 1; }
  }

  // N0-history: the single growing conversation, only appended after a step succeeds.
  const transcript: LLMMessage[] = [];

  for (let position = start; position < steps.length; position++) {
    const step = steps[position]!;
    state = await withStepRetries(step.key, evidence, options.retryMs, () => step.kind === "AGENT"
      ? callAgentStep(step, state, mode, transcript, evidence)
      : executeCommonOperation(step, state, evidence));
    if (checkpointFile) {
      await writeCheckpoint(checkpointFile, { position, state });
      await evidence.event("reference-checkpoint", step.key);
    }
  }
  return state;
}

/** One LLM call per agent step (the reference agent steps allow no tools). */
async function callAgentStep(step: AgentStep, state: Record<string, unknown>, mode: NaiveMode,
  transcript: LLMMessage[], evidence: Evidence): Promise<Record<string, unknown>> {
  await evidence.boundary("before-operation", step.key);
  const prompt: LLMMessage = { role: "user", content: JSON.stringify(step.inputs ? projectAgentInput(state, step.inputs) : state) };
  const messages = mode === "N0-history" ? [...transcript, prompt] : [prompt];
  // Every reference agent step is a single call, so its turn is always 1 (the transcript's
  // earlier assistant replies belong to other steps).
  const provider = new MeasuredProvider(createProvider(evidence.config), evidence, () => 1);
  let response: LLMResponse;
  try {
    response = await provider.execute({
      model: step.model!, instructions: step.instructions!, messages, maxOutputTokens: step.maxOutputTokens!,
      ...(step.temperature === undefined ? {} : { temperature: step.temperature }),
      ...(step.seed === undefined ? {} : { seed: step.seed }),
    }, {
      runId: evidence.config.trialId, logicalOperationId: step.key, attemptId: randomUUID(),
      deadlineAt: new Date(Date.now() + 60_000),
    });
  } catch (error) {
    throw mapProviderError(error);
  }
  await evidence.boundary("after-provider-response", step.key, { turn: 1 });
  // The same logical point as AgentFlow's after-llm-journal-commit: the response is accepted
  // (here: held in memory) and the step has not finished yet. E9 fails the step here.
  await evidence.boundary("after-llm-journal-commit", step.key, { turn: 1 });
  if (mode === "N0-history") transcript.push(prompt, { role: "assistant", content: response.text });
  return { ...state, [step.outputKey!]: { content: response.text, finishReason: response.finishReason,
    provider: step.provider, model: response.resolvedModel, turns: 1 } };
}

/** Retry the whole step on a retryable error, like most hand-written agent loops. */
async function withStepRetries<T>(stepKey: string, evidence: Evidence, retryMs: number, run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try { return await run(); }
    catch (error) {
      const failure = classifyOperationError(error);
      await evidence.event("operation-error", stepKey, failure);
      if (failure.errorClass === "PERMANENT" || attempt === 3) throw error;
      await delay(Math.max(randomInt(retryMs * 2 ** (attempt - 1) + 1), failure.retryAfterMs ?? 0));
    }
  }
  throw new Error("Retry budget exhausted");
}

async function readCheckpoint(file: string): Promise<Checkpoint | null> {
  try { return JSON.parse(await readFile(file, "utf8")) as Checkpoint; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}

/** Write-then-rename, so a crash never leaves a half-written checkpoint. */
async function writeCheckpoint(file: string, checkpoint: Checkpoint): Promise<void> {
  await mkdir(join(file, ".."), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(checkpoint));
  await rename(temporary, file);
}
