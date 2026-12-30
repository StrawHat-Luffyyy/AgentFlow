import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Request, RequestHandler, Response } from "express";
import { withTransaction, type Database, type Transaction } from "@agentflow/db";
import {
  authenticateApiKey, isApiKeyToken, operatorAccountId, ownerRoles, personalTenant, recordAudit, type AuditActor, type TenantScope,
} from "@agentflow/runtime";
import { apiScopes, type ApiScope } from "@agentflow/shared";
import { z } from "zod";
import { createConcurrencyLimiter, createRateLimiter } from "./limiter.js";

export const credentialSchema = z.object({
  // `key:` ids belong to API keys.
  id: z.string().min(1).max(200).refine((id) => id !== "legacy-unassigned" && !id.startsWith("key:")),
  tokenHash: z.string().regex(/^[a-f0-9]{64}$/),
  roles: z.array(z.string().min(1).max(100)),
  expiresAt: z.string().datetime().optional(),
});
export type Credential = z.infer<typeof credentialSchema>;

type Queryable = Pick<Database | Transaction, "query">;

export interface AuthenticatedPrincipal {
  id: string;
  /** For an API key, the reviewer roles it holds. */
  roles: string[];
  username?: string;
  scopes: readonly ApiScope[];
  /** Set for an API key, which belongs to one environment, and for a member of someone else's. */
  tenant?: TenantScope;
  /**
   * Set for an account made from an invitation: where it acts unless it asks for another environment.
   * It has no personal environment, and so may do nothing where it is not a member.
   */
  homeEnvironmentId?: string;
}

/**
 * Configured credentials and console users own their personal environment, so they may do anything
 * in it except reconcile unknown effects, which has always taken the operator role.
 */
const ownerScopes = (roles: readonly string[]): ApiScope[] =>
  apiScopes.filter((scope) => scope !== "effects:reconcile" || roles.includes("operator"));

export function readCredentials(value = process.env.AGENTFLOW_AUTH_CREDENTIALS): Credential[] {
  const credentials = z.array(credentialSchema).parse(JSON.parse(value ?? "[]"));
  if (new Set(credentials.map((entry) => entry.tokenHash)).size !== credentials.length) {
    throw new Error("Duplicate authentication token hashes");
  }
  return credentials;
}

const scryptAsync = promisify(scrypt) as (password: string, salt: string, length: number) => Promise<Buffer>;
/**
 * Password hashing is deliberately expensive and unauthenticated callers can trigger it. It runs off
 * the event loop, on at most two of libuv's four threads, with a bounded queue.
 */
const withHashingSlot = createConcurrencyLimiter(2, 50);
const deriveKey = (password: string, salt: string) => withHashingSlot(() => scryptAsync(password, salt, 64));

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${(await deriveKey(password, salt)).toString("hex")}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const [salt, key] = storedHash.split(":");
  if (!salt || !key) return false;
  const derivedKey = await deriveKey(password, salt);
  const keyBuffer = Buffer.from(key, "hex");
  if (derivedKey.length !== keyBuffer.length) return false;
  return timingSafeEqual(derivedKey, keyBuffer);
}

/** Sessions are stored by hash, so a database copy or backup contains no usable cookie. */
export const sessionTokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

export function parseCookies(header: string | undefined): Record<string, string> {
  if (!header) return {};
  const cookies: Record<string, string> = {};
  for (const part of header.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx !== -1) {
      const key = part.slice(0, eqIdx).trim();
      const value = part.slice(eqIdx + 1).trim();
      if (key) {
        try {
          cookies[key] = decodeURIComponent(value);
        } catch {
          cookies[key] = value;
        }
      }
    }
  }
  return cookies;
}

export const sessionMaxAgeMs = 7 * 24 * 60 * 60 * 1000;

/**
 * Session cookie attributes. `secure` should be true whenever the cookie travels over HTTPS:
 * the login handler sets it in production and for any request that arrived over TLS.
 */
export function sessionCookieOptions(secure: boolean) {
  return {
    httpOnly: true,
    secure,
    sameSite: "lax" as const,
    path: "/",
    maxAge: sessionMaxAgeMs,
  };
}

/** For this request: Secure in production, and whenever it arrived over HTTPS itself. */
export const sessionCookie = (request: Request) => sessionCookieOptions(process.env.NODE_ENV === "production" || request.secure);

/** Signs a person in, however they proved who they are. */
export async function startSession(
  database: Database, user: { id: string }, tenant: TenantScope | null, actor: AuditActor, method: "password" | "oidc",
  request: Request, response: Response,
): Promise<void> {
  // Expired sessions are never valid again; prune them whenever a new one is created.
  await database.query("DELETE FROM web_sessions WHERE expires_at <= NOW()");
  const sessionId = randomBytes(32).toString("hex");
  await withTransaction(database, async (transaction) => {
    await transaction.query(
      "INSERT INTO web_sessions (id, user_id, expires_at) VALUES ($1, $2, $3)",
      [sessionTokenHash(sessionId), user.id, new Date(Date.now() + sessionMaxAgeMs)],
    );
    await recordAudit(transaction, tenant, actor, { action: "SIGN_IN", ...(method === "oidc" ? { detail: { method } } : {}) });
  });
  response.cookie("agentflow_session", sessionId, sessionCookie(request));
}

/** Who a session cookie belongs to, if it is still valid. */
export async function sessionUser(database: Queryable, cookieHeader: string | undefined) {
  const sessionId = parseCookies(cookieHeader)["agentflow_session"];
  if (!sessionId) return undefined;
  return (await database.query<{ id: string; username: string; roles: string[]; home_environment_id: string | null }>(
    `SELECT u.id, u.username, u.roles, u.home_environment_id
     FROM web_sessions s
     JOIN web_users u ON u.id = s.user_id
     WHERE s.id = $1 AND s.expires_at > NOW()`,
    [sessionTokenHash(sessionId)],
  )).rows[0];
}

/**
 * Verifies a password for a username that does not exist, at the same scrypt cost as a real
 * check, so response time does not reveal which usernames exist.
 */
const absentUserHash = `${randomBytes(16).toString("hex")}:${randomBytes(64).toString("hex")}`;
export async function verifyAbsentUserPassword(password: string): Promise<false> {
  await verifyPassword(password, absentUserHash);
  return false;
}

export interface LoginThrottleOptions {
  /** Failed logins allowed per key inside the window before further attempts are refused. */
  maxFailures: number;
  windowMs: number;
  /** Most keys tracked at once; the oldest key is forgotten beyond this. */
  maxKeys?: number;
}

export const defaultLoginThrottle: LoginThrottleOptions = { maxFailures: 5, windowMs: 15 * 60 * 1000, maxKeys: 10_000 };

/** Failures allowed per address across all usernames. High enough for an office behind one address. */
export const addressLoginThrottle: LoginThrottleOptions = { maxFailures: 50, windowMs: 15 * 60 * 1000, maxKeys: 10_000 };

/**
 * In-memory sliding-window limiter for failed logins, per API process. Keys are
 * `ip|username`: a per-IP-only limit would lock out everyone behind one proxy, and a
 * per-username-only limit would let anyone lock the admin out.
 */
export function createLoginThrottle(options: LoginThrottleOptions = defaultLoginThrottle, now: () => number = Date.now) {
  const failures = new Map<string, number[]>();
  const maxKeys = options.maxKeys ?? 10_000;

  function recent(key: string): number[] {
    const cutoff = now() - options.windowMs;
    const kept = (failures.get(key) ?? []).filter((at) => at > cutoff);
    if (kept.length === 0) failures.delete(key);
    else failures.set(key, kept);
    return kept;
  }

  return {
    /** 0 when an attempt is allowed, otherwise milliseconds until the oldest failure leaves the window. */
    retryAfterMs(key: string): number {
      const kept = recent(key);
      if (kept.length < options.maxFailures) return 0;
      return Math.max(1, kept[0]! + options.windowMs - now());
    },
    recordFailure(key: string): void {
      const kept = recent(key);
      failures.delete(key);
      failures.set(key, [...kept, now()]);
      while (failures.size > maxKeys) {
        const oldest = failures.keys().next().value;
        if (oldest === undefined) break;
        failures.delete(oldest);
      }
    },
    /** Takes back the most recent failure: attempts are counted before they are checked. */
    forgive(key: string): void {
      const kept = recent(key).slice(0, -1);
      if (kept.length === 0) failures.delete(key);
      else failures.set(key, kept);
    },
    reset(key: string): void {
      failures.delete(key);
    },
  };
}

export const loginThrottleKey = (ip: string | undefined, username: string) => `${ip ?? "unknown"}|${username.toLowerCase()}`;

/** Provisions the console account. A changed password signs every existing session out. */
export async function ensureAdminUser(
  database: Database,
  password?: string,
  username = "admin",
): Promise<void> {
  if (!password) return;
  const id = operatorAccountId;
  const current = await database.query<{ password_hash: string }>("SELECT password_hash FROM web_users WHERE id = $1", [id]);
  const currentHash = current.rows[0]?.password_hash;
  const unchanged = currentHash !== undefined && await verifyPassword(password, currentHash);
  const passwordHash = unchanged ? currentHash : await hashPassword(password);
  await withTransaction(database, async (transaction) => {
    await transaction.query(
      `INSERT INTO web_users (id, username, password_hash, roles, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (id) DO UPDATE SET
         username = EXCLUDED.username,
         password_hash = EXCLUDED.password_hash,
         roles = EXCLUDED.roles,
         updated_at = NOW()`,
      [id, username, passwordHash, ownerRoles],
    );
    if (!unchanged) {
      await transaction.query("DELETE FROM web_sessions WHERE user_id = $1", [id]);
      // Whoever knew the old password could have connected a sign-in of their own.
      await transaction.query("DELETE FROM web_identities WHERE user_id = $1", [id]);
      await transaction.query("DELETE FROM account_tokens WHERE user_id = $1", [id]);
      await recordAudit(transaction, await personalTenant(transaction, id), { id: null }, { action: "PASSWORD_CHANGED", target: id });
    }
  });
}

export function authenticationMiddleware(
  database: Database,
  credentials: readonly Credential[],
): RequestHandler {
  // A client left with a dead key may retry forever; its owner needs to see that, not every attempt.
  const alreadyReported = createRateLimiter(1);
  return async (request, response, next) => {
    const authHeader = request.header("authorization");
    if (authHeader) {
      const match = /^Bearer ([^\s]+)$/i.exec(authHeader);
      if (!match) {
        response.setHeader("WWW-Authenticate", "Bearer");
        response.status(401).json({ error: "UNAUTHENTICATED" });
        return;
      }
      if (isApiKeyToken(match[1]!)) {
        const check = await authenticateApiKey(database, match[1]!);
        if (check.outcome === "accepted") {
          response.locals.principal = {
            id: `key:${check.id}`, roles: [...check.grant.reviewerRoles], scopes: check.grant.scopes, tenant: check.tenant,
          } satisfies AuthenticatedPrincipal;
          return next();
        }
        if (check.outcome === "refused" && alreadyReported(check.id) === 0) {
          await recordAudit(database, check.tenant,
            { id: `key:${check.id}`, address: request.ip, requestId: response.locals.requestId },
            { action: "API_KEY_REFUSED", target: `key:${check.id}`, detail: { reason: check.reason } });
        }
        response.status(401).json({ error: "UNAUTHENTICATED" });
        return;
      }
      const digest = createHash("sha256").update(match[1]!).digest();
      const principal = credentials.find((entry) =>
        timingSafeEqual(digest, Buffer.from(entry.tokenHash, "hex")) &&
        (!entry.expiresAt || Date.parse(entry.expiresAt) > Date.now()),
      );
      if (!principal) {
        response.status(401).json({ error: "UNAUTHENTICATED" });
        return;
      }
      response.locals.principal = {
        id: principal.id, roles: principal.roles, scopes: ownerScopes(principal.roles),
      } satisfies AuthenticatedPrincipal;
      return next();
    }

    const cookies = parseCookies(request.header("cookie"));
    const sessionId = cookies["agentflow_session"];
    if (sessionId) {
      const user = await sessionUser(database, request.header("cookie"));
      if (user) {
        response.locals.principal = {
          id: user.id,
          roles: user.roles,
          username: user.username,
          scopes: user.home_environment_id ? [] : ownerScopes(user.roles),
          ...(user.home_environment_id ? { homeEnvironmentId: user.home_environment_id } : {}),
        } satisfies AuthenticatedPrincipal;
        return next();
      }
      // An expired session is useless from here on; drop its row rather than leave it behind.
      await database.query("DELETE FROM web_sessions WHERE id = $1 AND expires_at <= NOW()", [sessionTokenHash(sessionId)]);
      response.clearCookie("agentflow_session", { path: "/" });
    }

    response.setHeader("WWW-Authenticate", "Bearer");
    response.status(401).json({ error: "UNAUTHENTICATED" });
  };
}
