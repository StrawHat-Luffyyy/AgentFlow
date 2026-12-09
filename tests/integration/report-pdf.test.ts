import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { Queue } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import type { Credential } from "../../apps/api/src/auth.js";
import { redisConnection } from "../../apps/api/src/redis.js";
import { PdfRendererUnavailableError, type ReportPdfRequest } from "../../apps/api/src/report-pdf.js";
import { createDatabase, migrate, type Database } from "@agentflow/db";

// GET /runs/:id/report.pdf: owner scoping, the no-report and no-renderer answers, and the headers.
// The real Chromium rendering is covered by the console e2e suite (tests/e2e/console.e2e.ts).

const databaseUrl = process.env.TEST_DATABASE_URL ?? "postgresql://agentflow:agentflow@localhost:5432/agentflow_test";
const redisUrl = process.env.REDIS_URL ?? "redis://localhost:6379";
const suffix = randomUUID();
const OWNER = `owner-${suffix}`;
const OTHER = `other-${suffix}`;
const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
const credentials: Credential[] = [
  { id: `report-owner-${suffix}`, tokenHash: tokenHash(OWNER), roles: [] },
  { id: `report-other-${suffix}`, tokenHash: tokenHash(OTHER), roles: [] },
];

const fakePdf = Buffer.from("%PDF-1.7\n% stub\n%%EOF\n");
const renders: ReportPdfRequest[] = [];
let rendererAvailable = true;

let database: Database;
let queue: Queue;
let server: Server;
let baseUrl: string;

const get = (token: string, path: string) => fetch(`${baseUrl}${path}`, { headers: { authorization: `Bearer ${token}` } });

async function post<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${OWNER}` },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${response.status}: ${await response.text()}`);
  return response.json() as Promise<T>;
}

async function createRun(name: string): Promise<string> {
  const workflow = await post<{ id: string }>("/workflows", { name, description: "report pdf" });
  const version = await post<{ id: string }>(`/workflows/${workflow.id}/versions`, {
    version: 1,
    definition: { steps: [{ key: "finalize", kind: "DETERMINISTIC", handler: "finalize" }] },
  });
  const run = await post<{ id: string }>("/runs", { workflowVersionId: version.id, input: {} });
  return run.id;
}

let reportRunId: string;
let bareRunId: string;

beforeAll(async () => {
  const databaseName = new URL(databaseUrl).pathname.slice(1);
  if (!/(?:_|-)test$/.test(databaseName)) throw new Error(`Refusing to use non-test database "${databaseName}".`);
  database = createDatabase(databaseUrl);
  await migrate(database);
  queue = new Queue("report-pdf-queue", { connection: redisConnection(redisUrl) });
  server = createApp(database, queue, credentials, {
    reportPdf: async (request) => {
      if (!rendererAvailable) throw new PdfRendererUnavailableError("no browser");
      renders.push(request);
      return fakePdf;
    },
  }).listen(0);
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  reportRunId = await createRun(`report-pdf-${suffix}`);
  bareRunId = await createRun(`report-pdf-bare-${suffix}`);
  // Stand in for a committed report step (the scripted reference workflow produces the same shape).
  await database.query(
    "UPDATE workflow_steps SET accepted_output_json = $1::jsonb WHERE run_id = $2",
    [JSON.stringify({ report: { title: "Test report", content: "# Hello", citations: ["a"] } }), reportRunId],
  );
}, 30_000);

afterAll(async () => {
  if (server) await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  await queue?.close();
  await database?.end();
});

describe("GET /runs/:id/report.pdf", () => {
  it("returns the owner's report as an attached PDF, forwarding only the caller's credentials", async () => {
    const response = await get(OWNER, `/runs/${reportRunId}/report.pdf`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-disposition")).toBe(`attachment; filename="agentflow-report-${reportRunId}.pdf"`);
    const body = Buffer.from(await response.arrayBuffer());
    expect(body.subarray(0, 4).toString()).toBe("%PDF");
    expect(renders.at(-1)).toMatchObject({ runId: reportRunId, authorization: `Bearer ${OWNER}` });
  });

  it("is owner-scoped: another owner gets 404 and nothing is rendered", async () => {
    const before = renders.length;
    const response = await get(OTHER, `/runs/${reportRunId}/report.pdf`);
    expect(response.status).toBe(404);
    expect(renders.length).toBe(before);
  });

  it("requires authentication", async () => {
    const response = await fetch(`${baseUrl}/runs/${reportRunId}/report.pdf`);
    expect(response.status).toBe(401);
  });

  it("answers 404 REPORT_NOT_FOUND for a run without a report", async () => {
    const response = await get(OWNER, `/runs/${bareRunId}/report.pdf`);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "REPORT_NOT_FOUND" });
  });

  it("answers 503 when no PDF renderer is available, so the console falls back to printing", async () => {
    rendererAvailable = false;
    try {
      const response = await get(OWNER, `/runs/${reportRunId}/report.pdf`);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: "PDF_RENDERER_UNAVAILABLE" });
    } finally {
      rendererAvailable = true;
    }
  });
});
