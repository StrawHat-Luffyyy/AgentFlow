import { defineTool, type AgentFlowPlugin } from "@agentflow/plugins";
import { cloudComparisonCorpusManifest } from "./corpus.js";
import { ScriptedResearchProvider } from "./provider.js";
import { executeReferenceDeterministicOperation, referenceHandlers } from "./runtime.js";
import { readSourceTool, ScriptedToolResearchProvider } from "./tool-research.js";
import { cloudComparisonSetupSchema, ensureCloudComparisonWorkflow } from "./workflow.js";

/** The reference workflow. Installed by default outside production only. */
export const researchPlugin: AgentFlowPlugin = {
  name: "research",
  apiVersion: 1,
  providers: [
    { provider: new ScriptedResearchProvider(), models: ["cloud-comparison-scripted-v1"], scripted: true },
    { provider: new ScriptedToolResearchProvider(), models: ["tool-research-scripted-v1"], scripted: true },
  ],
  tools: [defineTool(readSourceTool)],
  steps: [...referenceHandlers].map((name) => ({
    name,
    execute: (operation, { database }) => executeReferenceDeterministicOperation(database, operation),
  })),
  references: [{
    name: "cloud-comparison",
    corpus: { name: "cloud-comparison-v1", manifest: cloudComparisonCorpusManifest },
    ensure: (database, setup, owner) => ensureCloudComparisonWorkflow(database, cloudComparisonSetupSchema.parse(setup), owner),
  }],
};
export default researchPlugin;
