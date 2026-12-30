// The process that holds a project's code, started by project.ts. It loads the project file, reports the
// workflows in it, and then runs their steps if it is told to.
import { once } from "node:events";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type { WorkflowDefinition } from "@agentflow/sdk";

/** First argument of a process of this kind. */
export const PROJECT_PROCESS = "__project";

export interface ProjectWorkflow {
  name: string;
  description: string;
  definition: WorkflowDefinition;
}
/** From this process, once the project is loaded. */
export interface Loaded { workflows: ProjectWorkflow[] }
/** To this process: run steps until the channel closes. */
export interface Work { baseUrl: string; token: string }

/** Told by its shape, since the class is from the project's copy of the SDK. */
function isWorkflow(value: unknown): value is ProjectWorkflow & { handlers: Record<string, never> } {
  const { name, definition, handlers } = (value ?? {}) as Partial<Record<string, unknown>>;
  return typeof name === "string" && typeof handlers === "object" && Array.isArray((definition as { steps?: unknown } | undefined)?.steps);
}

export async function runProjectProcess(file: string): Promise<never> {
  let stop = () => process.exit();
  // Also when the command that started this process was killed: nobody would stop it otherwise.
  process.on("disconnect", () => stop());

  const project = await import(pathToFileURL(file).href) as Record<string, unknown>;
  const workflows = [...new Set(Object.values(project).flat())].filter(isWorkflow);
  process.send!({ workflows: workflows.map(({ name, description, definition }) => ({ name, description, definition })) } satisfies Loaded);
  const [{ baseUrl, token }] = await once(process, "message") as [Work];

  // The project's copy of the SDK, not ours: a StepError is one only to the copy its handlers import.
  const { resolve } = createRequire(file);
  const { AgentFlowClient } = await import(pathToFileURL(resolve("@agentflow/sdk")).href) as typeof import("@agentflow/sdk");
  const { Worker } = await import(pathToFileURL(resolve("@agentflow/sdk/worker")).href) as typeof import("@agentflow/sdk/worker");
  const log = (message: string) => process.stderr.write(`${message}\n`);
  const worker = new Worker({
    client: new AgentFlowClient({ baseUrl, token }), workflows, handleSignals: false, logger: { info: log, error: log },
  });
  stop = () => { worker.stop(); return undefined as never; };
  let interrupted = false;
  process.on("SIGINT", () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    stop();
  });
  try {
    await worker.run();
  } catch (error) {
    log(`The worker stopped: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  process.exit(0); // whatever the project keeps open, such as a database pool
}
