// Sends webhooks (ARCHITECTURE.md, Decision 9), at least once and signed as Standard Webhooks says.
// Where a request may go is decided by createOutboundFetch (THREAT_MODEL.md, section 6).
import { createHmac } from "node:crypto";
import type { Database } from "@agentflow/db";
import { createOutboundFetch, OutboundRequestError, type OutboundInternals } from "@agentflow/harness";
import { claimWebhooks, settleWebhook, type ClaimedWebhook, type WebhookOutcome } from "@agentflow/runtime";

export interface WebhookSender {
  /** Makes one attempt at each delivery that is due and not held back by its environment's turn. */
  sendDue(): Promise<number>;
  start(): void;
  stop(): Promise<void>;
}

export interface WebhookSenderOptions {
  pollMs?: number;
  timeoutMs?: number;
  /** Attempts at the same time, over all tenants. */
  concurrency?: number;
  /** Replaced in tests only. */
  outbound?: OutboundInternals;
}

const sign = (secret: string, content: string) =>
  `v1,${createHmac("sha256", Buffer.from(secret.slice("whsec_".length), "base64")).update(content).digest("base64")}`;

export function createWebhookSender(database: Database, signingKey: string, options: WebhookSenderOptions = {}): WebhookSender {
  const { pollMs = 1_000, timeoutMs = 10_000, concurrency = 50 } = options;
  /** Attempts being made, by environment. */
  const active = new Map<string, number>();
  const sending = new Set<Promise<void>>();
  let stopping = false;
  let timer: NodeJS.Timeout | undefined;
  let passing: Promise<unknown> | undefined;

  async function attempt(delivery: ClaimedWebhook): Promise<WebhookOutcome> {
    if (delivery.secrets.length === 0) return { error: "SIGNING_KEY_CHANGED" };
    const url = new URL(delivery.url);
    const body = JSON.stringify({
      id: delivery.eventId, type: delivery.eventType, timestamp: delivery.createdAt.toISOString(), data: delivery.data,
    });
    // Of the attempt, not the event: receivers refuse old ones, and a retry may come a day later.
    const timestamp = String(Math.floor(Date.now() / 1_000));
    const send = createOutboundFetch({ destinations: [url.hostname], timeoutMs, maxResponseBytes: 65_536 }, options.outbound);
    try {
      const { status } = await send(delivery.url, {
        method: "POST", body,
        headers: {
          "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), "user-agent": "AgentFlow-Webhooks/1",
          "webhook-id": delivery.eventId, "webhook-timestamp": timestamp,
          "webhook-signature": delivery.secrets.map((secret) => sign(secret, `${delivery.eventId}.${timestamp}.${body}`)).join(" "),
        },
      });
      return status >= 200 && status < 300 ? { status } : { status, error: `HTTP_${status}` };
    } catch (error) {
      // The code only. A message could tell a tenant about names and addresses in the operator's network.
      return { error: error instanceof OutboundRequestError ? error.code : "OUTBOUND_FAILED" };
    }
  }

  async function deliver(delivery: ClaimedWebhook): Promise<void> {
    try {
      await settleWebhook(database, delivery, await attempt(delivery));
    } catch (error) {
      // Its claim runs out and it is sent again.
      console.error("Webhook attempt was not recorded", { deliveryId: delivery.id, error });
    }
  }

  async function pass(): Promise<Array<Promise<void>>> {
    const room = concurrency - sending.size;
    if (stopping || room <= 0) return [];
    const claimed = await claimWebhooks(database, signingKey, { limit: room, busy: [...active.keys()] });
    return claimed.map((delivery) => {
      const { environmentId } = delivery;
      active.set(environmentId, (active.get(environmentId) ?? 0) + 1);
      const sent = deliver(delivery).finally(() => {
        sending.delete(sent);
        const left = active.get(environmentId)! - 1;
        if (left > 0) return void active.set(environmentId, left);
        active.delete(environmentId);
        // This environment may have more.
        if (timer) wake(0);
      });
      sending.add(sent);
      return sent;
    });
  }

  function wake(delayMs: number): void {
    if (stopping) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      // One pass at a time; the one running reads what is due once more.
      if (passing) return wake(10);
      passing = pass()
        .catch((error: unknown) => console.error("Webhook deliveries could not be claimed", error))
        .finally(() => { passing = undefined; });
      wake(pollMs);
    }, delayMs);
  }

  return {
    async sendDue() {
      const sent = await pass();
      await Promise.all(sent);
      return sent.length;
    },
    start: () => { if (!timer) wake(0); },
    async stop() {
      stopping = true;
      clearTimeout(timer);
      await passing;
      await Promise.all(sending);
    },
  };
}
