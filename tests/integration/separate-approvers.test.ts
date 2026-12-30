// Separation of duties for approvals (AUDIT.md S-12; ARCHITECTURE.md, Decision 12): where the operator
// asks for it, whoever started a run cannot decide its approvals, in person or through an API key.
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createDatabase, migrate, withTenantTransaction, type Database } from "@agentflow/db";
import { createRun, personalTenant, setEnvironmentSettings, type TenantScope } from "../../packages/runtime/src/index.ts";
import { Queue } from "bullmq";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.ts";
import { redisConnection } from "../../apps/api/src/redis.ts";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "postgresql://agentflow:agentflow@localhost:5432/agentflow_test";
if (!/[-_]test$/.test(new URL(databaseUrl).pathname)) throw new Error("Integration tests need a database named *_test");
const suffix = randomUUID().slice(0, 8);
const owner = `s-owner-${suffix}`, colleague = `s-colleague-${suffix}`;

let database: Database, queue: Queue, server: Server, baseUrl: string, shared: TenantScope, versionId: string;

/** Tokens equal ids for people here. Everyone acts in the owner's organisation. */
async function call(token: string, method: string, path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-agentflow-environment": shared.environmentId },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() as any };
}
const separate = (separateApprovers: boolean) => setEnvironmentSettings(database, shared.environmentId, { separateApprovers });

interface Pending { runId: string; id: string; proposalHash: string; payloadHash: string }
const pendingOf = async (runId: string): Promise<Pending> => ({ ...(await call(owner, "GET", `/runs/${runId}/approvals`)).body.approvals[0], runId });
async function start(token: string): Promise<Pending> {
  const run = await call(token, "POST", "/runs", { workflowVersionId: versionId, input: {} });
  expect(run.status).toBe(201);
  return pendingOf(run.body.id);
}
const decide = (token: string, approval: Pending, decision = "APPROVE", decisionRequestId: string = randomUUID()) =>
  call(token, "POST", `/approvals/${approval.id}/decisions`,
    { decisionRequestId, decision, proposalHash: approval.proposalHash, payloadHash: approval.payloadHash });
const blockFor = async (token: string, approval: Pending): Promise<string | null> => {
  const listed = (await call(token, "GET", `/approvals?runId=${approval.runId}`)).body.approvals[0];
  const onRun = (await call(token, "GET", `/runs/${approval.runId}/approvals`)).body.approvals[0];
  expect(listed.decisionBlocked).toBe(onRun.decisionBlocked);
  return onRun.decisionBlocked;
};
async function issue(token: string): Promise<{ id: string; token: string }> {
  const issued = await call(token, "POST", "/api-keys", { name: "k", role: "admin", reviewerRoles: ["reviewer-a"] });
  expect(issued.status).toBe(201);
  return { id: issued.body.key.id, token: issued.body.token };
}
const rotate = async (token: string, id: string): Promise<string> => (await call(token, "POST", `/api-keys/${id}/rotate`, {})).body.token;

/** The one who starts is refused, sees why beforehand, and changes nothing by trying; the other may decide. */
async function expectSeparated(starter: string, same: string, other: string) {
  const approval = await start(starter);
  expect(await blockFor(same, approval)).toContain("someone else has to decide");
  for (const decision of ["APPROVE", "REJECT"]) {
    expect(await decide(same, approval, decision)).toMatchObject({ status: 403, body: { error: "FORBIDDEN", message: expect.stringContaining("someone else has to decide") } });
  }
  expect(await blockFor(other, approval)).toBeNull();
  expect((await decide(other, approval)).status).toBe(200);
}

beforeAll(async () => {
  database = createDatabase(databaseUrl);
  await migrate(database);
  queue = new Queue(`separate-${suffix}`, { connection: redisConnection(process.env.REDIS_URL ?? "redis://localhost:6379") });
  server = createApp(database, queue, [owner, colleague].map((id) => ({
    id, roles: ["operator", "reviewer-a"], tokenHash: createHash("sha256").update(id).digest("hex"),
  }))).listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  shared = await personalTenant(database, owner);
  const invited = await call(owner, "POST", "/invitations", { name: "colleague", role: "admin", reviewerRoles: ["reviewer-a"] });
  // Accepted from the colleague's own organisation: they are not a member of this one yet.
  const accepted = await fetch(`${baseUrl}/invitations/accept`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${colleague}` }, body: JSON.stringify({ token: invited.body.token }),
  });
  expect(accepted.status).toBe(200);
  const workflow = (await call(owner, "POST", "/workflows", { name: `separate-${suffix}` })).body;
  versionId = (await call(owner, "POST", `/workflows/${workflow.id}/versions`, { version: 1, definition: { steps: [
    { key: "review", kind: "APPROVAL", handler: "approval", reviewerRole: "reviewer-a", expiresAfterMs: 60_000 },
  ] } })).body.id;
});
afterAll(async () => {
  server?.closeAllConnections();
  server?.close();
  await queue?.close();
  await database?.end();
});

describe("without the setting, which is the default", () => {
  it("lets one person start a run and approve it", async () => {
    expect((await database.query("SELECT separate_approvers FROM environments WHERE id = $1", [shared.environmentId])).rows).toEqual([{ separate_approvers: false }]);
    const approval = await start(owner);
    expect(await blockFor(owner, approval)).toBeNull();
    expect((await decide(owner, approval)).status).toBe(200);
  });
});

describe("with separate approvers", () => {
  beforeEach(() => separate(true));

  it("refuses the owner on a run they started, and records it", async () => {
    await expectSeparated(owner, owner, colleague);
    const approval = await start(owner);
    const before = await call(owner, "GET", `/runs/${approval.runId}`);
    expect(before.body).toMatchObject({ startedBy: owner, publicStatus: "WAITING_APPROVAL" });
    expect((await decide(owner, approval)).status).toBe(403);
    expect((await call(owner, "GET", `/runs/${approval.runId}`)).body).toMatchObject({ publicStatus: "WAITING_APPROVAL", stateRevision: before.body.stateRevision });
    const denials = (await call(owner, "GET", "/audit-log?limit=100")).body.entries.filter((entry: any) => entry.action === "ACCESS_DENIED" && entry.actorId === owner);
    expect(denials).toMatchObject([{ // once a minute, like every other refusal
      target: "POST /approvals/:id/decisions", detail: { required: "someone other than who started the run", approvalId: expect.any(String) },
    }]);
  });

  it("refuses a member of someone else's organisation on a run they started there", () => expectSeparated(colleague, colleague, owner));

  it("sees through a person's own key, in both directions", async () => {
    const key = await issue(owner);
    await expectSeparated(owner, key.token, colleague);
    await expectSeparated(key.token, owner, colleague);
    await expectSeparated(key.token, key.token, colleague);
  });

  it("sees through a key created by their key, and between two keys of one person", async () => {
    const parent = await issue(owner), child = await issue(parent.token), sibling = await issue(owner);
    await expectSeparated(owner, child.token, colleague);
    await expectSeparated(child.token, owner, colleague);
    await expectSeparated(child.token, sibling.token, colleague);
  });

  it("counts a rotated key as belonging to its old holder and to whoever rotated it", async () => {
    const theirs = await issue(colleague);
    const rotated = await rotate(owner, theirs.id);
    for (const person of [owner, colleague]) {
      const approval = await start(person);
      expect((await decide(rotated, approval)).status).toBe(403);
    }
  });

  it("lets keys of different people decide on each other's runs", async () => {
    const mine = await issue(owner), theirs = await issue(colleague);
    const approval = await start(mine.token);
    expect(await blockFor(theirs.token, approval)).toBeNull();
    expect((await decide(theirs.token, approval)).body.approvals[0]).toMatchObject({ decidedBy: `key:${theirs.id}`, status: "APPROVED" });
  });

  it("still asks for the reviewer role first", async () => {
    const plain = (await call(owner, "POST", "/api-keys", { name: "k", role: "reviewer" })).body.token;
    expect((await decide(plain, await start(colleague))).body.message).toBe("This needs reviewer role reviewer-a");
  });

  it("tells the approvals in one list apart", async () => {
    const [mine, theirs] = [await start(owner), await start(colleague)];
    const listed = new Map<string, string | null>((await call(owner, "GET", "/approvals")).body.approvals.map((entry: any) => [entry.id, entry.decisionBlocked]));
    expect([listed.get(mine.id), listed.get(theirs.id)]).toEqual([expect.any(String), null]);
  });

  it("lets nobody decide when the starter is unknown, though the run can be cancelled", async () => {
    // What a run from before migration 0025 looks like.
    const run = await createRun(database, shared, { workflowVersionId: versionId, input: {}, startedBy: null as unknown as string });
    const approval = await pendingOf(run.id);
    for (const person of [owner, colleague]) {
      expect(await blockFor(person, approval)).toContain("does not record who did");
      expect((await decide(person, approval)).status).toBe(403);
    }
    expect((await call(owner, "POST", `/runs/${run.id}/cancel`)).status).toBe(200);
    await separate(false);
    expect((await decide(owner, await pendingOf((await createRun(database, shared, { workflowVersionId: versionId, input: {}, startedBy: null as unknown as string })).id))).status).toBe(200);
  });

  it("covers approvals already waiting when it is turned on, and keeps decisions already made", async () => {
    await separate(false);
    const [waiting, decided, requestId] = [await start(owner), await start(owner), randomUUID()];
    expect((await decide(owner, decided, "APPROVE", requestId)).status).toBe(200);
    await separate(true);
    expect((await decide(owner, waiting)).status).toBe(403);
    expect((await decide(owner, decided, "APPROVE", requestId)).body.replayed).toBe(true);
  });

  it("credits a run to whoever created it, not to someone repeating the request", async () => {
    const request = { workflowVersionId: versionId, input: {}, creationKey: `twice-${suffix}` };
    const key = await issue(owner);
    const run = (await call(key.token, "POST", "/runs", request)).body;
    expect((await call(colleague, "POST", "/runs", request)).body).toMatchObject({ id: run.id, startedBy: `key:${key.id}` });
    expect((await decide(owner, await pendingOf(run.id))).status).toBe(403);
    expect((await decide(colleague, await pendingOf(run.id))).status).toBe(200);
  });

  it("cannot be switched off, or the starter rewritten, by those it restricts", async () => {
    expect((await call(owner, "GET", "/limits")).body.separateApprovers).toBe(true);
    const { runId } = await start(owner);
    const asTenant = (sql: string) => withTenantTransaction(database, shared.environmentId, (transaction) => transaction.query(sql));
    await expect(asTenant("UPDATE environments SET separate_approvers = false")).rejects.toThrow("permission denied");
    await expect(asTenant(`UPDATE workflow_runs SET started_by = 'someone' WHERE id = '${runId}'`)).rejects.toMatchObject({ constraint: "run_starter_immutable" });
    const logged = await database.query(
      "SELECT actor_id, detail_json FROM audit_log WHERE action = 'LIMITS_CHANGED' AND environment_id = $1 ORDER BY id LIMIT 1", [shared.environmentId]);
    expect(logged.rows).toMatchObject([{ actor_id: null, detail_json: { from: { separateApprovers: false }, to: { separateApprovers: true } } }]);
  });
});
