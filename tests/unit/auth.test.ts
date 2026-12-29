import { describe, expect, it } from "vitest";
import {
  createLoginThrottle,
  hashPassword,
  loginThrottleKey,
  parseCookies,
  sessionCookieOptions,
  verifyAbsentUserPassword,
  verifyPassword,
} from "../../apps/api/src/auth.js";

describe("server-side credential authentication & session helpers", () => {
  it("hashes passwords with unique random salts using scrypt", async () => {
    const password = "correct-horse-battery-staple";
    const hash1 = await hashPassword(password);
    const hash2 = await hashPassword(password);

    expect(hash1).not.toBe(hash2);
    expect(hash1).toMatch(/^[a-f0-9]{32}:[a-f0-9]{128}$/);
    expect(hash2).toMatch(/^[a-f0-9]{32}:[a-f0-9]{128}$/);
  });

  it("verifies matching passwords and rejects incorrect passwords", async () => {
    const password = "my-secure-password-123";
    const hash = await hashPassword(password);

    expect(await verifyPassword(password, hash)).toBe(true);
    expect(await verifyPassword("wrong-password", hash)).toBe(false);
    expect(await verifyPassword("", hash)).toBe(false);
    expect(await verifyPassword("My-secure-password-123", hash)).toBe(false);
  });

  it("rejects malformed stored password hashes", async () => {
    expect(await verifyPassword("password", "")).toBe(false);
    expect(await verifyPassword("password", "invalid-hash")).toBe(false);
    expect(await verifyPassword("password", "salt_without_separator")).toBe(false);
  });

  it("parses cookies correctly from cookie headers", () => {
    expect(parseCookies(undefined)).toEqual({});
    expect(parseCookies("")).toEqual({});
    expect(parseCookies("agentflow_session=abcdef123456")).toEqual({
      agentflow_session: "abcdef123456",
    });
    expect(
      parseCookies("theme=dark; agentflow_session=token-xyz; other=value%201"),
    ).toEqual({
      theme: "dark",
      agentflow_session: "token-xyz",
      other: "value 1",
    });
  });

  it("enforces httpOnly session cookie options and sets Secure on request", () => {
    for (const secure of [true, false]) {
      expect(sessionCookieOptions(secure)).toEqual({
        httpOnly: true,
        secure,
        sameSite: "lax",
        path: "/",
        maxAge: 7 * 24 * 60 * 60 * 1000,
      });
    }
  });

  it("checks passwords for unknown users at full cost and always rejects", async () => {
    expect(await verifyAbsentUserPassword("anything")).toBe(false);
    expect(await verifyAbsentUserPassword("")).toBe(false);
  });
});

describe("login throttle", () => {
  function clock(start = 1_000_000) {
    let now = start;
    return { now: () => now, advance: (ms: number) => { now += ms; } };
  }

  it("refuses after maxFailures failures inside the window, then allows once they age out", () => {
    const time = clock();
    const throttle = createLoginThrottle({ maxFailures: 3, windowMs: 60_000 }, time.now);
    const key = loginThrottleKey("10.0.0.1", "Admin");
    for (let i = 0; i < 3; i += 1) {
      expect(throttle.retryAfterMs(key)).toBe(0);
      throttle.recordFailure(key);
      time.advance(1_000);
    }
    expect(throttle.retryAfterMs(key)).toBe(57_000);
    time.advance(57_000);
    expect(throttle.retryAfterMs(key)).toBe(0);
  });

  it("resets a key after a successful login", () => {
    const throttle = createLoginThrottle({ maxFailures: 2, windowMs: 60_000 });
    const key = loginThrottleKey("10.0.0.1", "admin");
    throttle.recordFailure(key);
    throttle.recordFailure(key);
    expect(throttle.retryAfterMs(key)).toBeGreaterThan(0);
    throttle.reset(key);
    expect(throttle.retryAfterMs(key)).toBe(0);
  });

  it("keys on IP and case-insensitive username, so one client cannot lock out another", () => {
    const throttle = createLoginThrottle({ maxFailures: 1, windowMs: 60_000 });
    throttle.recordFailure(loginThrottleKey("10.0.0.1", "ADMIN"));
    expect(throttle.retryAfterMs(loginThrottleKey("10.0.0.1", "admin"))).toBeGreaterThan(0);
    expect(throttle.retryAfterMs(loginThrottleKey("10.0.0.2", "admin"))).toBe(0);
    expect(throttle.retryAfterMs(loginThrottleKey("10.0.0.1", "someone-else"))).toBe(0);
  });

  it("bounds memory by forgetting the oldest key", () => {
    const throttle = createLoginThrottle({ maxFailures: 1, windowMs: 60_000, maxKeys: 2 });
    throttle.recordFailure("a");
    throttle.recordFailure("b");
    throttle.recordFailure("c");
    expect(throttle.retryAfterMs("a")).toBe(0);
    expect(throttle.retryAfterMs("b")).toBeGreaterThan(0);
    expect(throttle.retryAfterMs("c")).toBeGreaterThan(0);
  });
});
