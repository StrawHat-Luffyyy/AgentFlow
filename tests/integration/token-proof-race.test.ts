import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { Queue } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import type { Credential } from "../../apps/api/src/auth.js";
import { redisConnection } from "../../apps/api/src/redis.js";
import { createDatabase, migrate, type Database } from "@agentflow/db";
import { installEvidenceSchema } from "../../packages/evaluation/src/real-common.js";
import { reserveTokens } from "../../packages/evaluation/src/token-pacer.js";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "postgresql://agentflow:agentflow@localhost:5432/agentflow_test";
const redisUrl = process.env.REDIS_URL ?? "redis://localhost:6379";
const suffix = randomUUID();
const ownerId = `token-proof-owner-${suffix}`;
const TOKEN = `token-proof-${suffix}`;
const credentials: Credential[] = [{ id: ownerId, tokenHash: createHash("sha256").update(TOKEN).digest("hex"), roles: [] }];

let database: Database;
let queue: Queue;
let server: Server;
let baseUrl: string;

const post = (path: string, body: unknown) => fetch(`${baseUrl}${path}`, {
  method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body),
});

beforeAll(async () => {
  if (!/(?:_|-)test$/.test(new URL(databaseUrl).pathname.slice(1))) throw new Error("Refusing to use a non-test database");
  database = createDatabase(databaseUrl);
  await migrate(database);
  await installEvidenceSchema(database);
  queue = new Queue(`token-proof-race-${suffix}`, { connection: redisConnection(redisUrl) });
  server = createApp(database, queue, credentials).listen(0);
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30_000);

afterAll(async () => {
  if (server) await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  await queue?.obliterate({ force: true }).catch(() => undefined);
  await queue?.close();
  await database?.query("DELETE FROM evaluation_token_reservations WHERE campaign LIKE $1", [`race-${suffix}%`]).catch(() => undefined);
  await database?.end();
});

describe("token pacer under concurrency", () => {
  it("never admits more than the limit within one window, even with simultaneous reservers", async () => {
    const campaign = `race-${suffix}`;
    const windowMs = 1_500;
    const limit = 7_000;
    const estimate = 3_000;
    const reservations = await Promise.all(Array.from({ length: 5 }, (_, index) =>
      reserveTokens(database, { campaign, opKey: `call#${index}`, estimate, limit, windowMs })));
    expect(reservations).toHaveLength(5);
    const rows = (await database.query<{ at_ms: string; tokens: number }>(
      `SELECT (extract(epoch FROM created_at) * 1000)::bigint AS at_ms, reserved_tokens AS tokens
       FROM evaluation_token_reservations WHERE campaign = $1 ORDER BY created_at`, [campaign])).rows
      .map((row) => ({ atMs: Number(row.at_ms), tokens: Number(row.tokens) }));
    // For every admission, the reservations inside its window (itself included) fit the limit.
    for (const admitted of rows) {
      const inWindow = rows.filter((row) => row.atMs <= admitted.atMs && row.atMs > admitted.atMs - windowMs);
      expect(inWindow.reduce((sum, row) => sum + row.tokens, 0)).toBeLessThanOrEqual(limit);
    }
    // 5 x 3000 at 7000 per window: at most 2 per window, so at least two calls had to wait.
    expect(reservations.filter((reservation) => reservation.waitedMs > 0).length).toBeGreaterThanOrEqual(3);
  }, 30_000);
});

describe("duplicate trigger race (D1-concurrent)", () => {
  it("two simultaneous submissions with one creation key create exactly one run", async () => {
    const workflow = await (await post("/workflows", { name: `token-proof-race-${suffix}` })).json() as { id: string };
    const version = await (await post(`/workflows/${workflow.id}/versions`, { version: 1, definition: { steps: [
      { key: "finalize", kind: "DETERMINISTIC", handler: "finalize" },
    ] } })).json() as { id: string };
    for (let round = 0; round < 5; round++) {
      const creationKey = `race-${suffix}-${round}`;
      const body = { workflowVersionId: version.id, creationKey, input: { round } };
      const [first, second] = await Promise.all([post("/runs", body), post("/runs", body)]);
      const responses = [{ status: first.status, body: await first.json() as { id?: string } }, { status: second.status, body: await second.json() as { id?: string } }];
      // Race-safe: never two runs. The loser gets the same run (201/200) or 409 CONFLICT.
      const stored = createHash("sha256").update(JSON.stringify([ownerId, creationKey])).digest("hex");
      const rows = await database.query<{ id: string }>("SELECT id FROM workflow_runs WHERE creation_key = $1", [stored]);
      expect(rows.rowCount).toBe(1);
      for (const response of responses) {
        expect([200, 201, 409]).toContain(response.status);
        if (response.status !== 409) expect(response.body.id).toBe(rows.rows[0]!.id);
      }
      expect(responses.some((response) => response.status !== 409)).toBe(true);
    }
  }, 30_000);
});
