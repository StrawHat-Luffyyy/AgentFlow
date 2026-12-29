import { operationDeliveryId, type OperationJob } from "@agentflow/shared";
import type { Queue } from "bullmq";
import { withTimeout } from "./limiter.js";

const answerTimeoutMs = 5_000;

/**
 * Throws unless Redis is connected now. BullMQ otherwise holds commands back until Redis returns,
 * so a caller that did not check would wait, and add to that backlog on every attempt.
 */
export async function assertQueueReachable(queue: Queue): Promise<void> {
  const client = await withTimeout(queue.client, answerTimeoutMs, "Redis");
  if (client.status !== "ready") throw new Error(`Redis is not connected (${client.status})`);
}

/** Runs a queue command that must not outlast a stalled connection. */
export async function queueCommand<T>(command: Promise<T>): Promise<T> {
  return withTimeout(command, answerTimeoutMs, "Redis");
}

const heldStates = new Set(["waiting", "prioritized", "delayed", "waiting-children", "paused"]);

/**
 * The ids of the deliveries this queue still holds for a worker. A finished job is not one of
 * them: its step is still ready, so the worker that took it never claimed the step. Neither is a
 * job a worker took more than `claimWithinMs` ago, since claiming is the first thing a worker does.
 */
export async function pendingDeliveries(
  queue: Queue,
  jobs: OperationJob[],
  claimWithinMs: number,
): Promise<ReadonlySet<string>> {
  await assertQueueReachable(queue);
  const held = await queueCommand(Promise.all(jobs.map(async (job) => {
    const id = operationDeliveryId(job);
    const state = await queue.getJobState(id);
    if (state !== "active") return heldStates.has(state) ? id : undefined;
    const takenAt = (await queue.getJob(id))?.processedOn;
    return takenAt !== undefined && Date.now() - takenAt < claimWithinMs ? id : undefined;
  })));
  return new Set(held.filter((id) => id !== undefined));
}
