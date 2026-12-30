// Sign-up, passwords and sign-in through a provider (ARCHITECTURE.md, Decisions 7 and 13).
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createDatabase, migrate, type Database } from "@agentflow/db";
import { apiScopes } from "@agentflow/shared";
import { Queue } from "bullmq";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountFeatures } from "../../apps/api/src/account-routes.ts";
import { createApp } from "../../apps/api/src/app.ts";
import { ensureAdminUser } from "../../apps/api/src/auth.ts";
import type { Mail } from "../../apps/api/src/mailer.ts";
import { createOidcClient } from "../../apps/api/src/oidc.ts";
import { redisConnection } from "../../apps/api/src/redis.ts";
import { findAccount, issuePasswordReset } from "../../packages/runtime/src/index.ts";
import { startOidcProvider, type Person } from "../support/oidc-provider.ts";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "postgresql://agentflow:agentflow@localhost:5432/agentflow_test";
if (!/[-_]test$/.test(new URL(databaseUrl).pathname)) throw new Error("Integration tests need a database named *_test");
const suffix = randomUUID().slice(0, 8);
const owner = `acc-owner-${suffix}`, password = "a long enough password", webUrl = "http://console.test";

let database: Database, queue: Queue, provider: Awaited<ReturnType<typeof startOidcProvider>>, counter = 0;
const servers: Server[] = [];
const mails: Mail[] = [];
const newEmail = () => `person-${counter += 1}-${suffix}@example.com`;

/** An API with its own throttles, so that no test uses up another's allowance. */
async function api(features: Partial<AccountFeatures> = {}) {
  const app = createApp(database, queue, [{ id: owner, roles: ["operator", "reviewer-a"], tokenHash: createHash("sha256").update(owner).digest("hex") }], {
    accounts: {
      webUrl, mailer: { send: async (mail) => { mails.push(mail); } }, signUp: { password: true, oidc: true },
      oidc: { client: createOidcClient({ issuer: provider.issuer, clientId: "agentflow", clientSecret: "secret", redirectUrl: `${webUrl}/api/auth/oidc/callback` }), name: "Test ID" },
      ...features,
    },
  });
  const server = app.listen(0, "127.0.0.1");
  servers.push(server);
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${baseUrl}${path}`, {
      method, redirect: "manual", headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const cookies = response.headers.getSetCookie().map((cookie) => cookie.split(";")[0]!).filter((cookie) => !cookie.endsWith("="));
    return { status: response.status, body: await response.json().catch(() => null) as any, cookies, location: response.headers.get("location") };
  };
  const session = async (username: string, secret = password) => {
    const signedIn = await call("POST", "/auth/login", { username, password: secret });
    return { status: signedIn.status, cookie: signedIn.cookies[0] ?? "" };
  };
  /** Through the provider and back, in one browser. `cookie` is what it already holds. */
  async function throughProvider(person: Person, start: { url: string; cookies: string[] } | null = null, cookie = "") {
    provider.next = person;
    const begun = start ?? await call("POST", "/auth/oidc/start").then((answer) => ({ url: answer.body.url as string, cookies: answer.cookies }));
    const back = new URL((await fetch(begun.url, { redirect: "manual" })).headers.get("location")!);
    const jar = [...begun.cookies, cookie].filter(Boolean).join("; ");
    const landed = await call("GET", `/auth/oidc/callback${back.search}`, undefined, { cookie: jar });
    return { location: landed.location, session: landed.cookies.find((entry) => entry.startsWith("agentflow_session=")) ?? "", query: back.search, jar };
  }
  /** Someone with an account of their own, made by signing up. */
  async function signedUp() {
    const email = newEmail();
    await call("POST", "/auth/sign-up", { email });
    const token = await linkFor(email, "welcome");
    expect((await call("POST", "/auth/sign-up/complete", { token, password })).status).toBe(201);
    return { email, cookie: (await session(email)).cookie };
  }
  return { call, session, throughProvider, signedUp };
}
type Api = Awaited<ReturnType<typeof api>>;
let use: Api;

/** The token in the newest link sent to an address. Mail goes out after the answer. */
async function linkFor(email: string, page: string): Promise<string> {
  const find = () => mails.findLast((mail) => mail.to === email && mail.text.includes(`${webUrl}/${page}#token=`));
  await vi.waitFor(() => expect(find()).toBeDefined());
  return /#token=(\S+)/.exec(find()!.text)![1]!;
}
const actions = async (cookie: string) => ((await use.call("GET", "/audit-log?limit=100", undefined, { cookie })).body.entries as any[]).map((entry) => entry.action);

beforeAll(async () => {
  database = createDatabase(databaseUrl);
  await migrate(database);
  queue = new Queue(`accounts-${suffix}`, { connection: redisConnection(process.env.REDIS_URL ?? "redis://localhost:6379") });
  provider = await startOidcProvider();
});
beforeEach(async () => { mails.length = 0; provider.forge = {}; use = await api(); });
afterAll(async () => {
  for (const server of servers) { server.closeAllConnections(); server.close(); }
  await provider?.stop();
  await queue?.close();
  await database?.end();
});

describe("sign-up", () => {
  it("creates an account that owns one organisation, once its address is confirmed", async () => {
    const { email, cookie } = await use.signedUp();
    expect((await use.call("GET", "/me", undefined, { cookie })).body).toMatchObject({ username: email, scopes: apiScopes });
    expect((await use.call("GET", "/me/account", undefined, { cookie })).body).toMatchObject({ email, password: "set", provider: { connected: false } });
    expect((await use.call("GET", "/organizations", undefined, { cookie })).body.organizations).toMatchObject([{ role: "owner" }]);
    expect(await actions(cookie)).toEqual(["SIGN_IN", "ACCOUNT_CREATED"]);
  });

  it("answers the same for a taken address, and tells only its owner", async () => {
    const { email } = await use.signedUp();
    mails.length = 0;
    const fresh = await use.call("POST", "/auth/sign-up", { email: newEmail() });
    const taken = await use.call("POST", "/auth/sign-up", { email: email.toUpperCase() });
    expect([taken.status, taken.body]).toEqual([fresh.status, fresh.body]);
    await vi.waitFor(() => expect(mails.find((mail) => mail.to === email)?.text).toContain("There already is one"));
    expect(mails.find((mail) => mail.to === email)!.text).not.toContain("token=");
  });

  it("lets a link work once, for its own purpose only, and not after it expired", async () => {
    const email = newEmail();
    await use.call("POST", "/auth/sign-up", { email });
    const token = await linkFor(email, "welcome");
    expect((await use.call("POST", "/auth/password-reset/complete", { token, password })).status).toBe(404);
    expect((await use.call("POST", "/auth/sign-up/complete", { token, password: "too short" })).status).toBe(400);
    const both = await Promise.all([1, 2].map(() => use.call("POST", "/auth/sign-up/complete", { token, password })));
    expect(both.map((answer) => answer.status).sort()).toEqual([201, 404]);

    const late = newEmail();
    await use.call("POST", "/auth/sign-up", { email: late });
    const expired = await linkFor(late, "welcome");
    await database.query("UPDATE account_tokens SET expires_at = now() WHERE email = $1", [late]);
    expect((await use.call("POST", "/auth/sign-up/complete", { token: expired, password })).status).toBe(404);
  });

  it("keeps no usable token in the database", async () => {
    const email = newEmail();
    await use.call("POST", "/auth/sign-up", { email });
    const token = await linkFor(email, "welcome");
    const rows = await database.query("SELECT * FROM account_tokens WHERE email = $1", [email]);
    expect(rows.rowCount).toBe(1);
    expect(JSON.stringify(rows.rows)).not.toContain(token.slice(4));
  });

  it("is off unless the operator turns it on, and keeps to the domains they allow", async () => {
    const closed = await api({ signUp: { password: false, oidc: false } });
    expect((await closed.call("GET", "/auth/methods")).body).toEqual({ signUp: false, passwordReset: true, provider: { name: "Test ID", signUp: false } });
    expect((await closed.call("POST", "/auth/sign-up", { email: newEmail() })).status).toBe(404);
    // Also for a link sent before it was turned off.
    const email = newEmail();
    await use.call("POST", "/auth/sign-up", { email });
    expect((await closed.call("POST", "/auth/sign-up/complete", { token: await linkFor(email, "welcome"), password })).status).toBe(404);

    const limited = await api({ signUp: { password: true, oidc: true, domains: ["corp.example"] } });
    expect((await limited.call("POST", "/auth/sign-up", { email: newEmail() })).status).toBe(403);
    expect((await limited.call("POST", "/auth/sign-up", { email: `x@evil-corp.example` })).status).toBe(403);
    expect((await limited.call("POST", "/auth/sign-up", { email: `ok-${suffix}@corp.example` })).status).toBe(202);
  });

  it("sends one address only so many emails", async () => {
    const email = newEmail(), statuses = [];
    for (let index = 0; index < 6; index += 1) statuses.push((await use.call("POST", "/auth/sign-up", { email })).status);
    expect(statuses).toEqual([202, 202, 202, 202, 202, 429]);
  });

  it("keeps a username and an address from meaning two people", async () => {
    const { email } = await use.signedUp();
    const invited = await use.call("POST", "/invitations", { name: "x", role: "viewer" }, { authorization: `Bearer ${owner}` });
    expect((await use.call("POST", "/auth/accept-invitation", { token: invited.body.token, username: email.toUpperCase(), password })).status).toBe(409);
  });
});

describe("passwords", () => {
  /** An account made from an invitation, which has no address. */
  async function invited() {
    const { body } = await use.call("POST", "/invitations", { name: "x", role: "viewer" }, { authorization: `Bearer ${owner}` });
    const username = `member-${counter += 1}-${suffix}`;
    expect((await use.call("POST", "/auth/accept-invitation", { token: body.token, username, password })).status).toBe(201);
    return { username, cookie: (await use.session(username)).cookie };
  }

  it("changes with the current one, and signs out every other session", async () => {
    const { username, cookie } = await invited();
    const other = (await use.session(username)).cookie;
    const wrong = await use.call("POST", "/me/password", { currentPassword: "not this one", newPassword: "another good password" }, { cookie });
    expect([wrong.status, wrong.body.error]).toEqual([403, "WRONG_PASSWORD"]);
    expect((await use.call("POST", "/me/password", { currentPassword: password, newPassword: "another good password" }, { cookie })).status).toBe(200);
    expect((await use.call("GET", "/me", undefined, { cookie })).status).toBe(200);
    expect((await use.call("GET", "/me", undefined, { cookie: other })).status).toBe(401);
    expect((await use.session(username)).status).toBe(401);
    expect((await use.session(username, "another good password")).status).toBe(200);
  });

  it("limits guesses at the current password by someone who has only the session", async () => {
    const { cookie } = await invited();
    const statuses = [];
    for (let index = 0; index < 6; index += 1) statuses.push((await use.call("POST", "/me/password", { currentPassword: `guess ${index}`, newPassword: password }, { cookie })).status);
    expect(statuses).toEqual([403, 403, 403, 403, 403, 429]);
  });

  it("resets by email after an invited person confirmed an address, and ends every session and link", async () => {
    const { username, cookie } = await invited(), email = newEmail();
    expect((await use.call("POST", "/me/email", { email, currentPassword: "not this one" }, { cookie })).status).toBe(403);
    expect((await use.call("POST", "/me/email", { email, currentPassword: password }, { cookie })).status).toBe(202);
    const confirm = await linkFor(email, "confirm-email");
    expect((await use.call("GET", "/me/account", undefined, { cookie })).body.email).toBeNull();
    expect((await use.call("POST", "/me/email/confirm", { token: confirm }, { cookie })).body).toEqual({ email });

    for (const login of [username, email]) expect((await use.call("POST", "/auth/password-reset", { login })).status).toBe(202);
    await vi.waitFor(() => expect(mails.filter((mail) => mail.text.includes("/reset-password#")).length).toBe(2));
    const [first, second] = mails.filter((mail) => mail.text.includes("/reset-password#")).map((mail) => /#token=(\S+)/.exec(mail.text)![1]!);
    expect((await use.call("POST", "/auth/password-reset/complete", { token: first, password: "chosen after reset" })).body.user.username).toBe(username);
    expect((await use.call("POST", "/auth/password-reset/complete", { token: second, password: "a second attempt" })).status).toBe(404);
    expect((await use.call("GET", "/me", undefined, { cookie })).status).toBe(401);
    expect((await use.session(email, "chosen after reset")).status).toBe(200);
    await vi.waitFor(() => expect(mails.some((mail) => mail.to === email && mail.subject.includes("was reset"))).toBe(true));
  });

  it("answers the same for an account that cannot be reset, and sends nothing", async () => {
    const { username } = await invited();
    const { email } = await use.signedUp();
    mails.length = 0;
    const answers = [];
    for (const login of [username, "nobody-here", email]) answers.push(await use.call("POST", "/auth/password-reset", { login }));
    expect(new Set(answers.map(({ status, body }) => JSON.stringify([status, body]))).size).toBe(1);
    await linkFor(email, "reset-password"); // asked last, so the others are done
    expect(mails.map((mail) => mail.to)).toEqual([email]);
  });

  it("lets only the account that asked confirm an address", async () => {
    const attacker = await invited(), victim = await use.signedUp(), email = newEmail();
    await use.call("POST", "/me/email", { email, currentPassword: password }, { cookie: attacker.cookie });
    const token = await linkFor(email, "confirm-email");
    expect((await use.call("POST", "/me/email/confirm", { token })).status).toBe(401);
    expect((await use.call("POST", "/me/email/confirm", { token }, { cookie: victim.cookie })).status).toBe(403);
    // An address another account has cannot be taken over either.
    await use.call("POST", "/me/email", { email: victim.email, currentPassword: password }, { cookie: attacker.cookie });
    expect((await use.call("POST", "/me/email/confirm", { token: await linkFor(victim.email, "confirm-email") }, { cookie: attacker.cookie })).status).toBe(409);
  });

  it("lets the operator issue a link where there is no email", async () => {
    const { username } = await invited(), quiet = await api({ signUp: { password: false, oidc: false } });
    const token = await issuePasswordReset(database, (await findAccount(database, username))!, { id: null }, 60_000);
    expect((await quiet.call("POST", "/auth/password-reset/complete", { token, password: "from the operator" })).status).toBe(200);
    expect((await quiet.session(username, "from the operator")).status).toBe(200);
  });

  it("leaves the operator's own account to the configuration", async () => {
    await ensureAdminUser(database, "the operator password", `admin-${suffix}`);
    const { cookie } = await use.session(`admin-${suffix}`, "the operator password");
    expect((await use.call("GET", "/me/account", undefined, { cookie })).body).toMatchObject({ password: "operator", emailAvailable: false });
    expect((await use.call("POST", "/me/password", { currentPassword: "the operator password", newPassword: password }, { cookie })).status).toBe(403);
    expect((await use.call("POST", "/me/email", { email: newEmail(), currentPassword: "the operator password" }, { cookie })).status).toBe(403);
    await expect(issuePasswordReset(database, (await findAccount(database, `admin-${suffix}`))!, { id: null }, 60_000)).rejects.toThrow("AGENTFLOW_ADMIN_PASSWORD");
  });

  it("has nothing for keys and configured credentials", async () => {
    const headers = { authorization: `Bearer ${owner}` };
    expect((await use.call("GET", "/me/account", undefined, headers)).status).toBe(403);
    expect((await use.call("POST", "/me/password", { currentPassword: password, newPassword: password }, headers)).status).toBe(403);
  });
});

describe("sign-in through a provider", () => {
  it("creates an account the first time and finds it again by subject, not by address", async () => {
    const sub = randomUUID(), email = newEmail();
    const first = await use.throughProvider({ sub, email, email_verified: true });
    expect(first.location).toBe(`${webUrl}/`);
    const me = (await use.call("GET", "/me", undefined, { cookie: first.session })).body;
    expect(me).toMatchObject({ username: email, scopes: apiScopes });
    const again = await use.throughProvider({ sub, email: newEmail(), email_verified: true });
    expect((await use.call("GET", "/me", undefined, { cookie: again.session })).body.id).toBe(me.id);
    expect((await use.session(email)).status).toBe(401); // it has no password
  });

  it("never signs anyone in to an account because the address matches", async () => {
    const { email } = await use.signedUp();
    const taken = await use.throughProvider({ sub: randomUUID(), email, email_verified: true });
    expect([taken.location, taken.session]).toEqual([`${webUrl}/login?provider=taken`, ""]);
  });

  it("does not trust an address the provider has not verified", async () => {
    const { email } = await use.signedUp();
    const unverified = await use.throughProvider({ sub: randomUUID(), email, email_verified: false });
    expect((await use.call("GET", "/me/account", undefined, { cookie: unverified.session })).body).toMatchObject({ email: null, password: "none", username: expect.stringMatching(/^user-/) });
    const limited = await api({ signUp: { password: true, oidc: true, domains: ["example.com"] } });
    expect((await limited.throughProvider({ sub: randomUUID(), email: newEmail(), email_verified: false })).location).toBe(`${webUrl}/login?provider=no-account`);
    expect((await limited.throughProvider({ sub: randomUUID(), email: newEmail(), email_verified: true })).location).toBe(`${webUrl}/`);
  });

  it("creates nothing when sign-up through the provider is off", async () => {
    const closed = await api({ signUp: { password: true, oidc: false } });
    expect((await closed.throughProvider({ sub: randomUUID(), email: newEmail(), email_verified: true })).location).toBe(`${webUrl}/login?provider=no-account`);
  });

  it("connects an existing account after its password, and disconnects it again", async () => {
    const { cookie } = await use.signedUp(), sub = randomUUID();
    expect((await use.call("POST", "/me/provider/connect", { currentPassword: "not this one" }, { cookie })).status).toBe(403);
    const begin = async () => {
      const { body, cookies } = await use.call("POST", "/me/provider/connect", { currentPassword: password }, { cookie });
      return { url: body.url as string, cookies };
    };
    // Someone else finishing it, or nobody signed in, connects nothing.
    const other = await use.signedUp();
    expect((await use.throughProvider({ sub }, await begin(), other.cookie)).location).toBe(`${webUrl}/settings?provider=expired`);
    expect((await use.throughProvider({ sub }, await begin(), cookie)).location).toBe(`${webUrl}/settings?provider=connected`);
    const id = (await use.call("GET", "/me", undefined, { cookie })).body.id;
    const closed = await api({ signUp: { password: false, oidc: false } });
    const signedIn = await closed.throughProvider({ sub });
    expect((await use.call("GET", "/me", undefined, { cookie: signedIn.session })).body.id).toBe(id);

    expect((await use.call("POST", "/me/provider/disconnect", { currentPassword: password }, { cookie })).status).toBe(200);
    expect((await closed.throughProvider({ sub })).location).toBe(`${webUrl}/login?provider=no-account`);
    expect(await actions(cookie)).toEqual(expect.arrayContaining(["IDENTITY_CONNECTED", "IDENTITY_DISCONNECTED"]));
  });

  it("refuses to give one sign-in to two accounts", async () => {
    const sub = randomUUID();
    await use.throughProvider({ sub, email: newEmail(), email_verified: true });
    const { cookie } = await use.signedUp();
    const { body, cookies } = await use.call("POST", "/me/provider/connect", { currentPassword: password }, { cookie });
    expect((await use.throughProvider({ sub }, { url: body.url, cookies }, cookie)).location).toBe(`${webUrl}/settings?provider=taken`);
  });

  it("refuses a repeated, foreign, cancelled or forged answer", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const person = { sub: randomUUID(), email: newEmail(), email_verified: true };
      const good = await use.throughProvider(person);
      const callback = async (query: string, cookie: string) => (await use.call("GET", `/auth/oidc/callback${query}`, undefined, { cookie })).location;
      expect(await callback(good.query, good.jar)).toBe(`${webUrl}/login?provider=expired`); // used
      expect(await callback(good.query, "")).toBe(`${webUrl}/login?provider=expired`); // another browser

      const begun = await use.call("POST", "/auth/oidc/start");
      expect(await callback("?code=x&state=wrong", begun.cookies.join("; "))).toBe(`${webUrl}/login?provider=failed`);
      const left = await use.call("POST", "/auth/oidc/start");
      const state = new URL(left.body.url).searchParams.get("state");
      expect(await callback(`?error=access_denied&state=${state}`, left.cookies.join("; "))).toBe(`${webUrl}/login?provider=cancelled`);

      for (const forge of [{ nonce: "other" }, { aud: "another-client" }, { iss: "https://evil.example" }, { exp: 1 }]) {
        provider.forge = forge;
        const answer = await use.throughProvider(person);
        expect([Object.keys(forge), answer.location, answer.session]).toEqual([Object.keys(forge), `${webUrl}/login?provider=failed`, ""]);
      }
    } finally {
      errors.mockRestore();
    }
  });

  it("forgets connected sign-ins of the operator's account when its password changes", async () => {
    await ensureAdminUser(database, "the operator password", `admin-${suffix}`);
    const { cookie } = await use.session(`admin-${suffix}`, "the operator password"), sub = randomUUID();
    const { body, cookies } = await use.call("POST", "/me/provider/connect", { currentPassword: "the operator password" }, { cookie });
    expect((await use.throughProvider({ sub }, { url: body.url, cookies }, cookie)).location).toBe(`${webUrl}/settings?provider=connected`);
    await ensureAdminUser(database, "a rotated password", `admin-${suffix}`);
    const closed = await api({ signUp: { password: false, oidc: false } });
    expect((await closed.throughProvider({ sub })).location).toBe(`${webUrl}/login?provider=no-account`);
  });
});
