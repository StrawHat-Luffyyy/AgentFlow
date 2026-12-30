// Shows or changes the limits of one environment, for the operator of an installation. Tenants cannot
// change their own limits, so this talks to the database and there is no API route for it.
import { parseArgs } from "node:util";
import { limitDefaults, loadConfig } from "@agentflow/config";
import { createDatabase } from "@agentflow/db";
import { readEnvironmentLimits, setEnvironmentLimits, type EnvironmentLimits } from "@agentflow/runtime";

const usage = `pnpm limits <environment id> [--open-runs <n>] [--running-steps <n>] [--tokens-per-day <n>]

Prints the limits of an environment, after changing the ones given. "default" returns one to the
installation's default. GET /organizations lists environment ids.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    "open-runs": { type: "string" }, "running-steps": { type: "string" }, "tokens-per-day": { type: "string" },
    help: { type: "boolean" },
  },
});
const environmentId = positionals[0];

function changed(name: "open-runs" | "running-steps" | "tokens-per-day", minimum: number): number | null | undefined {
  const value = values[name];
  if (value === undefined) return undefined;
  if (value === "default") return null;
  const number = Number(value);
  if (!/^\d+$/.test(value) || number < minimum || !Number.isSafeInteger(number)) {
    throw new Error(`--${name} must be "default" or a whole number of at least ${minimum}`);
  }
  return number;
}

if (values.help || positionals.length !== 1 || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(environmentId!)) {
  console.log(usage);
  process.exitCode = values.help ? 0 : 2;
} else {
  const config = loadConfig();
  const database = createDatabase(config.DATABASE_URL);
  try {
    const changes = Object.fromEntries(Object.entries({
      maxOpenRuns: changed("open-runs", 0), maxRunningSteps: changed("running-steps", 1), maxTokensPerDay: changed("tokens-per-day", 0),
    }).filter(([, value]) => value !== undefined)) as Partial<EnvironmentLimits>;
    const own = Object.keys(changes).length > 0
      ? await setEnvironmentLimits(database, environmentId!, changes)
      : await readEnvironmentLimits(database, environmentId!);
    const defaults = limitDefaults(config);
    for (const name of ["maxOpenRuns", "maxRunningSteps", "maxTokensPerDay"] as const) {
      console.log(`${name}: ${own[name] ?? `${defaults[name] ?? "unlimited"} (default)`}`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    await database.end();
  }
}
