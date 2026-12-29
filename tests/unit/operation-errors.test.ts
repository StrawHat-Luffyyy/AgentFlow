import { describe, expect, it } from "vitest";
import {
  AttemptTimeoutError, ConflictError, PermanentOperationError, RetryableOperationError, classifyOperationError,
} from "../../packages/runtime/src/index.ts";

const coded = (code: string, message = "failed") => Object.assign(new Error(message), { code });

describe("classifyOperationError", () => {
  it.each(["40P01", "40001", "08006", "53300", "55P03", "57014", "57P01", "57P03", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT"])(
    "retries infrastructure error %s", (code) => {
      expect(classifyOperationError(coded(code))).toMatchObject({ errorClass: "TRANSIENT", retryable: true, code: "INFRASTRUCTURE_UNAVAILABLE" });
    });

  it("recognises node-postgres connection errors that have no code, and wrapped causes", () => {
    expect(classifyOperationError(new Error("Connection terminated unexpectedly")).retryable).toBe(true);
    expect(classifyOperationError(new Error("query failed", { cause: coded("ECONNRESET") })).retryable).toBe(true);
  });

  it("keeps programming errors, constraint violations and conflicts permanent", () => {
    for (const error of [new TypeError("x is undefined"), coded("23505"), coded("42703"), new ConflictError("stale"), "text", null]) {
      expect(classifyOperationError(error)).toMatchObject({ errorClass: "PERMANENT", retryable: false });
    }
  });

  it("respects an explicit classification", () => {
    expect(classifyOperationError(new PermanentOperationError("Connection terminated by policy", "NO")).retryable).toBe(false);
    expect(classifyOperationError(new RetryableOperationError("busy", "BUSY", 5))).toMatchObject({ code: "BUSY", retryAfterMs: 5 });
    expect(classifyOperationError(new AttemptTimeoutError())).toMatchObject({ errorClass: "TIMEOUT", retryable: true });
  });
});
