import { verifyWebhook, WebhookVerificationError } from "@agentflow/sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The example published with the Standard Webhooks specification, so this checks the format and not only ourselves.
const secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const body = '{"test": 2432232314}';
const headers = {
  "webhook-id": "msg_p5jXN8AQM9LWM0D4loKWxJek", "webhook-timestamp": "1614265330",
  "webhook-signature": "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
};
beforeEach(() => { vi.useFakeTimers({ now: 1_614_265_330_000 }); });
afterEach(() => { vi.useRealTimers(); });

it("accepts a signed request, as text or bytes, with the headers of Node or of fetch", async () => {
  expect(await verifyWebhook(body, headers, secret)).toEqual({ test: 2432232314 });
  expect(await verifyWebhook(new TextEncoder().encode(body), new Headers(headers), secret)).toEqual({ test: 2432232314 });
  const capitalised = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toUpperCase(), value]));
  expect(await verifyWebhook(body, capitalised, secret)).toEqual({ test: 2432232314 });
});

it("accepts one that fits among several signatures", async () => {
  const several = `v1a,xx v1,!!! v1,AAAA ${headers["webhook-signature"]}`;
  expect(await verifyWebhook(body, { ...headers, "webhook-signature": several }, secret)).toEqual({ test: 2432232314 });
});

it.each([
  ["another body", `${body} `, headers, secret],
  ["another id", body, { ...headers, "webhook-id": "other" }, secret],
  ["another time", body, { ...headers, "webhook-timestamp": "1614265331" }, secret],
  ["another secret", body, headers, "whsec_AAAA"],
  ["no signature", body, { ...headers, "webhook-signature": undefined }, secret],
  ["a time that is not a number", body, { ...headers, "webhook-timestamp": "NaN" }, secret],
])("refuses %s", async (_what, given, givenHeaders, givenSecret) => {
  await expect(verifyWebhook(given, givenHeaders, givenSecret)).rejects.toThrow(WebhookVerificationError);
});

it("refuses a copy sent later, and a clock that is far ahead", async () => {
  for (const now of [1_614_265_330_000 + 301_000, 1_614_265_330_000 - 301_000]) {
    vi.setSystemTime(now);
    await expect(verifyWebhook(body, headers, secret)).rejects.toThrow("too old");
  }
  expect(await verifyWebhook(body, headers, secret, { toleranceMs: 600_000 })).toBeTruthy();
});

it("says when the secret itself is wrong, which is no fault of the request", async () => {
  await expect(verifyWebhook(body, headers, "MfKQ")).rejects.toThrow(TypeError);
});
