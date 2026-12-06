import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  a0Duplicates,
  a1CheckpointP95Range,
  a1PrimaryTotals,
  dbosTotals,
  primaryOutcome,
  repeatedCallsPerRun,
  simulatedTrials,
} from "../../apps/site/evidence/derive.js";
import {
  DEMO_CAMPAIGN,
  EvidenceError,
  MEASURED_CAMPAIGNS,
  SIMULATED_CAMPAIGNS,
  loadEvidence,
} from "../../apps/site/evidence/load.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

// Expected values are the ones README §9 and §15 state; the site must agree with the README.
describe("site evidence loader", () => {
  const { evidence, sourceFiles } = loadEvidence(repoRoot);

  it("loads exactly the campaigns README §15 cites, with provenance kept apart", () => {
    expect(evidence.measured.map((campaign) => campaign.dir)).toEqual(MEASURED_CAMPAIGNS.map((campaign) => campaign.dir));
    expect(evidence.simulated.map((campaign) => campaign.dir)).toEqual(["e5-safety-1000", "granularity-ablation"]);
    expect(evidence.measured.every((campaign) => campaign.provenance === "measured")).toBe(true);
    expect(evidence.simulated.every((campaign) => campaign.provenance === "simulated")).toBe(true);
    expect(evidence.measured.some((campaign) => campaign.dir.startsWith("e5") || campaign.dir.startsWith("granularity"))).toBe(false);
    expect(sourceFiles.length).toBe(MEASURED_CAMPAIGNS.length * 2 + SIMULATED_CAMPAIGNS.length * 2 + 1);
  });

  it("derives the primary-matrix and ablation headlines", () => {
    const a1 = a1PrimaryTotals(evidence);
    expect(a1).toMatchObject({ trials: 40, duplicates: 0, committedReexecutions: 0, trialsPerCondition: 5 });
    expect(a1.scenarios).toEqual(["E0", "E1", "E2", "E3", "E4", "E5", "E6", "E7"]);
    expect(a0Duplicates(evidence, "E5")).toMatchObject({ duplicates: 5, trials: 5 });
    expect(a0Duplicates(evidence, "E6")).toMatchObject({ duplicates: 5, trials: 5 });
    expect(dbosTotals(evidence)).toMatchObject({ trials: 25, duplicates: 0, committedReexecutions: 0 });
    const range = a1CheckpointP95Range(evidence);
    expect(range.min).toBeGreaterThan(0);
    expect(range.max).toBeGreaterThanOrEqual(range.min);
  });

  it("keeps the ambiguous-write outcome: A1 on E6 ends UNKNOWN, not SUCCEEDED", () => {
    expect(primaryOutcome(evidence, "A1", "E6").outcomes).toEqual({ UNKNOWN: 5 });
    expect(primaryOutcome(evidence, "B0", "E5").duplicates).toBe(5);
  });

  it("derives the multi-call result: repeats follow journal granularity", () => {
    const result = repeatedCallsPerRun(evidence, "E2B");
    expect(result).toMatchObject({ callsPerRun: 5, crashTurn: 3 });
    expect(Object.fromEntries(result.rows.map((row) => [row.system, row.perRun]))).toEqual({
      A1: 0,
      "A1-nojournal": 3,
      C1: 0,
      "C1-step": 3,
      C2: 3,
      DBOS: 3,
    });
  });

  it("counts modelled trials separately", () => {
    expect(simulatedTrials(evidence, "e5-safety-1000").trials).toBe(4000);
    expect(simulatedTrials(evidence, "granularity-ablation").trials).toBe(900);
  });

  it("builds the DEMO tracking slip from the audit run's raw evidence", () => {
    const demo = evidence.demo;
    expect(demo.dir).toBe(DEMO_CAMPAIGN);
    expect(demo.lifecycle).toBe("SUCCEEDED");
    expect(demo.steps.map((step) => step.key)).toEqual([
      "search-aws",
      "search-azure",
      "search-gcp",
      "collect-sources",
      "analyze-pricing",
      "analyze-features",
      "generate-report",
      "approve-publication",
      "publish-report",
    ]);
    const features = demo.steps.find((step) => step.key === "analyze-features");
    expect(features?.fault).toBe("before-operation");
    expect(features?.attempts.map((attempt) => attempt.epoch)).toEqual([1, 2]);
    expect(demo.steps.find((step) => step.key === "publish-report")?.fault).toBe("after-receiver-commit");
    expect(demo.steps.find((step) => step.key === "approve-publication")?.kind).toBe("approval");
    expect(demo).toMatchObject({
      faults: 2,
      receiverEffects: 1,
      publishAttempts: 2,
      duplicates: 0,
      approvalSurvivedRestart: true,
      recordedOn: "2026-10-04",
    });
  });
});

describe("site evidence loader failures", () => {
  let scratch: string | undefined;
  afterEach(() => {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    scratch = undefined;
  });

  function copyCitedEvidence(): string {
    scratch = mkdtempSync(join(tmpdir(), "site-evidence-"));
    for (const { dir } of [...MEASURED_CAMPAIGNS, ...SIMULATED_CAMPAIGNS]) {
      mkdirSync(join(scratch, "evaluation-results", dir), { recursive: true });
      for (const file of ["manifest.json", "summary.json"]) {
        copyFileSync(join(repoRoot, "evaluation-results", dir, file), join(scratch, "evaluation-results", dir, file));
      }
    }
    copyFileSync(
      join(repoRoot, "evaluation-results", DEMO_CAMPAIGN, "evidence.jsonl"),
      join(scratch, "evaluation-results", DEMO_CAMPAIGN, "evidence.jsonl"),
    );
    return scratch;
  }

  it("loads from a copy of only the cited files", () => {
    expect(loadEvidence(copyCitedEvidence()).evidence.measured).toHaveLength(MEASURED_CAMPAIGNS.length);
  });

  it("fails on a malformed summary", () => {
    const root = copyCitedEvidence();
    writeFileSync(join(root, "evaluation-results", "real-primary-matrix", "summary.json"), JSON.stringify({ groups: [{ system: "A1" }] }));
    expect(() => loadEvidence(root)).toThrow(EvidenceError);
    expect(() => loadEvidence(root)).toThrow(/real-primary-matrix\/summary.json/);
  });

  it("fails when a cited campaign is missing", () => {
    const root = copyCitedEvidence();
    rmSync(join(root, "evaluation-results", "real-tool-research"), { recursive: true });
    expect(() => loadEvidence(root)).toThrow(/real-tool-research\/manifest.json is missing/);
  });
});
