// Members and invitations (AUDIT.md S-08; ARCHITECTURE.md, Decisions 2 and 8).
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createDatabase, migrate, type Database } from "@agentflow/db";
import { createApiKey, createInvitation, personalTenant, type TenantScope } from "../../packages/runtime/src/index.ts";
import { apiRoles, apiScopes, memberRoles, type ApiRole } from "@agentflow/shared";
import { Queue } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.ts";
import { redisConnection } from "../../apps/api/src/redis.ts";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "postgresql://agentflow:agentflow@localhost:5432/agentflow_test";
if (!/[-_]test$/.test(new URL(databaseUrl).pathname)) throw new Error("Integration tests need a database named *_test");
const suffix = randomUUID().slice(0, 8);
const owner = `m-owner-${suffix}`, plain = `m-plain-${suffix}`, guest = `m-guest-${suffix}`;
const password = "a long enough password";

let database: Database, queue: Queue, server: Server, baseUrl: string, shared: TenantScope, counter = 0;

/** A caller: a bearer token, or a session cookie, optionally asking for an environment. */
interface Caller { token?: string; cookie?: string; environment?: string }
async function call(who: Caller | string | null, method: string, path: string, body?: unknown) {
  const caller = typeof who === "string" ? { token: who } : who ?? {};
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(caller.token ? { authorization: `Bearer ${caller.token}` } : {}),
      ...(caller.cookie ? { cookie: caller.cookie } : {}),
      ...(caller.environment ? { "x-agentflow-environment": caller.environment } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() as any, cookie: response.headers.get("set-cookie")?.split(";")[0] };
}
const invite = async (role: ApiRole, extra: Record<string, unknown> = {}, who: Caller | string = owner) => {
  const invited = await call(who, "POST", "/invitations", { name: `for ${role}`, role, ...extra });
  expect(invited.status).toBe(201);
  return invited.body as { invitation: { id: string }; token: string };
};
/** Invites someone new, who creates an account and signs in. */
async function newMember(role: ApiRole, extra: Record<string, unknown> = {}) {
  const username = `person-${suffix}-${counter += 1}`;
  const joined = await call(null, "POST", "/auth/accept-invitation", { token: (await invite(role, extra)).token, username, password });
  expect(joined.status).toBe(201);
  const { cookie } = await call(null, "POST", "/auth/login", { username, password });
  return { cookie: cookie!, username, id: joined.body.user.id as string, memberId: joined.body.member.id as string };
}
const auditOf = async (action: string) =>
  ((await call(owner, "GET", "/audit-log?limit=100")).body.entries as any[]).filter((entry) => entry.action === action);

beforeAll(async () => {
  database = createDatabase(databaseUrl);
  await migrate(database);
  queue = new Queue(`members-${suffix}`, { connection: redisConnection(process.env.REDIS_URL ?? "redis://localhost:6379") });
  // Tokens equal the ids here, for short tests. The guest holds every role in an organisation of their own.
  const app = createApp(database, queue, [[owner, ["operator", "reviewer-a"]], [plain, []], [guest, ["operator", "reviewer-a"]]].map(([id, roles]) => ({
    id: id as string, roles: roles as string[], tokenHash: createHash("sha256").update(id as string).digest("hex"),
  })));
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  shared = await personalTenant(database, owner);
  await call(owner, "POST", "/workflows", { name: `shared-${suffix}` });
});
afterAll(async () => {
  server?.closeAllConnections();
  server?.close();
  await queue?.close();
  await database?.end();
});

describe("joining", () => {
  it("lets someone new create an account that starts in the organisation that invited them", async () => {
    const member = await newMember("developer");
    expect((await call(member, "GET", "/me")).body).toMatchObject({ id: member.id, username: member.username, scopes: apiRoles.developer, roles: [] });
    expect((await call(member, "GET", "/workflows")).body.workflows).toMatchObject([{ name: `shared-${suffix}` }]);
    const made = await call(member, "POST", "/workflows", { name: `by-member-${suffix}` });
    expect((await call(owner, "GET", `/workflows/${made.body.id}`)).status).toBe(200);
    expect((await call(member, "GET", "/organizations")).body).toMatchObject({
      organizations: [{ id: shared.orgId, role: "developer", environments: [{ id: shared.environmentId }] }], current: shared,
    });
    expect((await call(owner, "GET", "/members")).body.members).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: null, principalId: owner, role: "owner" }),
      expect.objectContaining({ id: member.memberId, name: member.username, role: "developer" }),
    ]));
  });

  it("gives each role exactly its scopes", async () => {
    for (const role of memberRoles) {
      expect([role, (await call(await newMember(role), "GET", "/me")).body.scopes]).toEqual([role, [...apiRoles[role]]]);
    }
    expect((await call(owner, "POST", "/invitations", { name: "x", role: "worker" })).status).toBe(400); // for keys only
  }, 30_000);

  it("adds an organisation to an existing login without carrying the roles they hold in their own", async () => {
    const before = (await call(guest, "GET", "/me")).body;
    expect((await call(guest, "POST", "/invitations/accept", { token: (await invite("viewer")).token })).status).toBe(200);
    expect((await call(guest, "GET", "/me")).body).toEqual(before);
    expect((await call(guest, "GET", "/workflows")).body.workflows).toEqual([]);

    const there = { token: guest, environment: shared.environmentId };
    expect((await call(there, "GET", "/me")).body).toMatchObject({ id: guest, roles: [], scopes: ["runs:read"] });
    expect((await call(there, "GET", "/workflows")).body.workflows.length).toBeGreaterThan(0);
    expect((await call(there, "POST", `/tool-executions/${randomUUID()}/reconcile`, { resolution: "FAIL_FINAL" })).status).toBe(403);
    expect((await call(there, "POST", "/workflows", { name: "no" })).status).toBe(403);
    expect((await call(guest, "GET", "/organizations")).body.organizations.map((entry: { role: string }) => entry.role)).toEqual(["owner", "viewer"]);
  });

  it("refuses an environment the caller does not belong to, whoever asks", async () => {
    const theirs = (await personalTenant(database, plain)).environmentId;
    const key = (await call(owner, "POST", "/api-keys", { name: "k", role: "admin" })).body.token;
    const member = await newMember("admin");
    for (const who of [{ token: owner }, { token: key }, { cookie: member.cookie }]) {
      for (const environment of [theirs, randomUUID()]) expect((await call({ ...who, environment }, "GET", "/runs")).status).toBe(404);
      expect((await call({ ...who, environment: "x" }, "GET", "/runs")).status).toBe(400);
      expect((await call({ ...who, environment: shared.environmentId.toUpperCase() }, "GET", "/runs")).status).toBe(200);
    }
  });

  it("uses a token once, even when two people try at the same moment, and stores only its hash", async () => {
    const { token } = await invite("viewer");
    const attempts = await Promise.all([1, 2, 3].map((n) =>
      call(null, "POST", "/auth/accept-invitation", { token, username: `race-${suffix}-${n}`, password })));
    expect(attempts.map((attempt) => attempt.status).sort()).toEqual([201, 404, 404]);
    expect((await database.query("SELECT 1 FROM web_users WHERE username LIKE $1", [`race-${suffix}-%`])).rowCount).toBe(1);
    for (const table of ["invitations", "audit_log"]) {
      expect((await database.query(`SELECT 1 FROM ${table} t WHERE to_jsonb(t)::text LIKE $1`, [`%${token.slice(4)}%`])).rowCount).toBe(0);
    }
  });

  it("refuses a dead or made-up token, and leaves the invitation usable after a mistake", async () => {
    const accept = (token: string, username = `other-${suffix}`, secret = password) =>
      call(null, "POST", "/auth/accept-invitation", { token, username, password: secret });
    expect((await accept(`afi_${"0".repeat(64)}`)).status).toBe(404);
    const revoked = await invite("viewer");
    expect((await call(owner, "DELETE", `/invitations/${revoked.invitation.id}`)).status).toBe(200);
    expect((await accept(revoked.token)).status).toBe(404);
    const expired = await invite("viewer");
    await database.query("UPDATE invitations SET expires_at = now() WHERE id = $1", [expired.invitation.id]);
    expect((await accept(expired.token)).status).toBe(404);

    const taken = await newMember("viewer");
    const { token, invitation } = await invite("viewer");
    expect((await accept(token, taken.username.toUpperCase())).status).toBe(409);
    expect((await accept(token, `other-${suffix}`, "short")).status).toBe(400);
    expect((await call(owner, "POST", "/invitations/accept", { token })).status).toBe(409);
    expect((await call(taken, "POST", "/invitations/accept", { token })).status).toBe(409);
    expect((await call(owner, "GET", "/invitations")).body.invitations.map((entry: { id: string }) => entry.id)).toContain(invitation.id);
    expect((await accept(token)).status).toBe(201);
    expect((await call(owner, "DELETE", `/invitations/${invitation.id}`)).status).toBe(409);
  });
});

describe("what members may hand out", () => {
  it("never exceeds what they hold, by inviting or by changing a role", async () => {
    const asked = (who: Caller | string, body: Record<string, unknown>) => call(who, "POST", "/invitations", { name: "x", ...body });
    expect((await asked(plain, { role: "admin" })).status).toBe(403); // holds no operator role
    expect((await asked(plain, { role: "developer" })).status).toBe(201);
    expect((await asked(owner, { role: "reviewer", reviewerRoles: ["reviewer-b"] })).status).toBe(403);
    expect((await asked(await newMember("developer"), { role: "viewer" })).status).toBe(403);

    const manager = (await call(owner, "POST", "/api-keys", { name: "m", scopes: ["members:manage", "runs:read"] })).body.token as string;
    expect((await asked(manager, { role: "developer" })).status).toBe(403);
    expect((await asked(manager, { role: "viewer" })).status).toBe(201);
    const viewer = await newMember("viewer");
    expect((await call(manager, "PATCH", `/members/${viewer.memberId}`, { role: "admin", reviewerRoles: [] })).status).toBe(403);
    const admin = await newMember("admin");
    expect((await call(admin, "PATCH", `/members/${admin.memberId}`, { role: "admin", reviewerRoles: ["reviewer-a"] })).status).toBe(403);
    expect((await call(manager, "POST", "/invitations/accept", { token: (await invite("admin")).token })).status).toBe(403);
  });

  it("changes a role from the next request on", async () => {
    const member = await newMember("viewer");
    expect((await call(member, "POST", "/workflows", { name: `early-${suffix}` })).status).toBe(403);
    expect((await call(owner, "PATCH", `/members/${member.memberId}`, { role: "developer", reviewerRoles: [] })).status).toBe(200);
    expect((await call(member, "POST", "/workflows", { name: `late-${suffix}` })).status).toBe(201);
    expect((await call(owner, "PATCH", `/members/${member.memberId}`, { role: "viewer" })).status).toBe(400); // says nothing of reviewer roles
  });

  it("lets an invited reviewer decide the steps that name their role", async () => {
    const workflow = (await call(owner, "POST", "/workflows", { name: `approval-${suffix}` })).body;
    const version = (await call(owner, "POST", `/workflows/${workflow.id}/versions`, { version: 1, definition: { steps: [
      { key: "review", kind: "APPROVAL", handler: "approval", reviewerRole: "reviewer-a", expiresAfterMs: 60_000 },
    ] } })).body;
    const run = (await call(owner, "POST", "/runs", { workflowVersionId: version.id, input: {} })).body;
    const approval = (await call(owner, "GET", `/runs/${run.id}/approvals`)).body.approvals[0];
    const decision = { decisionRequestId: randomUUID(), decision: "APPROVE", proposalHash: approval.proposalHash, payloadHash: approval.payloadHash };
    expect((await call(await newMember("reviewer"), "POST", `/approvals/${approval.id}/decisions`, decision)).status).toBe(403);
    const reviewer = await newMember("reviewer", { reviewerRoles: ["reviewer-a"] });
    expect((await call(reviewer, "GET", "/approvals")).body.approvals).toMatchObject([{ id: approval.id }]);
    const decided = await call(reviewer, "POST", `/approvals/${approval.id}/decisions`, decision);
    expect([decided.status, decided.body.approvals[0].decidedBy]).toEqual([200, reviewer.id]);
  });
});

describe("removing a member", () => {
  it("ends access at once and leaves an invited account nowhere to run anything", async () => {
    const member = await newMember("admin");
    expect((await call(member, "GET", "/runs")).status).toBe(200);
    expect((await call(owner, "DELETE", `/members/${member.memberId}`)).status).toBe(200);
    for (const [method, path, body] of [["GET", "/runs"], ["POST", "/workflows", { name: "x" }], ["GET", "/members"], ["POST", "/api-keys", { name: "x", role: "viewer" }]] as const) {
      expect([path, (await call(member, method, path, body)).status]).toEqual([path, 403]);
      expect([path, (await call({ ...member, environment: shared.environmentId }, method, path, body)).status]).toEqual([path, 404]);
    }
    expect((await call(member, "GET", "/organizations")).body).toEqual({ organizations: [], current: null });
    expect((await database.query("SELECT 1 FROM organizations WHERE personal_owner_id = $1", [member.id])).rowCount).toBe(0);
    expect((await call(null, "POST", "/auth/login", { username: member.username, password })).status).toBe(200);
    expect((await call(owner, "DELETE", `/members/${member.memberId}`)).status).toBe(404);

    // Invited again, with the login they already have.
    expect((await call(member, "POST", "/invitations/accept", { token: (await invite("viewer")).token })).status).toBe(200);
    expect((await call(member, "GET", "/me")).body.scopes).toEqual(["runs:read"]);
  });

  it("revokes the invitations they left open and names the keys that outlive them", async () => {
    const issue = async (who: Caller | string, body: Record<string, unknown>) => (await call(who, "POST", "/api-keys", { name: "k", ...body })).body;
    for (const revokeKeys of [false, true]) {
      const member = await newMember("admin");
      const first = await issue(member, { role: "admin" });
      const second = await issue(first.token, { role: "viewer" }); // issued by their key, so known to them as well
      const unrelated = await issue(owner, { role: "viewer" });
      const theirs = await invite("viewer", {}, member), throughKey = await invite("viewer", {}, first.token), other = await invite("viewer");
      const removed = (await call(owner, "DELETE", `/members/${member.memberId}${revokeKeys ? "?revokeKeys=true" : ""}`)).body;
      expect(removed).toMatchObject({ invitationsRevoked: 2, keysRevoked: revokeKeys ? 2 : 0 });
      expect(removed.activeKeys.map((key: { id: string }) => key.id)).toEqual(revokeKeys ? [] : [first.key.id, second.key.id]);
      for (const { token } of [first, second]) expect((await call(token, "GET", "/runs")).status).toBe(revokeKeys ? 401 : 200);
      expect((await call(unrelated.token, "GET", "/runs")).status).toBe(200);
      const open = (await call(owner, "GET", "/invitations")).body.invitations.map((entry: { id: string }) => entry.id);
      expect(open).toContain(other.invitation.id);
      for (const { invitation } of [theirs, throughKey]) expect(open).not.toContain(invitation.id);
    }
  });

  it("does the same for what a smaller role no longer allows", async () => {
    const member = await newMember("admin");
    const key = (await call(member, "POST", "/api-keys", { name: "k", role: "admin" })).body.key;
    const { invitation } = await invite("admin", {}, member);
    const changed = (await call(owner, "PATCH", `/members/${member.memberId}`, { role: "viewer", reviewerRoles: [] })).body;
    expect(changed).toMatchObject({ member: { role: "viewer" }, invitationsRevoked: 1, activeKeys: [{ id: key.id }] });
    expect((await call(owner, "DELETE", `/invitations/${invitation.id}`)).status).toBe(200);
  });

  it("refuses a request that began before the removal and grants after it", async () => {
    const member = await newMember("admin");
    await call(owner, "DELETE", `/members/${member.memberId}`);
    // What such a request still believes it may do.
    const stale = { scopes: apiScopes, reviewerRoles: [] };
    await expect(createApiKey(database, shared, { id: member.id }, stale, { name: "x", scopes: ["runs:read"], reviewerRoles: [], expiresAt: null }))
      .rejects.toThrow("no longer have access");
    await expect(createInvitation(database, shared, { id: member.id }, stale, { name: "x", role: "viewer", reviewerRoles: [], expiresInMs: 60_000 }))
      .rejects.toThrow("no longer have access");
  });

  it("never misses a key issued while the removal runs", async () => {
    for (let round = 0; round < 8; round += 1) {
      const member = await newMember("admin");
      const [removal, ...issued] = await Promise.all([
        call(owner, "DELETE", `/members/${member.memberId}`),
        ...Array.from({ length: 4 }, () => call(member, "POST", "/api-keys", { name: "k", role: "viewer" })),
      ]);
      const working = issued.filter((entry) => entry.status === 201).map((entry) => entry.body.key.id).sort();
      expect(removal.body.activeKeys.map((key: { id: string }) => key.id).sort()).toEqual(working);
      for (const entry of issued) expect([201, 403]).toContain(entry.status);
    }
  }, 30_000);
});

it("records who invited, joined, changed and removed whom, where the organisation can see it", async () => {
  const member = await newMember("viewer");
  await call(owner, "PATCH", `/members/${member.memberId}`, { role: "developer", reviewerRoles: [] });
  await call(owner, "DELETE", `/members/${member.memberId}`);
  await call(owner, "DELETE", `/invitations/${(await invite("viewer")).invitation.id}`);
  expect((await auditOf("MEMBER_INVITED"))[0]).toMatchObject({ actorId: owner, detail: { role: "viewer" } });
  expect((await auditOf("MEMBER_JOINED"))[0]).toMatchObject({ actorId: member.id, target: member.id });
  expect((await auditOf("SIGN_IN")).map((entry) => entry.actorId)).toContain(member.id);
  expect((await auditOf("MEMBER_CHANGED"))[0]).toMatchObject({ target: member.id, detail: { from: { role: "viewer" }, to: { role: "developer" } } });
  expect((await auditOf("MEMBER_REMOVED"))[0]).toMatchObject({ target: member.id, detail: { name: member.username } });
  expect(await auditOf("INVITATION_REVOKED")).not.toEqual([]);
});
