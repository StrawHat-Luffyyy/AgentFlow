// Minimal client for the demo API, authenticated with the demo bearer token.
import { randomUUID } from "node:crypto";
import { demoToken } from "./options.js";

export interface DemoStep {
  id: string; nodeKey: string; status: string; attemptCount: number; maxAttempts: number;
  leaseEpoch?: number; acceptedOutput: unknown;
}
export interface DemoRun { id: string; publicStatus: string; failure: unknown; steps: DemoStep[] }
export interface DemoApproval { id: string; status: string; proposalHash: string; payloadHash: string }
export interface DemoAttempt { stepId: string; attemptNo: number; status: string; errorClass: string | null }
export interface DemoUsageSummary {
  billedCalls: number; replayedCalls: number;
  savedByReplayInputTokens: number; savedByReplayOutputTokens: number;
  savedByCacheInputTokens: number; savedByCacheOutputTokens: number;
}

const assumptions = {
  scope: "Managed Kubernetes and supporting general-purpose compute",
  geography: "Representative US region; no cross-vendor SKU equivalence asserted",
  pricing: "No live price ranking; validate current SKU, region, storage, and network costs separately",
};

export class DemoApi {
  constructor(private readonly baseUrl: string) {}

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: { "content-type": "application/json", authorization: `Bearer ${demoToken}`, ...init.headers },
      signal: AbortSignal.timeout(10_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${init.method ?? "GET"} ${path} → ${response.status} ${text.slice(0, 200)}`);
    return (text ? JSON.parse(text) : {}) as T;
  }

  async workersOnline(): Promise<number> {
    return (await this.request<{ workers: number }>("/runtime/providers")).workers;
  }

  /** The scripted reference workflow (same as the dashboard's New run → Scripted). */
  async startReferenceRun(label: string): Promise<string> {
    const setup = await this.request<{ workflowVersionId: string }>("/reference-workflows/cloud-comparison", {
      method: "POST", body: JSON.stringify({ mode: "scripted" }),
    });
    // The reference workflow only publishes to lowercase controlled://publications/[a-z0-9/_-] targets.
    const stamp = new Date().toISOString().replace(/[-:.]/g, "").slice(0, 15).toLowerCase();
    const run = await this.request<{ id: string }>("/runs", {
      method: "POST",
      body: JSON.stringify({
        workflowVersionId: setup.workflowVersionId,
        input: { publicationTarget: `controlled://publications/demo-${label}-${stamp}`, assumptions },
      }),
    });
    return run.id;
  }

  getRun(id: string) { return this.request<DemoRun>(`/runs/${id}`); }
  async history(id: string) { return (await this.request<{ events: Array<{ type: string }> }>(`/runs/${id}/history`)).events; }
  async attempts(id: string) { return (await this.request<{ attempts: DemoAttempt[] }>(`/runs/${id}/attempts`)).attempts; }
  async approvals(id: string) { return (await this.request<{ approvals: DemoApproval[] }>(`/runs/${id}/approvals`)).approvals; }
  async usage(id: string) { return (await this.request<{ summary: DemoUsageSummary }>(`/runs/${id}/usage`)).summary; }

  async approve(approval: DemoApproval): Promise<void> {
    await this.request(`/approvals/${approval.id}/decisions`, {
      method: "POST",
      body: JSON.stringify({
        decisionRequestId: randomUUID(), decision: "APPROVE",
        proposalHash: approval.proposalHash, payloadHash: approval.payloadHash,
      }),
    });
  }
}
