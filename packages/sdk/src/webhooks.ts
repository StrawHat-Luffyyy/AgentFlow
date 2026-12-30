// Checks that a webhook came from AgentFlow. The signature is that of Standard Webhooks.
import type { WebhookEvent } from "./generated.js";

/** The request must be refused: it is not from AgentFlow, was changed, or is a copy of an old one. */
export class WebhookVerificationError extends Error {
  override name = "WebhookVerificationError";
}

export type WebhookHeaders = Headers | Readonly<Record<string, string | readonly string[] | undefined>>;

export interface VerifyWebhookOptions {
  /** How far the request's time may be from this machine's clock. Five minutes unless given. */
  toleranceMs?: number;
}

function header(headers: WebhookHeaders, name: string): string {
  const value = headers instanceof Headers
    ? headers.get(name)
    : Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
  if (typeof value !== "string" || value === "") throw new WebhookVerificationError(`The header ${name} is missing`);
  return value;
}

function bytesOf(base64: string): Uint8Array<ArrayBuffer> | undefined {
  try {
    return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
  } catch {
    return undefined;
  }
}

/**
 * Returns the event, or throws a `WebhookVerificationError`. `body` must be what was received, before any
 * parsing. An event can arrive more than once: remember its `id` and skip what you have handled.
 */
export async function verifyWebhook(
  body: string | Uint8Array, headers: WebhookHeaders, secret: string, options: VerifyWebhookOptions = {},
): Promise<WebhookEvent> {
  const secretBytes = secret.startsWith("whsec_") ? bytesOf(secret.slice("whsec_".length)) : undefined;
  if (!secretBytes?.length) throw new TypeError("The webhook secret must start with whsec_");
  const id = header(headers, "webhook-id"), timestamp = header(headers, "webhook-timestamp"), signatures = header(headers, "webhook-signature");
  if (!/^\d{1,12}$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp) * 1_000) > (options.toleranceMs ?? 300_000)) {
    throw new WebhookVerificationError("The request is too old, or this machine's clock is wrong");
  }

  const encoder = new TextEncoder();
  const prefix = encoder.encode(`${id}.${timestamp}.`);
  const received = typeof body === "string" ? encoder.encode(body) : body;
  const signed = new Uint8Array(prefix.length + received.length);
  signed.set(prefix);
  signed.set(received, prefix.length);

  const key = await crypto.subtle.importKey("raw", secretBytes, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  // Several while a secret is being replaced.
  for (const entry of signatures.split(" ")) {
    const signature = entry.startsWith("v1,") ? bytesOf(entry.slice(3)) : undefined;
    if (signature && await crypto.subtle.verify("HMAC", key, signature, signed)) {
      return JSON.parse(new TextDecoder().decode(received)) as WebhookEvent;
    }
  }
  throw new WebhookVerificationError("No signature fits this body and secret");
}
