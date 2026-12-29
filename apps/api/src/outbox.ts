import type { Database } from "@agentflow/db";
import { operationDeliveryId, operationJobSchema, type OperationJob } from "@agentflow/shared";
import type { Queue } from "bullmq";
import { assertQueueReachable, queueCommand } from "./deliveries.js";

export interface OutboxDispatcher {
  /** Publishes everything that is due, batch by batch. Returns how many rows were published. */
  dispatchOnce(): Promise<number>;
  start(): void;
  stop(): Promise<void>;
}

const batchSize = 100;

export function createOutboxDispatcher(
  database: Database,
  queue: Queue,
  pollMs: number,
): OutboxDispatcher {
  let timer: NodeJS.Timeout | undefined;
  let stopping = false;
  let activeDispatch: Promise<number> | undefined;

  /**
   * Takes the next due rows for this dispatcher by moving their next attempt into the future,
   * further each time. No lock is held while Redis answers: if this process dies first, the rows
   * are due again after that delay, and the job id keeps a second publish from queueing twice.
   */
  async function claimBatch() {
    const claimed = await database.query<{ id: string; payload_json: unknown; due_at: Date }>(
      `UPDATE outbox o
       SET delivery_attempts = o.delivery_attempts + 1,
         available_at = now() + LEAST(5000, 1000 * power(2, LEAST(o.delivery_attempts, 10))) * interval '1 millisecond'
       FROM (
         SELECT id, available_at FROM outbox
         WHERE published_at IS NULL AND failed_at IS NULL AND available_at <= now()
         ORDER BY available_at, id LIMIT $1
         FOR UPDATE SKIP LOCKED
       ) due
       WHERE o.id = due.id
       RETURNING o.id, o.payload_json, due.available_at AS due_at`,
      [batchSize],
    );
    return claimed.rows.sort((a, b) => a.due_at.getTime() - b.due_at.getTime());
  }

  async function publish(rows: Array<{ id: string; job: OperationJob }>): Promise<void> {
    const ids = rows.map((row) => row.id);
    try {
      await queueCommand(queue.addBulk(rows.map(({ job }) => ({
        name: queue.name,
        data: job,
        opts: {
          jobId: operationDeliveryId(job),
          attempts: 1,
          removeOnComplete: 100,
          removeOnFail: 100,
        },
      }))));
    } catch (error) {
      await database.query(
        "UPDATE outbox SET last_error = $2 WHERE id = ANY($1::uuid[])",
        [ids, error instanceof Error ? error.message : String(error)],
      );
      throw error;
    }
    await database.query(
      "UPDATE outbox SET published_at = COALESCE(published_at, now()), last_error = NULL WHERE id = ANY($1::uuid[])",
      [ids],
    );
  }

  async function dispatchOnce(): Promise<number> {
    let published = 0;
    // A queue failure ends the pass by throwing: the rest of the outbox would fail the same way.
    while (!stopping) {
      await assertQueueReachable(queue);
      const rows = await claimBatch();
      const publishable: Array<{ id: string; job: OperationJob }> = [];
      for (const row of rows) {
        const payload = operationJobSchema.safeParse(row.payload_json);
        if (payload.success) {
          publishable.push({ id: row.id, job: payload.data });
        } else {
          // No later attempt can succeed. Scheduling repair replaces the delivery from the step.
          console.error("Outbox row set aside: its payload is not a valid operation job", { outboxId: row.id });
          await database.query(
            "UPDATE outbox SET failed_at = now(), last_error = $2 WHERE id = $1",
            [row.id, payload.error.message.slice(0, 1_000)],
          );
        }
      }
      if (publishable.length > 0) await publish(publishable);
      published += publishable.length;
      if (rows.length < batchSize) break;
    }
    return published;
  }

  async function tick(): Promise<void> {
    if (stopping) return;
    activeDispatch = dispatchOnce();
    await activeDispatch.catch((error) => {
      console.error("Outbox dispatch failed", error);
    });
    activeDispatch = undefined;
    if (!stopping) timer = setTimeout(tick, pollMs);
  }

  return {
    dispatchOnce,
    start() {
      if (!timer && !stopping) timer = setTimeout(tick, 0);
    },
    async stop() {
      stopping = true;
      if (timer) clearTimeout(timer);
      await activeDispatch?.catch(() => undefined);
      await queue.close();
    },
  };
}
