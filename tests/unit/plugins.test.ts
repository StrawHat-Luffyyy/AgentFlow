import { fileURLToPath } from "node:url";
import { loadConfig, pluginModules } from "../../packages/config/src/index.ts";
import { ToolRegistry } from "@agentflow/harness";
import { PluginRegistry, loadPlugins, type AgentFlowPlugin, type WriteHandler } from "@agentflow/plugins";
import researchPlugin, { cloudComparisonWorkflowDefinition, toolResearchWorkflowDefinition } from "@agentflow/research";
import { workflowDefinitionSchema } from "@agentflow/shared";
import { describe, expect, it } from "vitest";
import { z } from "zod";

const write = (more: Partial<WriteHandler> = {}): WriteHandler => ({
  name: "send-invoice", version: "2", effectClass: "UNSAFE_WRITE", requiresApproval: true, destinations: ["api.example.com"],
  inputSchema: z.unknown(), execute: async () => ({ receiverId: "1", receipt: {} }), ...more,
});
const plugin = (more: Partial<AgentFlowPlugin> = {}): AgentFlowPlugin => ({ name: "test", apiVersion: 1, ...more });
const tool = { name: "search", version: "1", description: "Test", effectClass: "PURE" as const, providerSchema: { type: "object" as const }, inputSchema: z.unknown(), outputSchema: z.unknown(), execute: () => ({}) };
const step = { name: "score", execute: () => ({}) };

describe("installing plugins", () => {
  it.each<[string, AgentFlowPlugin[], string]>([
    ["a write without an effect class", [plugin({ writes: [write({ effectClass: undefined as never })] })], "must declare RECEIVER_IDEMPOTENT_WRITE or UNSAFE_WRITE"],
    ["a write that claims to be a read", [plugin({ writes: [write({ effectClass: "PURE" as never })] })], "must declare RECEIVER_IDEMPOTENT_WRITE or UNSAFE_WRITE"],
    ["a write that leaves approval open", [plugin({ writes: [write({ requiresApproval: undefined as never })] })], "requiresApproval"],
    ["a write to an address", [plugin({ writes: [write({ destinations: ["10.0.0.1"] })] })], "host names"],
    ["an agent tool that writes", [plugin({ tools: [{ ...tool, effectClass: "UNSAFE_WRITE" as never }] })], "must be PURE or REPEATABLE_READ"],
    ["an agent tool with a wildcard destination", [plugin({ tools: [{ ...tool, destinations: ["*.example.com"] }] })], "not a host name"],
    ["a handler the runtime has", [plugin({ steps: [{ ...step, name: "finalize" }] })], "already exists"],
    ["a handler of another plugin", [plugin({ steps: [step] }), plugin({ name: "other", writes: [write({ name: "score" })] })], "already exists"],
    ["a plugin twice", [plugin(), plugin()], "installed twice"],
  ])("refuses %s", (_name, plugins, message) => expect(() => new PluginRegistry(plugins)).toThrow(message));

  it("leaves scripted providers out in production", () => {
    expect(new PluginRegistry([researchPlugin]).providers.list().map(({ name }) => name)).toEqual(["scripted-research", "scripted-tool-research"]);
    expect(new PluginRegistry([researchPlugin], { production: true }).providers.list()).toEqual([]);
  });

  it("loads the reference workflow by default, but not in production", () => {
    const connections = { DATABASE_URL: "postgresql://db/x", REDIS_URL: "redis://r" };
    expect(pluginModules(loadConfig({}))).toEqual(["@agentflow/research"]);
    expect(pluginModules(loadConfig({ ...connections, NODE_ENV: "production" }))).toEqual([]);
    expect(pluginModules(loadConfig({ AGENTFLOW_PLUGINS: "none" }))).toEqual([]);
    expect(pluginModules(loadConfig({ ...connections, NODE_ENV: "production", AGENTFLOW_PLUGINS: "a, /opt/b.js" }))).toEqual(["a", "/opt/b.js"]);
  });

  it("loads the example from its path", async () => {
    const registry = await loadPlugins([fileURLToPath(new URL("../../examples/plugin.mjs", import.meta.url))], (specifier) => import(/* @vite-ignore */ specifier));
    expect(registry.tools.has("look-up-country")).toBe(true);
    const send = { key: "send", kind: "TOOL" as const, handler: "create-invoice", toolVersion: "1", effectClass: "RECEIVER_IDEMPOTENT_WRITE" as const };
    expect(() => registry.assertSupported({ steps: [send] })).toThrow("needs an approval step");
  });

  it("stops at a module it cannot load, or that is no plugin", async () => {
    const load = (module: unknown, name = "x") => loadPlugins([name], async () => module);
    expect((await load({ default: plugin({ steps: [step] }) })).tools).toBeInstanceOf(ToolRegistry);
    await expect(load({ plugin: plugin() })).rejects.toThrow("no valid default export");
    await expect(load({ default: { ...plugin(), apiVersion: 2 } })).rejects.toThrow("apiVersion");
    await expect(load({ default: { ...plugin(), tool: [] } })).rejects.toThrow("tool");
    await expect(load({}, "./local.js")).rejects.toThrow("absolute path");
    await expect(loadPlugins(["missing"], () => Promise.reject(new Error("not found")))).rejects.toThrow("Plugin missing could not be loaded: not found");
  });
});

describe("checking a definition", () => {
  const registry = new PluginRegistry([plugin({ tools: [tool], steps: [step], writes: [write()] })]);
  const approval = { key: "review", kind: "APPROVAL", handler: "approval", reviewerRole: "r", expiresAfterMs: 1_000 };
  const send = { key: "send", kind: "TOOL", handler: "send-invoice", toolVersion: "2", effectClass: "UNSAFE_WRITE" };
  const agent = { key: "think", kind: "AGENT", handler: "agent", provider: "p", model: "m", instructions: "x", allowedTools: ["search"] };
  const check = (...steps: unknown[]) => () => registry.assertSupported(workflowDefinitionSchema.parse({ steps }));

  it("accepts what is installed and what is built in", () => {
    expect(check({ key: "a", handler: "score" }, { key: "b", handler: "finalize" }, agent, approval, send)).not.toThrow();
  });
  it.each<[string, unknown[], string]>([
    ["an unknown step handler", [{ key: "a", handler: "select-aws-sources" }], "No installed plugin has the step handler select-aws-sources"],
    ["an unknown tool", [{ ...agent, allowedTools: ["search", "delete"] }], "No installed plugin has the tool delete"],
    ["an unknown write", [{ ...send, handler: "send-money" }], "No installed plugin has the write send-money"],
    ["a step handler as a write", [{ ...send, handler: "score" }], "No installed plugin has the write score"],
    ["a weaker effect class", [approval, { ...send, effectClass: "RECEIVER_IDEMPOTENT_WRITE" }], "send-invoice is UNSAFE_WRITE"],
    ["another version", [approval, { ...send, toolVersion: "1" }], "The installed version of send-invoice is 2"],
    ["a missing approval", [send], "needs an approval step directly before it"],
    ["an approval of something else", [approval, { key: "a", handler: "score" }, send], "needs an approval step directly before it"],
  ])("refuses %s", (_name, steps, message) => expect(check(...steps)).toThrow(message));

  it("accepts both workloads of the reference plugin", () => {
    const research = new PluginRegistry([researchPlugin]);
    research.assertSupported(cloudComparisonWorkflowDefinition());
    research.assertSupported(toolResearchWorkflowDefinition());
  });
});

describe("tool results", () => {
  it("are limited in size, because every later turn repeats them", async () => {
    const tools = new ToolRegistry().register({ ...tool, maxResultBytes: 20, execute: () => "x".repeat(19) });
    await expect(tools.execute({ id: "1", name: "search", arguments: {} }, ["search"], {
      runId: "r", logicalOperationId: "l", attemptId: "a", toolCallId: "1", deadlineAt: new Date(Date.now() + 5_000),
    })).rejects.toMatchObject({ code: "TOOL_RESULT_TOO_LARGE" });
  });
});
