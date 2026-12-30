import type { Database } from "@agentflow/db";
import {
  ConflictError, ForbiddenError, NotFoundError, accountOfIdentity, assertAccountTokenOpen, changePassword, completeSignUp, confirmEmail,
  connectIdentity, disconnectIdentity, findAccount, getAccount, homeTenant, issueAccountToken, issuePasswordReset, operatorAccountId,
  resetPassword, takeAccountToken, type AuditActor,
} from "@agentflow/runtime";
import {
  changeEmailSchema, changePasswordSchema, choosePasswordSchema, confirmEmailSchema, confirmPasswordSchema, requestPasswordResetSchema, signUpSchema,
} from "@agentflow/shared";
import express from "express";
import {
  createLoginThrottle, hashPassword, parseCookies, sessionCookie, sessionTokenHash, sessionUser, startSession, verifyPassword,
  type AuthenticatedPrincipal, type LoginThrottleOptions,
} from "./auth.js";
import type { Mail, Mailer } from "./mailer.js";
import type { OidcClient } from "./oidc.js";

export interface AccountFeatures {
  /** The console's address, without a trailing slash. Needed for email and for the provider. */
  webUrl?: string;
  signUp?: { password: boolean; oidc: boolean; domains?: string[] };
  mailer?: Mailer;
  oidc?: { client: OidcClient; name: string };
}

const hour = 3_600_000;
/** Links to choose a password or confirm an address. */
const linkLifetimeMs = hour;
/** How long someone may take at the provider. */
const flowLifetimeMs = 10 * 60_000;
const flowCookie = "agentflow_oidc";

/** Counts a request and answers 429 if its key has had too many. */
function refused(response: express.Response, throttle: ReturnType<typeof createLoginThrottle>, key: string): boolean {
  const waitMs = throttle.retryAfterMs(key);
  if (waitMs > 0) {
    response.setHeader("Retry-After", String(Math.ceil(waitMs / 1000)));
    response.status(429).json({ error: "RATE_LIMITED", message: "Too many requests; try again later" });
    return true;
  }
  throttle.recordFailure(key);
  return false;
}

/** Sign-up, password reset and sign-in through a provider: `open` before authentication, `own` after it. */
export function accountRoutes(database: Database, features: AccountFeatures, passwordThrottle: LoginThrottleOptions) {
  const { mailer, oidc, webUrl, signUp = { password: false, oidc: false } } = features;
  const perRecipient = createLoginThrottle({ maxFailures: 5, windowMs: hour });
  const perAddress = createLoginThrottle({ maxFailures: 30, windowMs: hour });
  const perAccount = createLoginThrottle(passwordThrottle);

  const actorOf = (request: express.Request, response: express.Response, id: string | null = null): AuditActor =>
    ({ id, address: request.ip, requestId: response.locals.requestId });
  const domainAllowed = (email: string) => !signUp.domains || signUp.domains.includes(email.slice(email.lastIndexOf("@") + 1));
  const link = (page: string, token: string) => `${webUrl}/${page}#token=${token}`; // a fragment never reaches a server log
  /** After the answer, so that neither its content nor its timing says whether an account exists. */
  function afterwards(response: express.Response, work: () => Promise<Mail | null>) {
    void (async () => {
      const mail = await work();
      if (mail) await mailer!.send(mail);
    })().catch((error: unknown) => console.error("Could not send an account email", { requestId: response.locals.requestId, error }));
  }
  const notify = (response: express.Response, to: string | null, subject: string, text: string) => {
    if (mailer && to) afterwards(response, async () => ({ to, subject, text }));
  };
  const off = (what: string) => new NotFoundError(`${what} is not available on this installation`);

  function open(app: express.Express): void {
    const body = express.json({ limit: "10kb" });

    // What the sign-in page can offer.
    app.get("/auth/methods", (_request, response) => {
      response.json({
        signUp: signUp.password && mailer !== undefined, passwordReset: mailer !== undefined,
        provider: oidc ? { name: oidc.name, signUp: signUp.oidc } : null,
      });
    });

    app.post("/auth/sign-up", body, (request, response) => {
      if (!mailer || !signUp.password) throw off("Sign-up");
      const { email } = signUpSchema.parse(request.body);
      if (!domainAllowed(email)) throw new ForbiddenError("Sign-up is not open to this email domain");
      if (refused(response, perAddress, request.ip ?? "unknown") || refused(response, perRecipient, email)) return;
      response.status(202).json({ status: "ok" });
      afterwards(response, async () => {
        if (await findAccount(database, email)) {
          return {
            to: email, subject: "You already have an AgentFlow account",
            text: `Someone, probably you, asked to create an AgentFlow account for ${email}. There already is one.\n\nSign in: ${webUrl}/login\nForgot the password: ${webUrl}/forgot-password\n`,
          };
        }
        const token = await issueAccountToken(database, "SIGN_UP", { email, expiresInMs: linkLifetimeMs });
        return {
          to: email, subject: "Finish creating your AgentFlow account",
          text: `Open this link within an hour to choose a password and create your account:\n\n${link("welcome", token)}\n\nIf you did not ask for this, ignore this email and nothing happens.\n`,
        };
      });
    });

    app.post("/auth/sign-up/complete", body, async (request, response) => {
      if (!mailer || !signUp.password) throw off("Sign-up");
      const { token, password } = choosePasswordSchema.parse(request.body);
      if (refused(response, perAddress, request.ip ?? "unknown")) return;
      await assertAccountTokenOpen(database, "SIGN_UP", token); // before hashing, which is expensive
      const { id, username } = await completeSignUp(database, token, await hashPassword(password), actorOf(request, response));
      response.status(201).json({ user: { id, username } });
    });

    app.post("/auth/password-reset", body, (request, response) => {
      if (!mailer) throw off("Resetting a password by email");
      const { login } = requestPasswordResetSchema.parse(request.body);
      if (refused(response, perAddress, request.ip ?? "unknown") || refused(response, perRecipient, login.toLowerCase())) return;
      response.status(202).json({ status: "ok" });
      afterwards(response, async () => {
        const account = await findAccount(database, login);
        if (!account?.email || account.id === operatorAccountId) return null;
        const token = await issuePasswordReset(database, account, actorOf(request, response), linkLifetimeMs);
        return {
          to: account.email, subject: "Reset your AgentFlow password",
          text: `Open this link within an hour to choose a new password for ${account.username}:\n\n${link("reset-password", token)}\n\nIf you did not ask for this, ignore this email. Your password stays as it is.\n`,
        };
      });
    });

    // Works without email too: the operator can issue the link (`pnpm reset-password`).
    app.post("/auth/password-reset/complete", body, async (request, response) => {
      const { token, password } = choosePasswordSchema.parse(request.body);
      if (refused(response, perAddress, request.ip ?? "unknown")) return;
      await assertAccountTokenOpen(database, "PASSWORD_RESET", token);
      const account = await resetPassword(database, token, await hashPassword(password), actorOf(request, response));
      response.json({ user: { id: account.id, username: account.username } });
      notify(response, account.email, "Your AgentFlow password was reset", "Your password was just reset and every session was signed out. If this was not you, reset it again and tell whoever runs AgentFlow.\n");
    });

    app.post("/auth/oidc/start", async (request, response) => {
      if (!oidc) throw off("Single sign-on");
      if (refused(response, perAddress, request.ip ?? "unknown")) return;
      response.json({ url: await startFlow(request, response) });
    });

    // The browser arrives here from the provider, so every outcome is a page and never JSON.
    app.get("/auth/oidc/callback", async (request, response) => {
      if (!oidc) throw off("Single sign-on");
      const cookies = parseCookies(request.header("cookie"));
      response.clearCookie(flowCookie, { path: "/" });
      let connecting = false;
      try {
        const flow = await takeAccountToken(database, "OIDC", cookies[flowCookie] ?? "");
        connecting = flow.userId !== null;
        // Whoever started connecting an account has to be the one who finishes.
        if (connecting && (await sessionUser(database, request.header("cookie")))?.id !== flow.userId) throw new NotFoundError("Signed out meanwhile");
        const identity = await oidc.client.finish(new URL(request.originalUrl, "http://unused").search, flow.detail);
        if (flow.userId !== null) {
          await connectIdentity(database, flow.userId, identity, actorOf(request, response));
          return response.redirect(`${webUrl}/settings?provider=connected`);
        }
        const mayCreate = signUp.oidc && (!signUp.domains || (identity.email !== null && domainAllowed(identity.email)));
        const account = await accountOfIdentity(database, identity, mayCreate, actorOf(request, response));
        await startSession(database, account, await homeTenant(database, account), actorOf(request, response, account.id), "oidc", request, response);
        return response.redirect(`${webUrl}/`);
      } catch (error) {
        const cancelled = request.query.error === "access_denied";
        const reason = cancelled ? "cancelled" : error instanceof NotFoundError ? "expired" : error instanceof ForbiddenError ? "no-account"
          : error instanceof ConflictError ? "taken" : "failed";
        // Only the kind of failure: the library's errors can carry the provider's whole answer.
        if (reason === "failed") console.error("Sign-in through the provider failed", { requestId: response.locals.requestId, name: (error as Error).name, code: (error as { code?: string }).code, message: (error as Error).message });
        return response.redirect(`${webUrl}/${connecting ? "settings" : "login"}?provider=${reason}`);
      }
    });
  }

  /** Remembers the flow in the database and, by a random token, in this one browser. */
  async function startFlow(request: express.Request, response: express.Response, userId?: string): Promise<string> {
    const { url, detail } = await oidc!.client.start();
    const token = await issueAccountToken(database, "OIDC", { ...(userId ? { userId } : {}), detail, expiresInMs: flowLifetimeMs });
    response.cookie(flowCookie, token, { ...sessionCookie(request), maxAge: flowLifetimeMs });
    return url;
  }

  function own(app: express.Express): void {
    /** The account of someone signed in with a session. Keys and configured credentials have none. */
    function accountId(response: express.Response): string {
      const principal = response.locals.principal as AuthenticatedPrincipal;
      if (principal.username === undefined) throw new ForbiddenError("Only a person signed in to the console has an account");
      return principal.id;
    }
    /** Asks for the password again before a change that would let someone else keep the account. */
    async function confirmed(request: express.Request, response: express.Response, password: string) {
      const account = await getAccount(database, accountId(response));
      if (account.passwordHash === null) throw new ConflictError("This account has no password yet. Set one with \"Forgot password\" on the sign-in page.");
      if (refused(response, perAccount, account.id)) return null;
      if (!await verifyPassword(password, account.passwordHash)) {
        response.status(403).json({ error: "WRONG_PASSWORD", message: "The current password is not right" });
        return null;
      }
      perAccount.reset(account.id);
      return account;
    }
    const sessionOf = (request: express.Request) => sessionTokenHash(parseCookies(request.header("cookie"))["agentflow_session"] ?? "");

    app.get("/me/account", async (_request, response) => {
      const { username, email, passwordHash, issuers, id } = await getAccount(database, accountId(response));
      response.json({
        username, email, password: id === operatorAccountId ? "operator" : passwordHash === null ? "none" : "set",
        emailAvailable: mailer !== undefined && id !== operatorAccountId,
        provider: oidc ? { name: oidc.name, connected: issuers.includes(oidc.client.issuer) } : null,
      });
    });

    app.post("/me/password", async (request, response) => {
      const id = accountId(response);
      const { currentPassword, newPassword } = changePasswordSchema.parse(request.body);
      if (id === operatorAccountId) throw new ForbiddenError("The operator sets this account's password, with AGENTFLOW_ADMIN_PASSWORD");
      const account = await confirmed(request, response, currentPassword);
      if (!account) return;
      await changePassword(database, id, await hashPassword(newPassword), sessionOf(request), actorOf(request, response, id));
      response.json({ status: "ok" });
      notify(response, account.email, "Your AgentFlow password was changed", "Your password was just changed and your other sessions were signed out. If this was not you, reset it from the sign-in page.\n");
    });

    app.post("/me/email", async (request, response) => {
      const id = accountId(response);
      const { email, currentPassword } = changeEmailSchema.parse(request.body);
      if (!mailer) throw off("Email");
      if (id === operatorAccountId) throw new ForbiddenError("This account's password cannot be reset by email, so it takes no address");
      if (!await confirmed(request, response, currentPassword)) return;
      if (refused(response, perRecipient, email)) return;
      response.status(202).json({ status: "ok" });
      afterwards(response, async () => ({
        to: email, subject: "Confirm your email address for AgentFlow",
        text: `Open this link within an hour, in the browser where you are signed in, to use this address for your account:\n\n${link("confirm-email", await issueAccountToken(database, "EMAIL", { userId: id, email, expiresInMs: linkLifetimeMs }))}\n\nIf you did not ask for this, ignore this email.\n`,
      }));
    });

    app.post("/me/email/confirm", async (request, response) => {
      const id = accountId(response);
      const { token } = confirmEmailSchema.parse(request.body);
      const { email, previous } = await confirmEmail(database, id, token, actorOf(request, response));
      response.json({ email });
      if (previous && previous !== email) notify(response, previous, "Your AgentFlow email address was changed", "Your account now uses another address, and password resets go there. If this was not you, tell whoever runs AgentFlow.\n");
    });

    app.post("/me/provider/connect", async (request, response) => {
      const id = accountId(response);
      const { currentPassword } = confirmPasswordSchema.parse(request.body);
      if (!oidc) throw off("Single sign-on");
      if (!await confirmed(request, response, currentPassword)) return;
      response.json({ url: await startFlow(request, response, id) });
    });

    app.post("/me/provider/disconnect", async (request, response) => {
      const id = accountId(response);
      const { currentPassword } = confirmPasswordSchema.parse(request.body);
      if (!oidc) throw off("Single sign-on");
      if (!await confirmed(request, response, currentPassword)) return;
      await disconnectIdentity(database, id, oidc.client.issuer, actorOf(request, response));
      response.json({ status: "ok" });
    });
  }

  return { open, own };
}
