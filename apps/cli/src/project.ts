import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createWorkflowVersionSchema } from "@agentflow/shared";
import type { ApiClient } from "./api-client.js";
import { CliError, ExitCode, UsageError } from "./errors.js";
import { validateRequest } from "./input.js";
import type { CliIO } from "./io.js";
import { PROJECT_PROCESS, type Loaded, type ProjectWorkflow, type Work } from "./project-process.js";

const PROJECT_FILES = ["agentflow.ts", "agentflow.js", "agentflow.mjs"];

export function findProjectFile(io: CliIO, given: string | undefined): string {
  const file = (given === undefined ? PROJECT_FILES : [given]).map((name) => resolve(io.cwd, name)).find((path) => existsSync(path));
  if (file) return file;
  throw new UsageError(given === undefined
    ? `No ${PROJECT_FILES[0]} in ${io.cwd}. Create one with \`agentflow init\`, or name the file with --file`
    : `No such file: ${given}`);
}

/** A project's code, loaded in a process of its own. */
export class ProjectProcess {
  readonly exited: Promise<unknown>;
  private constructor(private readonly child: ChildProcess, readonly workflows: ProjectWorkflow[]) {
    this.exited = child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : once(child, "exit");
  }

  static async load(io: CliIO, file: string): Promise<ProjectProcess> {
    const own = io.stdout === process.stdout;
    const child = fork(io.entry, [PROJECT_PROCESS, file], {
      cwd: io.cwd,
      // Not the login: a project's code, and all that it imports, needs only the key it gets from `work`.
      env: Object.fromEntries(Object.entries(io.env).filter(([name]) => !/^AGENTFLOW_(WORKER_)?TOKEN$/i.test(name))),
      execArgv: [...process.execArgv, "--disable-warning=ExperimentalWarning", ...(existsSync(join(io.cwd, ".env")) ? ["--env-file=.env"] : [])],
      stdio: ["ignore", own ? "inherit" : "pipe", own ? "inherit" : "pipe", "ipc"],
    });
    child.stdout?.on("data", (chunk) => io.stdout.write(chunk));
    child.stderr?.on("data", (chunk) => io.stderr.write(chunk));
    const loaded = await new Promise<Loaded | undefined>((done, fail) => {
      child.once("message", (message) => done(message as Loaded));
      child.once("exit", () => done(undefined));
      child.once("error", fail);
    });
    // Node has said why, above.
    if (!loaded) throw new CliError(`Could not load ${file}`, ExitCode.USAGE, "PROJECT_INVALID");
    const project = new ProjectProcess(child, loaded.workflows);
    try {
      project.#check(file);
    } catch (error) {
      await project.stop();
      throw error;
    }
    return project;
  }

  /** Everything is checked before anything is published. */
  #check(file: string): void {
    if (this.workflows.length === 0) throw new UsageError(`${file} exports no workflow. Export what \`defineWorkflow\` returned`);
    const names = new Set<string>();
    for (const { name, definition } of this.workflows) {
      if (names.has(name)) throw new UsageError(`${file} exports two workflows called ${name}`);
      names.add(name);
      try {
        validateRequest(createWorkflowVersionSchema, { definition });
      } catch (error) {
        throw error instanceof UsageError ? new UsageError(`Workflow ${name}: ${error.message}`, error.details) : error;
      }
    }
  }

  /** Runs the steps of its workflows. */
  work(work: Work): void {
    this.child.send(work);
  }

  /** Lets it finish the step in hand, if it runs any. */
  async stop(): Promise<void> {
    if (this.child.connected) this.child.disconnect();
    await this.exited;
  }
}

export interface Deployment {
  name: string;
  workflowId: string;
  versionId: string;
  version: number;
  /** False if this definition had been published before. */
  created: boolean;
}

/** Publishes each workflow whose definition changed. The API decides what changed, and numbers the versions. */
export async function deploy(client: ApiClient, workflows: readonly ProjectWorkflow[]): Promise<Deployment[]> {
  const existing = (await client.listWorkflows()).workflows;
  const deployments: Deployment[] = [];
  for (const { name, description, definition } of workflows) {
    // Names are not unique. The list is newest first, and the oldest is what everyone agrees on, also
    // after two first deployments at once created two.
    const found = existing.findLast((workflow) => workflow.name === name);
    const { id } = found ?? await client.createWorkflow({ name, description });
    const version = await client.publishVersion(id, { definition });
    deployments.push({
      name, workflowId: id, versionId: version.id, version: version.version, created: version.version > (found?.latestVersion ?? 0),
    });
  }
  return deployments;
}
