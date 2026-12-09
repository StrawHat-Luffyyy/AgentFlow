import { describe, expect, it } from "vitest";
import {
  effectReceiptOf, isIdLike, labelFor, middleTruncate, tokenizeJson, valueTone, withoutLeadingTitle,
} from "../../apps/web/src/lib/structured.js";

describe("step data view helpers", () => {
  it("truncates long identifiers in the middle and leaves short ones alone", () => {
    expect(middleTruncate("dc0dfb3c-4b1e-4f7a-9d2c-6a587f76fb28")).toBe("dc0dfb3c…87f76fb28");
    expect(middleTruncate("short-id")).toBe("short-id");
  });

  it("recognises UUIDs, hashes and long *Id values, not prose", () => {
    expect(isIdLike("anything", "049f0e50-db37-4649-b27b-dc60407de123")).toBe(true);
    expect(isIdLike("hash", "a".repeat(64))).toBe(true);
    expect(isIdLike("idempotencyKey", "run:step:publish:0123456789")).toBe(true);
    expect(isIdLike("receiverId", "r-1")).toBe(false);
    expect(isIdLike("summary", "a long sentence that ends with id")).toBe(false);
  });

  it("maps statuses to badge tones and keys to sentence-case labels", () => {
    expect(valueTone("ACCEPTED")).toBe("positive");
    expect(valueTone("REJECTED")).toBe("negative");
    expect(valueTone("PENDING")).toBe("neutral");
    expect(labelFor("receiverReplayed")).toBe("Receiver replayed");
    expect(labelFor("max_attempts")).toBe("Max attempts");
  });

  it("reads the effect receipt of a side-effect output", () => {
    expect(effectReceiptOf({
      published: true, receiverId: "r-1", receipt: { status: "ACCEPTED", receiverId: "r-1" }, receiverReplayed: false,
    })).toEqual({ status: "ACCEPTED", receiverId: "r-1", replayed: false, reconciled: false });
    expect(effectReceiptOf({ published: true, receiverId: "r-2", receipt: { status: "ACCEPTED" }, reconciled: true }))
      .toMatchObject({ replayed: null, reconciled: true });
    expect(effectReceiptOf({ report: { title: "x" } })).toBeNull();
    expect(effectReceiptOf(null)).toBeNull();
  });

  it("tokenizes JSON without losing any text", () => {
    const text = JSON.stringify({ a: "x:y", b: [1, -2.5e3, true, null], "c\"d": {} }, null, 2);
    const tokens = tokenizeJson(text);
    expect(tokens.map((token) => token.text).join("")).toBe(text);
    expect(tokens.filter((token) => token.kind === "key").map((token) => token.text)).toEqual(['"a"', '"b"', '"c\\"d"']);
    expect(tokens.find((token) => token.text === '"x:y"')?.kind).toBe("string");
    expect(tokens.find((token) => token.text === "-2500")?.kind).toBe("number");
  });
});

describe("report viewer helpers", () => {
  it("drops a leading H1 that repeats the shown title, and nothing else", () => {
    expect(withoutLeadingTitle("# Cloud comparison\n\n> note\n", "Cloud comparison")).toBe("> note\n");
    expect(withoutLeadingTitle("# Other title\n\nbody", "Cloud comparison")).toBe("# Other title\n\nbody");
    expect(withoutLeadingTitle("## Cloud comparison\nbody", "Cloud comparison")).toBe("## Cloud comparison\nbody");
    expect(withoutLeadingTitle("# T\r\nbody", "T")).toBe("body");
  });
});
