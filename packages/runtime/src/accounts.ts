import { createHash, randomBytes, randomUUID } from "node:crypto";
import { withTransaction, type Database, type Transaction } from "@agentflow/db";
import { recordAudit, type AuditActor } from "./audit-log.js";
import { personalTenant, type Queryable, type TenantScope } from "./core.js";
import { ConflictError, ForbiddenError, NotFoundError } from "./errors.js";
import { membershipIn } from "./members.js";

/** The console account of the operator. Its password comes from the configuration, so nothing here changes it. */
export const operatorAccountId = "acceptance-owner";

/**
 * What the owner of an organisation needs to finish the reference workflow in it. A person's own roles
 * count only in their personal organisation, never in someone else's.
 */
export const ownerRoles = ["research-reviewer", "operator"];

export interface Account {
  id: string;
  username: string;
  roles: string[];
  email: string | null;
  /** Null for an account that signs in only through the identity provider. */
  passwordHash: string | null;
  homeEnvironmentId: string | null;
}
const accountColumns = `u.id, u.username, u.roles, u.email, u.password_hash AS "passwordHash", u.home_environment_id AS "homeEnvironmentId"`;

export type AccountTokenPurpose = "SIGN_UP" | "PASSWORD_RESET" | "EMAIL" | "OIDC";
interface AccountToken { userId: string | null; email: string | null; detail: Record<string, string> }

/** Where a person's sign-ins are recorded. Null for an account whose organisation removed it. */
export async function homeTenant(database: Queryable, user: { id: string; homeEnvironmentId: string | null }): Promise<TenantScope | null> {
  if (!user.homeEnvironmentId) return personalTenant(database, user.id);
  return (await membershipIn(database, user.id, user.homeEnvironmentId))?.tenant ?? null;
}

/** By username or confirmed address. `assertNameFree` keeps one person's from being the other's. */
export async function findAccount(database: Queryable, login: string): Promise<Account | null> {
  return (await database.query<Account>(
    `SELECT ${accountColumns} FROM web_users u WHERE LOWER(u.username) = LOWER($1) OR LOWER(u.email) = LOWER($1)`, [login])).rows[0] ?? null;
}

export async function getAccount(database: Queryable, id: string): Promise<Account & { issuers: string[] }> {
  const found = (await database.query<Account & { issuers: string[] }>(
    `SELECT ${accountColumns}, ARRAY(SELECT issuer FROM web_identities i WHERE i.user_id = u.id) AS issuers
     FROM web_users u WHERE u.id = $1`, [id])).rows[0];
  if (!found) throw new NotFoundError("Account not found");
  return found;
}

/**
 * Refuses a username or address that another account uses as either. Holds a lock until the
 * transaction ends, because no single index covers both columns.
 */
export async function assertNameFree(transaction: Transaction, name: string, exceptId = ""): Promise<void> {
  await transaction.query("SELECT pg_advisory_xact_lock(hashtextextended('agentflow-account-names', 0))");
  const taken = await transaction.query(
    "SELECT 1 FROM web_users WHERE (LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($1)) AND id <> $2", [name, exceptId]);
  if (taken.rowCount) throw new ConflictError("Another account already uses this name");
}

/** The token has 256 random bits, so a fast hash is enough. */
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** `token` is returned here and never again. */
export async function issueAccountToken(
  database: Queryable, purpose: AccountTokenPurpose,
  input: { userId?: string; email?: string; detail?: Record<string, string>; expiresInMs: number },
): Promise<string> {
  await database.query("DELETE FROM account_tokens WHERE expires_at <= now()");
  const token = `aft_${randomBytes(32).toString("hex")}`;
  await database.query(
    `INSERT INTO account_tokens (token_hash, purpose, user_id, email, detail_json, expires_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, now() + $6 * interval '1 millisecond')`,
    [hashToken(token), purpose, input.userId ?? null, input.email ?? null, JSON.stringify(input.detail ?? {}), input.expiresInMs]);
  return token;
}

const unusable = () => new NotFoundError("This link was used already or has expired");

/** Whether a token would be accepted now, asked before doing anything expensive for its holder. */
export async function assertAccountTokenOpen(database: Queryable, purpose: AccountTokenPurpose, token: string): Promise<void> {
  const found = await database.query("SELECT 1 FROM account_tokens WHERE token_hash = $1 AND purpose = $2 AND expires_at > now()", [hashToken(token), purpose]);
  if (found.rowCount === 0) throw unusable();
}

/** Uses a token up. Of two callers with the same one, the second finds it gone. */
export async function takeAccountToken(database: Queryable, purpose: AccountTokenPurpose, token: string): Promise<AccountToken> {
  const taken = (await database.query<AccountToken>(
    `DELETE FROM account_tokens WHERE token_hash = $1 AND purpose = $2 AND expires_at > now()
     RETURNING user_id AS "userId", email, detail_json AS detail`, [hashToken(token), purpose])).rows[0];
  if (!taken) throw unusable();
  return taken;
}

/** An account with an organisation of its own. Only for someone the operator lets sign up; see `acceptInvitation` for the rest. */
async function createOwnerAccount(
  transaction: Transaction, actor: AuditActor, method: "email" | "oidc",
  input: { username: string; email: string | null; passwordHash: string | null },
): Promise<Account> {
  const id = `user:${randomUUID()}`;
  await assertNameFree(transaction, input.username);
  await transaction.query(
    "INSERT INTO web_users (id, username, email, password_hash, roles) VALUES ($1, $2, $3, $4, $5)",
    [id, input.username, input.email, input.passwordHash, ownerRoles]);
  await recordAudit(transaction, await personalTenant(transaction, id), { ...actor, id }, { action: "ACCOUNT_CREATED", target: id, detail: { method } });
  return { id, ...input, roles: ownerRoles, homeEnvironmentId: null };
}

/** The token proves the address, so whoever chose the password is who reads its mail. */
export async function completeSignUp(database: Database, token: string, passwordHash: string, actor: AuditActor): Promise<Account> {
  return withTransaction(database, async (transaction) => {
    const { email } = await takeAccountToken(transaction, "SIGN_UP", token);
    return createOwnerAccount(transaction, actor, "email", { username: email!, email, passwordHash });
  });
}

/** Also ends sessions (all but `keepSession`) and every link that could still change the password. */
async function storePassword(
  transaction: Transaction, userId: string, passwordHash: string, actor: AuditActor, how: "changed" | "reset", keepSession = "",
): Promise<Account> {
  if (userId === operatorAccountId) throw new ForbiddenError("The operator sets this account's password, with AGENTFLOW_ADMIN_PASSWORD");
  await transaction.query("UPDATE web_users SET password_hash = $2, updated_at = now() WHERE id = $1", [userId, passwordHash]);
  await transaction.query("DELETE FROM web_sessions WHERE user_id = $1 AND id <> $2", [userId, keepSession]);
  await transaction.query("DELETE FROM account_tokens WHERE user_id = $1", [userId]);
  const account = await getAccount(transaction, userId);
  await recordAudit(transaction, await homeTenant(transaction, account), { ...actor, id: userId }, { action: "PASSWORD_CHANGED", target: userId, detail: { how } });
  return account;
}

export const changePassword = (database: Database, userId: string, passwordHash: string, keepSession: string, actor: AuditActor) =>
  withTransaction(database, (transaction) => storePassword(transaction, userId, passwordHash, actor, "changed", keepSession));

export const resetPassword = (database: Database, token: string, passwordHash: string, actor: AuditActor) =>
  withTransaction(database, async (transaction) => {
    const { userId } = await takeAccountToken(transaction, "PASSWORD_RESET", token);
    return storePassword(transaction, userId!, passwordHash, actor, "reset");
  });

/** A link that lets its holder choose a new password for one account. */
export async function issuePasswordReset(database: Database, account: Account, actor: AuditActor, expiresInMs: number): Promise<string> {
  if (account.id === operatorAccountId) throw new ForbiddenError("The operator sets this account's password, with AGENTFLOW_ADMIN_PASSWORD");
  return withTransaction(database, async (transaction) => {
    const token = await issueAccountToken(transaction, "PASSWORD_RESET", { userId: account.id, expiresInMs });
    await recordAudit(transaction, await homeTenant(transaction, account), actor, { action: "PASSWORD_RESET_REQUESTED", target: account.id });
    return token;
  });
}

/**
 * Stores an address its owner has confirmed. The token works only for the account that asked: anyone
 * else who opened the link would attach their address to a stranger's account.
 */
export async function confirmEmail(database: Database, userId: string, token: string, actor: AuditActor): Promise<{ email: string; previous: string | null }> {
  return withTransaction(database, async (transaction) => {
    const taken = await takeAccountToken(transaction, "EMAIL", token);
    if (taken.userId !== userId) throw new ForbiddenError("This link belongs to another account. Sign in to that one first.");
    await assertNameFree(transaction, taken.email!, userId);
    const before = await getAccount(transaction, userId);
    await transaction.query("UPDATE web_users SET email = $2, updated_at = now() WHERE id = $1", [userId, taken.email]);
    // Reset links already sent went to the old address.
    await transaction.query("DELETE FROM account_tokens WHERE user_id = $1", [userId]);
    await recordAudit(transaction, await homeTenant(transaction, before), { ...actor, id: userId }, { action: "EMAIL_CHANGED", target: userId });
    return { email: taken.email!, previous: before.email };
  });
}

/** Someone the identity provider vouches for. `email` only if the provider says it is verified. */
export interface ExternalIdentity { issuer: string; subject: string; email: string | null }

/**
 * The account behind an identity, made now if there is none and `mayCreate` allows it. An account that
 * merely has the same address is never used: its owner connects the identity while signed in.
 */
export async function accountOfIdentity(
  database: Database, identity: ExternalIdentity, mayCreate: boolean, actor: AuditActor,
): Promise<Account> {
  return withTransaction(database, async (transaction) => {
    // Two first sign-ins at once would otherwise both try to create the account.
    await transaction.query("SELECT pg_advisory_xact_lock(hashtextextended('agentflow-identity:' || $1 || ' ' || $2, 0))", [identity.issuer, identity.subject]);
    const known = (await transaction.query<Account>(
      `SELECT ${accountColumns} FROM web_identities i JOIN web_users u ON u.id = i.user_id WHERE i.issuer = $1 AND i.subject = $2`,
      [identity.issuer, identity.subject])).rows[0];
    if (known) return known;
    if (!mayCreate) throw new ForbiddenError("No account is connected to this sign-in");
    const account = await createOwnerAccount(transaction, actor, "oidc", {
      username: identity.email ?? `user-${randomBytes(6).toString("hex")}`, email: identity.email, passwordHash: null,
    });
    await transaction.query("INSERT INTO web_identities (issuer, subject, user_id) VALUES ($1, $2, $3)", [identity.issuer, identity.subject, account.id]);
    return account;
  });
}

export async function connectIdentity(database: Database, userId: string, identity: ExternalIdentity, actor: AuditActor): Promise<void> {
  await withTransaction(database, async (transaction) => {
    const added = await transaction.query(
      "INSERT INTO web_identities (issuer, subject, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [identity.issuer, identity.subject, userId]);
    if (added.rowCount === 0) {
      const same = await transaction.query(
        "SELECT 1 FROM web_identities WHERE issuer = $1 AND subject = $2 AND user_id = $3", [identity.issuer, identity.subject, userId]);
      if (same.rowCount) return;
      throw new ConflictError("This sign-in belongs to another account, or this account already has one");
    }
    await recordAudit(transaction, await homeTenant(transaction, await getAccount(transaction, userId)), { ...actor, id: userId },
      { action: "IDENTITY_CONNECTED", target: userId, detail: { issuer: identity.issuer } });
  });
}

/** The caller has just given the account's password, so it keeps a way to sign in. */
export async function disconnectIdentity(database: Database, userId: string, issuer: string, actor: AuditActor): Promise<void> {
  await withTransaction(database, async (transaction) => {
    const removed = await transaction.query("DELETE FROM web_identities WHERE user_id = $1 AND issuer = $2", [userId, issuer]);
    if (removed.rowCount === 0) throw new NotFoundError("No sign-in is connected");
    await recordAudit(transaction, await homeTenant(transaction, await getAccount(transaction, userId)), { ...actor, id: userId },
      { action: "IDENTITY_DISCONNECTED", target: userId, detail: { issuer } });
  });
}
