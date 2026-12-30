import { watch } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, extname, join, resolve, sep } from "node:path";
import type { Command } from "commander";
import type { CliContext, ContextFactory } from "../context.js";
import { ApiError, CliError, ExitCode, UsageError } from "../errors.js";
import type { CliIO } from "../io.js";
import { renderTable } from "../output/table.js";
import { aborted, confirm } from "../prompt.js";
import { deploy, findProjectFile, ProjectProcess, type Deployment } from "../project.js";
import { starterFiles } from "../starter.js";

const DEV_KEY_MS = 7 * 24 * 60 * 60 * 1000;

const isLocal = (url: string) => /^(localhost|.+\.localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(url).hostname);

/** Fires a while after the last of a burst of changes to the project's code. */
function watchCode(io: CliIO): { changed(): Promise<void>; close(): void } {
  let pending = Promise.withResolvers<void>();
  let timer: NodeJS.Timeout | undefined;
  const watcher = watch(io.cwd, { recursive: true }, (_event, name) => {
    if (name === null) return;
    const parts = name.split(sep);
    if (name !== ".env" && (!/^\.[mc]?[jt]s$/.test(extname(name)) || parts.some((part) => part === "node_modules" || part.startsWith(".")))) return;
    clearTimeout(timer);
    timer = setTimeout(() => pending.resolve(), 200);
  });
  return {
    async changed() {
      await pending.promise;
      pending = Promise.withResolvers();
    },
    close() {
      clearTimeout(timer);
      watcher.close();
    },
  };
}

/** A key that can only run steps, for the project's process. Undone by `revoke`. */
async function devKey(ctx: CliContext): Promise<{ token: string; revoke(): Promise<void> }> {
  const given = ctx.io.env.AGENTFLOW_WORKER_TOKEN;
  if (given) return { token: given, revoke: async () => {} };
  try {
    const { key, token } = await ctx.client.createApiKey({
      name: `agentflow dev on ${hostname()}`.slice(0, 100), role: "worker", expiresAt: new Date(ctx.io.now() + DEV_KEY_MS).toISOString(),
    });
    return {
      token,
      revoke: async () => {
        await ctx.client.revokeApiKey(key.id).catch((error: unknown) =>
          ctx.out.warn(`Could not revoke the key ${key.id}, which expires by itself on ${key.expiresAt}: ${(error as Error).message}`));
      },
    };
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 403) throw error;
    throw new CliError(
      "Your login may not issue the key that runs the steps. Set AGENTFLOW_WORKER_TOKEN to an API key with the role `worker`",
      ExitCode.AUTH, error.code,
    );
  }
}

const report = ({ name, version, versionId, created }: Deployment) =>
  `${name} v${version} ${created ? "published" : "unchanged"} (${versionId})`;

async function dev(ctx: CliContext, file: string): Promise<void> {
  const { io, out, client } = ctx;
  const release = io.trapInterrupts();
  const interrupted = new Promise<void>((done) => {
    if (io.signal.aborted) done();
    io.signal.addEventListener("abort", () => done(), { once: true });
  });
  const code = watchCode(io);
  let key: Awaited<ReturnType<typeof devKey>> | undefined;
  let project: ProjectProcess | undefined;
  try {
    while (!io.signal.aborted) {
      const changed = code.changed();
      try {
        project = await ProjectProcess.load(io, file);
        for (const deployment of await deploy(client, project.workflows)) out.info(report(deployment));
        key ??= await devKey(ctx);
        project.work({ baseUrl: client.baseUrl, token: key.token });
      } catch (error) {
        if (io.signal.aborted) break; // Ctrl-C reached the project's process first
        // What a change to the code can put right.
        if (!(error instanceof CliError) || error.exitCode !== ExitCode.USAGE) throw error;
        out.warn(`Error: ${error.message}`);
        await project?.stop();
        project = undefined;
      }
      const next = Promise.race([changed, interrupted]).then(() => false);
      if (!project || await Promise.race([next, project.exited.then(() => true)])) {
        if (!io.signal.aborted) out.info("Waiting for a change");
        await next;
      }
      if (!io.signal.aborted) out.info("Restarting");
      await project?.stop();
      project = undefined;
    }
  } finally {
    code.close();
    await project?.stop();
    await key?.revoke();
    release();
  }
}

async function init(io: CliIO, directory: string): Promise<{ directory: string; written: string[]; kept: string[] }> {
  const target = resolve(io.cwd, directory);
  await mkdir(target, { recursive: true });
  const written: string[] = [], kept: string[] = [];
  for (const [name, content] of Object.entries(starterFiles(basename(target)))) {
    try {
      await writeFile(join(target, name), content, { flag: "wx" });
      written.push(name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (name === "agentflow.ts") throw new UsageError(`${join(target, name)} exists already. Nothing was changed`);
      kept.push(name);
    }
  }
  return { directory: target, written, kept };
}

export function registerProjectCommands(program: Command, io: CliIO, getContext: ContextFactory): void {
  program
    .command("init [directory]")
    .description("create a project with a workflow of your own steps, and a worker that runs them")
    .action(async (directory = ".") => {
      const result = await init(io, directory);
      const { json, quiet } = program.opts<{ json: boolean; quiet: boolean }>();
      if (json) io.stdout.write(`${JSON.stringify(result)}\n`);
      else if (!quiet) {
        io.stdout.write([
          `Created ${result.written.join(", ")} in ${result.directory}`,
          ...(result.kept.length > 0 ? [`Kept your ${result.kept.join(", ")}`] : []),
          "",
          "Next:",
          ...(directory === "." ? [] : [`  cd ${directory}`]),
          "  npm install <path to agentflow-sdk-0.1.0.tgz>   (the SDK is not published yet)",
          "  agentflow login",
          "  agentflow dev",
          "",
        ].join("\n"));
      }
    });

  program
    .command("deploy")
    .description("publish the project's workflows whose definition changed (your code stays with you)")
    .option("--file <path>", "the file that exports the workflows (default: agentflow.ts)")
    .action(async (opts: { file?: string }) => {
      const ctx = await getContext();
      const project = await ProjectProcess.load(io, findProjectFile(io, opts.file));
      await project.stop();
      const deployments = await deploy(ctx.client, project.workflows);
      ctx.out.data({ workflows: deployments }, {
        render: () => renderTable([
          { header: "WORKFLOW", get: (d) => d.name, max: 48 },
          { header: "VERSION", get: (d) => `v${d.version}` },
          { header: "", get: (d) => (d.created ? "published" : "unchanged") },
          { header: "VERSION ID", get: (d) => d.versionId },
        ], deployments, ctx.out.width),
        ids: () => deployments.map((d) => d.versionId),
      });
    });

  program
    .command("dev")
    .description("publish the project's workflows and run their steps here, again after every change")
    .option("--file <path>", "the file that exports the workflows (default: agentflow.ts)")
    .option("-y, --yes", "do not ask before taking steps from an API on another machine", false)
    .action(async (opts: { file?: string; yes: boolean }) => {
      const ctx = await getContext();
      const file = findProjectFile(io, opts.file);
      // Handlers are named per environment, so this process gets the steps of every run in it.
      if (!isLocal(ctx.client.baseUrl) &&
          !(await confirm(io, `run real steps of ${ctx.client.baseUrl} with the code in this directory`, opts))) throw aborted();
      await dev(ctx, file);
    });
}
