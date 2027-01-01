// The SDK as others get it: packed, installed by npm in a project outside this repository, and compiled
// against with the declarations in the package (AUDIT.md D-04).
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { projectWithSdk } from "../support/sdk-package.ts";

const modules = fileURLToPath(new URL("../../node_modules/", import.meta.url));
let project: ReturnType<typeof projectWithSdk>;
beforeAll(() => { project = projectWithSdk(); }, 120_000);
afterAll(() => project?.remove());

describe("the packed SDK", () => {
  it("holds compiled code and declarations, and depends on nothing", () => {
    const installed = join(project.directory, "node_modules/@agentflow/sdk");
    const manifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
    expect(manifest.dependencies ?? {}).toEqual({});
    expect(manifest.exports["."]).toEqual({ types: "./dist/index.d.ts", default: "./dist/index.js" });
    expect(readdirSync(installed).sort()).toEqual(["LICENSE", "README.md", "dist", "package.json"]);
    const files = readdirSync(join(installed, "dist"));
    expect(files.filter((name) => !/\.(js|d\.ts)$/.test(name))).toEqual([]);
    const imported = files.flatMap((name) => [...readFileSync(join(installed, "dist", name), "utf8").matchAll(/(?:from |import\()"([^"]+)"/g)].map((match) => match[1]!));
    expect(imported.filter((name) => !/^(\.\/|node:)/.test(name))).toEqual([]);
  });

  it("runs in plain Node, without a TypeScript loader", () => {
    writeFileSync(join(project.directory, "plain.mjs"), `
      import { AgentFlowClient, defineWorkflow } from "@agentflow/sdk";
      import { Worker } from "@agentflow/sdk/worker";
      console.log(typeof new AgentFlowClient({ baseUrl: "http://localhost" }).createRun, defineWorkflow({ name: "x" }).name, typeof Worker);
    `);
    expect(project.run("node plain.mjs").trim()).toBe("function x function");
  });

  it("types the client, the example, and what one step hands to the next", () => {
    writeFileSync(join(project.directory, "types.ts"), `
      import { AgentFlowClient, defineWorkflow, type Run } from "@agentflow/sdk";
      const client = new AgentFlowClient({ baseUrl: "http://localhost", token: "t" });
      export const run: Promise<Run> = client.createRun({ workflowVersionId: "v", input: {} });
      // @ts-expect-error a field the contract does not have
      void client.createRun({ workflowVersionId: "v", input: {}, maxToken: 5 });
      // @ts-expect-error a required field
      void client.createRun({ input: {} });
      // @ts-expect-error a query parameter the contract does not have
      void client.listRuns({ state: "FAILED" });
      void run.then(({ publicStatus }) => publicStatus === "RUNNING" || publicStatus === "ADDED_LATER");

      interface Order { cents: number }
      const base = defineWorkflow<Order>({ name: "orders" })
        .step({ handler: "a", effectClass: "PURE", run: (order) => ({ at: new Date(), doubled: order.cents * 2, nested: [{ n: 1 }] }) })
        .approval({ key: "review", reviewerRole: "reviewer", expiresAfterMs: 60_000 });
      base.step({ handler: "b", effectClass: "PURE", run: ({ at, doubled, nested }) => ({ text: at.slice(0, 4), sum: doubled + nested[0]!.n }) });
      // @ts-expect-error a date arrives as a string
      base.step({ handler: "b", effectClass: "PURE", run: ({ at }) => ({ year: at.getFullYear() }) });
      // @ts-expect-error the step before does not return it
      base.step({ handler: "b", effectClass: "PURE", run: (input: { missing: string }) => input });
      // @ts-expect-error a step must say what it does to the outside
      base.step({ handler: "b", run: () => ({}) });
      // @ts-expect-error an output is an object
      base.step({ handler: "b", effectClass: "PURE", run: () => "text" });
      base.builtIn<{ content: string }>({ key: "write", kind: "AGENT", handler: "agent", provider: "groq", model: "m", instructions: "i" })
        .step({ handler: "c", effectClass: "PURE", run: ({ content }) => ({ length: content.length }) });
    `);
    // The code shown in the documentation.
    const shown = ["README.md", "packages/sdk/README.md"].flatMap((file) => {
      const text = readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
      const code = [...text.matchAll(/```ts\r?\n(.*?)```/gs)].map((match) => match[1]!).filter((block) => block.includes("@agentflow/sdk"));
      expect(code, file).not.toEqual([]);
      return code.map((block, index) => {
        const name = `shown-${file.replaceAll("/", "-")}-${index}.ts`;
        writeFileSync(join(project.directory, name), block);
        return name;
      });
    });
    // Declarations are checked too, and without DOM types, as in a server project.
    const options = `--noEmit --strict --exactOptionalPropertyTypes --noUncheckedIndexedAccess --skipLibCheck false --target ES2023 --lib ES2023 --types node --typeRoots "${modules}@types"`;
    const compile = (more: string) => {
      try {
        return project.run(`node "${modules}typescript/bin/tsc" ${options} ${more} worker.ts types.ts ${shown.join(" ")}`);
      } catch (error) {
        return (error as { stdout: string }).stdout;
      }
    };
    expect(compile("--module NodeNext")).toBe("");
    expect(compile("--module ESNext --moduleResolution Bundler")).toBe("");
  }, 60_000);
});
