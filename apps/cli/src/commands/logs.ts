import type { Command } from "commander";
import type { ContextFactory } from "../context.js";
import { CliError, ExitCode, ExitWith } from "../errors.js";
import { parseDuration } from "../output/duration.js";
import { resolveRunId } from "../resolve-id.js";
import { eventLine, watchRun } from "../watch.js";

export function registerLogsCommand(program: Command, getContext: ContextFactory): void {
  program
    .command("logs [run]")
    .description("show what happened in a run, by default the newest (what your handlers print stays in their worker)")
    .option("-f, --follow", "keep printing until the run ends (exit code as for runs watch)", false)
    .option("--interval <duration>", "how often to look, with --follow", "1s")
    .action(async (raw: string | undefined, opts: { follow: boolean; interval: string }) => {
      const intervalMs = parseDuration(opts.interval);
      const ctx = await getContext();
      const id = raw === undefined ? (await ctx.client.listRuns({ limit: 1 })).runs[0]?.id : await resolveRunId(ctx.client, raw);
      if (id === undefined) throw new CliError("No runs yet", ExitCode.NOT_FOUND, "NOT_FOUND");
      if (raw === undefined) ctx.out.info(`Run ${id}`);
      if (opts.follow) {
        const code = await watchRun(ctx, id, { intervalMs: Math.max(100, intervalMs), untilTerminal: true, events: true });
        if (code !== ExitCode.OK) throw new ExitWith(code);
        return;
      }
      const run = await ctx.client.getRun(id);
      const body = await ctx.client.runHistory(id);
      ctx.out.data(body, { render: () => body.events.map((event) => eventLine(event, run)).join("\n") });
    });
}
