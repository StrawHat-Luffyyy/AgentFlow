import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { normalizeGroqUsage } from "@agentflow/harness";
import { fixedCloudComparisonCorpus } from "@agentflow/research";
import { projectProof, plannedRepeatCalls } from "../../packages/evaluation/src/campaign-plan.js";
import { validateReportOutcome } from "../../packages/evaluation/src/real-common.js";
import { hasReportedUsage, llmEventMetrics } from "../../packages/evaluation/src/real-metrics.js";
import { pacingDecision, requestedTokens } from "../../packages/evaluation/src/token-pacer.js";
import { referenceDefinition } from "../../packages/evaluation/src/real-common.js";
import {
  computeProof, sha256File, trialTokens, verifyTokenProof, writeTokenProof,
  type ProofManifest, type ProofTrial,
} from "../../packages/evaluation/src/token-proof.js";

const rawUsage = (input: number, output: number) => ({ prompt_tokens: input, completion_tokens: output, total_tokens: input + output });
const result = (operation: string, input: number, output: number, extra: Record<string, unknown> = {}) => {
  const { raw, ...usage } = normalizeGroqUsage(rawUsage(input, output));
  return { event: "provider-result", operation, detail: { turn: 1, usage, rawUsage: raw, provider: "groq",
    providerRequestId: `req-${operation}-${input}-${output}`, finishReason: "stop", ...extra } };
};
const trial = (system: string, scenario: string, index: number, events: ProofTrial["events"], extra: Partial<ProofTrial> = {}): ProofTrial => ({
  trialId: `c-${scenario}-${index}-${system}`, system, scenario, pair: `${scenario}-${index}`, outcome: "SUCCEEDED",
  exclusionReason: null, outcomeEquivalent: true, outcomeReasons: [], duplicateTrigger: null, events, ...extra,
});
const manifest: ProofManifest = { campaign: "c", provider: "groq", model: "openai/gpt-oss-120b", seed: 7 };

describe("strict provider-reported usage", () => {
  it("accepts only provenance 'reported' with both counts", () => {
    expect(hasReportedUsage(result("analyze-pricing", 10, 5))).toBe(true);
    expect(hasReportedUsage({ event: "provider-result", operation: "x", detail: { usage: { provenance: "unknown", inputTokens: null, outputTokens: null } } })).toBe(false);
    expect(hasReportedUsage({ event: "provider-result", operation: "x", detail: { usage: { provenance: "estimated", inputTokens: 9, outputTokens: 9 } } })).toBe(false);
    expect(hasReportedUsage({ event: "provider-result", operation: "x", detail: { usage: { provenance: "reported", inputTokens: 9, outputTokens: null } } })).toBe(false);
  });

  it("counts unreported calls and pacing waits instead of silently treating them as 0", () => {
    const metrics = llmEventMetrics([
      { event: "provider-start", operation: "analyze-pricing", detail: {} },
      { event: "provider-result", operation: "analyze-pricing", detail: { usage: { provenance: "unknown", inputTokens: null, outputTokens: null } } },
      { event: "pacing-wait", operation: "analyze-features", detail: { waitedMs: 1200 } },
      { event: "pacing-wait", operation: "analyze-features", detail: { waitedMs: 300 } },
    ]);
    expect(metrics.unreportedCalls).toBe(1);
    expect(metrics.pacingWaitMs).toBe(1500);
  });
});

describe("live output cap and provider admission", () => {
  it("reserves prompt plus output cap, the way Groq counts a request against its TPM limit", () => {
    // Groq's 429 reported "Requested 2659" for a 1,170-token prompt with a 1,500-token cap.
    expect(requestedTokens(1_170, 0, 1_500)).toBe(2_670);
    expect(requestedTokens(null, 3_000, 2_500)).toBe(1_000 + 2_500);
  });

  it("overrides every agent step's output cap for every system, leaving the reference definition alone", () => {
    const capped = referenceDefinition({ context: "minimal", provider: "groq", model: "openai/gpt-oss-120b", maxOutputTokens: 2_500 });
    const reference = referenceDefinition({ context: "minimal", provider: "groq", model: "openai/gpt-oss-120b" });
    expect(capped.steps.filter((s) => s.kind === "AGENT").map((s) => s.kind === "AGENT" && s.maxOutputTokens)).toEqual([2_500, 2_500]);
    expect(reference.steps.filter((s) => s.kind === "AGENT").map((s) => s.kind === "AGENT" && s.maxOutputTokens)).toEqual([1_500, 1_500]);
  });
});

describe("token pacer decision", () => {
  it("admits a call that fits the sliding window", () => {
    expect(pacingDecision([{ tokens: 3000, atMs: 10_000 }], 2000, 7000, 20_000)).toMatchObject({ admit: true, waitMs: 0, usedTokens: 3000 });
  });

  it("waits until enough of the oldest entries leave the window", () => {
    const window = [{ tokens: 3000, atMs: 1_000 }, { tokens: 3000, atMs: 30_000 }];
    const decision = pacingDecision(window, 2000, 7000, 40_000);
    expect(decision.admit).toBe(false);
    // The first entry leaves at 61 000 ms; then 3000 + 2000 fits.
    expect(decision.waitMs).toBe(1_000 + 60_000 - 40_000 + 25);
  });

  it("admits an oversize request only into an empty window", () => {
    expect(pacingDecision([], 9000, 7000, 0)).toMatchObject({ admit: true, oversize: true });
    expect(pacingDecision([{ tokens: 10, atMs: 0 }], 9000, 7000, 1_000)).toMatchObject({ admit: false, oversize: true });
  });

  it("never lets serialized reservers exceed the limit together", () => {
    // Simulates the advisory-locked sequence: each decision sees the reservations before it.
    const window: Array<{ tokens: number; atMs: number }> = [];
    let admitted = 0;
    for (let i = 0; i < 10; i++) {
      const decision = pacingDecision(window, 2500, 7000, 5_000);
      if (decision.admit) { window.push({ tokens: 2500, atMs: 5_000 }); admitted++; }
    }
    expect(admitted).toBe(2);
    expect(window.reduce((sum, entry) => sum + entry.tokens, 0)).toBeLessThanOrEqual(7000);
  });
});

describe("wasted tokens", () => {
  it("counts every repeat of a completed step across invocations (D1), and nothing on first calls", () => {
    const tokens = trialTokens([
      result("analyze-pricing", 100, 50), result("analyze-features", 120, 60),
      { event: "invocation-done", operation: null, detail: {} },
      result("analyze-pricing", 100, 55), result("analyze-features", 120, 61),
    ]);
    expect(tokens).toMatchObject({ billed: 666, wasted: 336, repeatedCalls: 2, calls: 4 });
  });
});

describe("token proof", () => {
  const e0 = (system: string, index: number, pricingInput: number, featuresInput: number, out: number) =>
    trial(system, "E0", index, [result("analyze-pricing", pricingInput, out), result("analyze-features", featuresInput, out)]);
  const trials: ProofTrial[] = [
    e0("A1", 0, 500, 520, 100), e0("A1", 1, 500, 520, 104),
    e0("N0", 0, 500, 520, 102), e0("N0", 1, 500, 520, 100),
    e0("N0-history", 0, 500, 1120, 101), e0("N0-history", 1, 500, 1124, 99),
    trial("A1", "E9", 0, [result("analyze-pricing", 500, 100), result("analyze-features", 520, 100)]),
    trial("N0", "E9", 0, [result("analyze-pricing", 500, 100), result("analyze-features", 520, 100), result("analyze-features", 520, 110)]),
    trial("C1", "E9", 0, [result("analyze-pricing", 500, 100), result("analyze-features", 520, 100)]),
    trial("C2", "E9", 0, [result("analyze-pricing", 500, 100), result("analyze-features", 520, 100), result("analyze-features", 520, 90)],
      { outcomeEquivalent: false, outcomeReasons: ["empty feature analysis"] }),
    trial("N0", "E9", 1, [{ event: "provider-result", operation: "analyze-pricing", detail: { usage: { provenance: "unknown", inputTokens: null, outputTokens: null } } }],
      { trialId: "c-E9-0-N0-r1", exclusionReason: "INVALID_USAGE: 1 provider result(s) without provider-reported usage" }),
    trial("A1", "D1-concurrent", 0, [result("analyze-pricing", 500, 100), result("analyze-features", 520, 100)],
      { duplicateTrigger: { mode: "concurrent", responses: [{ status: 201, runId: "r", error: null }, { status: 409, runId: null, error: "CONFLICT" }], runRows: 1 } }),
  ];
  const proof = computeProof(manifest, trials, 7);

  it("shows per-call parity in the negative control: identical input tokens, output difference as an interval", () => {
    const pricing = proof.negativeControl.parity.find((p) => p.operation === "analyze-pricing")!;
    expect(pricing.inputIdentical).toBe(true);
    expect(pricing.outputDifference?.pairs).toBe(2);
    expect(proof.negativeControl.perSystem.every((s) => s.wasted.max === 0)).toBe(true);
  });

  it("measures context bloat as extra input tokens on the same call", () => {
    const features = proof.negativeControl.contextBloat.find((c) => c.operation === "analyze-features")!;
    expect(features.extraInputPerCall).toMatchObject({ min: 600, max: 604 });
  });

  it("reports A1 against each baseline with deterministic counts, ties included, and gates on outcome equivalence", () => {
    const verdict = (system: string) => proof.cells.find((c) => c.scenario === "E9" && c.system === system)!.vsA1!.verdict;
    expect(verdict("N0")).toBe("fewer");
    expect(verdict("C1")).toBe("tie");
    expect(verdict("C2")).toBe("not comparable");
    const n0 = proof.cells.find((c) => c.scenario === "E9" && c.system === "N0")!;
    expect(n0).toMatchObject({ trials: 1, wasted: { mean: 630, min: 630, max: 630, n: 1 }, repeatedCalls: 1 });
  });

  it("frames savings as P(failure) times the work lost, and lists exclusions instead of dropping them", () => {
    const n0 = proof.expectedSavings.find((s) => s.scenario === "E9" && s.baseline === "N0")!;
    expect(n0).toMatchObject({ savedPerFailure: 630, perRunAt: { "0.01": 6.3, "0.05": 31.5, "0.1": 63 } });
    expect(proof.validity.exclusions).toEqual([{ trialId: "c-E9-0-N0-r1", system: "N0", scenario: "E9",
      reason: "INVALID_USAGE: 1 provider result(s) without provider-reported usage" }]);
    expect(proof.duplicateRace).toEqual([{ trialId: "c-D1-concurrent-0-A1", system: "A1", runRows: 1, statuses: [201, 409], raceSafe: true }]);
  });

  it("verify passes on untouched evidence and catches tampering", async () => {
    const dir = await mkdtemp(join(tmpdir(), "token-proof-"));
    const results = trials.map(({ events: _events, ...row }) => row);
    await writeFile(join(dir, "results.jsonl"), `${results.map((r) => JSON.stringify(r)).join("\n")}\n`);
    await writeFile(join(dir, "evidence.jsonl"), `${trials.map((t) => JSON.stringify({ trialId: t.trialId, events: t.events })).join("\n")}\n`);
    const pinned = { ...manifest, evidenceSha256: await sha256File(join(dir, "evidence.jsonl")), resultsSha256: await sha256File(join(dir, "results.jsonl")) };
    await writeFile(join(dir, "manifest.json"), JSON.stringify(pinned));
    await writeTokenProof(dir);
    expect(await verifyTokenProof(dir)).toEqual([]);

    // A hand-edited figure no longer matches the recomputed proof.
    const proofJson = JSON.parse(await readFile(join(dir, "token-proof.json"), "utf8"));
    proofJson.cells[0].wasted.mean += 1;
    await writeFile(join(dir, "token-proof.json"), JSON.stringify(proofJson));
    expect(await verifyTokenProof(dir)).toContain("token-proof.json differs from the proof recomputed from evidence.jsonl");

    // Edited evidence breaks the pinned hash, and a usage count that no longer matches its raw payload is caught.
    const evidence = (await readFile(join(dir, "evidence.jsonl"), "utf8")).replace('"inputTokens":500', '"inputTokens":450');
    await writeFile(join(dir, "evidence.jsonl"), evidence);
    const problems = await verifyTokenProof(dir);
    expect(problems).toContain("evidence.jsonl does not match the manifest's evidenceSha256");
    expect(problems.some((p) => p.includes("inputTokens 450 does not re-derive from the raw payload (500)"))).toBe(true);
  });
});

describe("outcome equivalence", () => {
  const content = ["# Cloud comparison", "", "## Pricing analysis", "", "Pricing text [aws-ec2-pricing]", "",
    "## Managed Kubernetes feature analysis", "", "Feature text [gcp-gke-overview]", "", "## Sources", ""].join("\n");
  const report = (overrides: Record<string, unknown> = {}) => ({ payload_json: { report: {
    title: "Cloud comparison", format: "text/markdown", content, sha256: createHash("sha256").update(content).digest("hex"),
    byteLength: Buffer.byteLength(content), citations: fixedCloudComparisonCorpus.map((s) => s.id).sort(), ...overrides } } });
  const finished = (reason: string) => [{ event: "provider-result", operation: "analyze-features", detail: { finishReason: reason } }];

  it("passes a complete, untruncated report", () => {
    expect(validateReportOutcome([report()], finished("stop"))).toEqual({ equivalent: true, reasons: [] });
  });

  it("fails missing reports, broken hashes, wrong citations, empty sections and truncated calls", () => {
    expect(validateReportOutcome([], []).reasons).toEqual(["no published report"]);
    expect(validateReportOutcome([report({ sha256: "0".repeat(64) })], []).reasons).toContain("sha256 does not match content");
    expect(validateReportOutcome([report({ citations: ["aws-ec2-pricing"] })], []).reasons).toContain("citations are not the six corpus sources");
    const empty = content.replace("Feature text [gcp-gke-overview]", "");
    expect(validateReportOutcome([report({ content: empty, sha256: createHash("sha256").update(empty).digest("hex"), byteLength: Buffer.byteLength(empty) })], []).reasons)
      .toContain("empty feature analysis");
    expect(validateReportOutcome([report()], finished("length")).reasons).toContain("analyze-features finished with length");
  });
});

describe("token proof dry run", () => {
  it("fails when N0-history's largest request cannot fit the per-request cap", () => {
    const base = { cells: [{ scenario: "E0", systems: ["A1", "N0-history"], trials: 5 }], tokensPerCall: 2500, tpmLimit: 7000,
      minTrialIntervalMs: 0, maxOutputTokens: 1500 };
    expect(projectProof({ ...base, maxHistoryPromptTokens: 4000, requestCapTokens: 7000 }).violations).toEqual([]);
    expect(projectProof({ ...base, maxHistoryPromptTokens: 6000, requestCapTokens: 7000 }).violations).toHaveLength(1);
  });

  it("projects wall-clock from the TPM limit and plans extra calls only where a system redoes work", () => {
    const projection = projectProof({ cells: [{ scenario: "E9", systems: ["A1", "N0"], trials: 5 }], tokensPerCall: 2000, tpmLimit: 6000,
      minTrialIntervalMs: 0, overheadMsPerTrial: 0, maxOutputTokens: 1500, maxHistoryPromptTokens: null, requestCapTokens: 6000 });
    expect(projection.expectedCalls).toBe(10 + 15);
    expect(projection.projectedWallClockMs).toBe((25 * 2000 / 6000) * 60_000);
    expect(plannedRepeatCalls("A1", "E2B")).toBe(0);
    expect(plannedRepeatCalls("N1", "E1")).toBe(0);
    expect(plannedRepeatCalls("N0", "D1")).toBe(2);
  });
});
