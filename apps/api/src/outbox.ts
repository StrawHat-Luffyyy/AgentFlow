import type { Database } from "@agentflow/db";
import type { EnvironmentLimitDefaults } from "@agentflow/runtime";
import { operationDeliveryId, operationJobSchema, operationOfDelivery, type OperationJob } from "@agentflow/shared";
import type { Queue } from "bullmq";
import { assertQueueReachable, queueCommand } from "./deliveries.js";

export interface OutboxDispatcher {
  /** Fills the queue up to its present depth from what is due. Returns how many rows were published. */
  dispatchOnce(): Promise<number>;
  start(): void;
  stop(): Promise<void>;
}

/** The most deliveries the queue is given to hold, and so the most published at once. */
const maxDepth = 1_000;
/** Between passes while there is something to publish. */
const busyPollMs = 10;

/** Deliveries that can still be made. */
const held = "published_at IS NULL AND failed_at IS NULL";

/**
 * Hands ready steps to the queue, sharing it between environments (ARCHITECTURE.md, Decision 10).
 *
 * The queue is first in, first out, so whatever is in it delays everyone who comes later. It is
 * therefore kept only as long as the workers empty it between two passes, and the rest waits in the
 * outbox. Each free place goes to the environment with the least work running or queued.
 *
 * When workers free up together the queue can still end up holding more than they take, for as long
 * as their steps last. So a delivery goes to the front if its turn comes before that of the delivery
 * there. That one is not passed for ever: its turn comes nearer as its environment's steps finish.
 */
export function createOutboxDispatcher(
  database: Database,
  queue: Queue,
  pollMs: number,
  options: EnvironmentLimitDefaults & { /** The queue is never kept shorter than this. */ minDepth?: number } = {},
): OutboxDispatcher {
  const minDepth = options.minDepth ?? 1;
  let depth = minDepth;
  /** The last pass filled the queue, so more may be waiting in the outbox. */
  let filled = false;
  let timer: NodeJS.Timeout | undefined;
  let stopping = false;
  let activeDispatch: Promise<number> | undefined;

  /**
   * Takes the next due rows for this dispatcher by moving their next attempt into the future,
   * further each time. No lock is held while Redis answers: if this process dies first, the rows
   * are due again after that delay, and the job id keeps a second publish from queueing twice.
   */
  async function claimBatch(room: number, queuedSteps: string[], frontStep: string | undefined) {
    const claimed = await database.query<{ id: string; payload_json: unknown; turn: string; ahead: boolean; due_at: Date }>(
      `WITH RECURSIVE waiting AS (
         -- The environments with something to deliver, one index lookup each.
         (SELECT environment_id FROM outbox WHERE ${held} ORDER BY environment_id LIMIT 1)
         UNION ALL
         SELECT (SELECT o.environment_id FROM outbox o WHERE ${held} AND o.environment_id > w.environment_id
           ORDER BY o.environment_id LIMIT 1)
         FROM waiting w WHERE w.environment_id IS NOT NULL
       ), busy AS (
         -- Steps on customers' own workers count towards the limit, but take no turn from anyone here.
         SELECT environment_id, count(*) AS steps, count(*) FILTER (WHERE kind <> 'REMOTE') AS ours FROM (
           SELECT environment_id, kind FROM workflow_steps WHERE status = 'RUNNING'
           UNION ALL
           SELECT environment_id, kind FROM workflow_steps WHERE id = ANY($2::uuid[]) AND status = 'READY'
         ) work GROUP BY environment_id
       ), front AS (
         -- The turn of the delivery at the head of the queue, or 0 so that nothing comes before it.
         SELECT COALESCE((SELECT 1 + (SELECT count(*) FROM workflow_steps r WHERE r.status = 'RUNNING' AND r.kind <> 'REMOTE' AND r.environment_id = s.environment_id)
           FROM workflow_steps s WHERE s.id = $4::uuid AND s.status = 'READY'), 0) AS turn
       ), turns AS (
         -- An environment's next delivery takes its turn as if all its work in hand came before it.
         SELECT next.id, COALESCE(busy.ours, 0) + next.place AS turn, COALESCE(busy.ours, 0) + next.place < front.turn AS ahead,
           row_number() OVER (ORDER BY COALESCE(busy.ours, 0) + next.place, next.available_at, next.id) AS ordinal
         FROM front CROSS JOIN waiting
         JOIN environments e ON e.id = waiting.environment_id
         LEFT JOIN busy ON busy.environment_id = e.id
         CROSS JOIN LATERAL (
           SELECT id, available_at, row_number() OVER (ORDER BY available_at, id) AS place FROM outbox
           WHERE environment_id = e.id AND ${held} AND available_at <= now()
           ORDER BY available_at, id
           LIMIT LEAST(GREATEST($1::bigint, front.turn), GREATEST(0, COALESCE(e.max_running_steps, $3::integer, 2147483647) - COALESCE(busy.steps, 0)))
         ) next
       )
       UPDATE outbox o
       SET delivery_attempts = o.delivery_attempts + 1,
         available_at = now() + LEAST(5000, 1000 * power(2, LEAST(o.delivery_attempts, 10))) * interval '1 millisecond'
       FROM (
         SELECT outbox.id, outbox.available_at, turns.turn, turns.ahead FROM outbox JOIN turns ON turns.id = outbox.id
         -- Written so that it cannot use the index on held rows: with stale statistics PostgreSQL would
         -- read the whole backlog through it here instead of looking these few up by id.
         WHERE COALESCE(outbox.published_at, outbox.failed_at) IS NULL AND outbox.available_at <= now()
           AND (turns.ordinal <= $1 OR turns.ahead) AND turns.ordinal <= ${maxDepth}
         FOR UPDATE OF outbox SKIP LOCKED
       ) due
       WHERE o.id = due.id
       RETURNING o.id, o.payload_json, due.turn, due.ahead, due.available_at AS due_at`,
      [room, queuedSteps, options.maxRunningSteps ?? null, frontStep ?? null],
    );
    return claimed.rows.sort((a, b) => Number(a.turn) - Number(b.turn) || a.due_at.getTime() - b.due_at.getTime());
  }

  async function publish(rows: Array<{ id: string; job: OperationJob; ahead: boolean }>): Promise<void> {
    const ids = rows.map((row) => row.id);
    try {
      // Each one put at the front goes before the last, so those are added in reverse.
      const order = [...rows.filter((row) => row.ahead).reverse(), ...rows.filter((row) => !row.ahead)];
      await queueCommand(queue.addBulk(order.map(({ job, ahead }) => ({
        name: queue.name,
        data: job,
        opts: {
          jobId: operationDeliveryId(job),
          attempts: 1,
          lifo: ahead,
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
    await assertQueueReachable(queue);
    // Jobs are taken from the end of the list.
    const [queued, [front]] = await queueCommand(Promise.all([
      queue.getRanges(["waiting"], 0, maxDepth - 1), queue.getRanges(["waiting"], -1, -1),
    ]));
    // Longer when the workers have nearly run out of work, shorter when most of it is still there.
    if (queued.length * 4 < depth && filled) depth = Math.min(maxDepth, depth * 2);
    else if (queued.length * 4 > depth * 3) depth = Math.max(minDepth, Math.floor(depth / 2));
    const room = Math.max(0, depth - queued.length);

    const rows = await claimBatch(room, queued.flatMap((id) => operationOfDelivery(id) ?? []), front && operationOfDelivery(front));
    if (room > 0) filled = rows.length >= room;
    const publishable: Array<{ id: string; job: OperationJob; ahead: boolean }> = [];
    for (const row of rows) {
      const payload = operationJobSchema.safeParse(row.payload_json);
      if (payload.success) {
        publishable.push({ id: row.id, job: payload.data, ahead: row.ahead });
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
    return publishable.length;
  }

  async function tick(): Promise<void> {
    if (stopping) return;
    activeDispatch = dispatchOnce();
    const published = await activeDispatch.catch((error) => {
      console.error("Outbox dispatch failed", error);
      return 0;
    });
    activeDispatch = undefined;
    if (!stopping) timer = setTimeout(tick, published > 0 ? Math.min(busyPollMs, pollMs) : pollMs);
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
