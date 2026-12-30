// Shows or changes the limits of one environment and whether its approvals need a second person, for
// the operator of an installation. Tenants cannot change their own, so this talks to the database and
// there is no API route for it.
import { parseArgs } from "node:util";
import { limitDefaults, loadConfig } from "@agentflow/config";
import { createDatabase } from "@agentflow/db";
import { readEnvironmentSettings, setEnvironmentSettings, type EnvironmentSettings } from "@agentflow/runtime";

const usage = `pnpm limits <environment id> [--open-runs <n>] [--running-steps <n>] [--tokens-per-day <n>]
                              [--separate-approvers <on|off>]

Prints the limits of an environment, after changing the ones given. "default" returns one to the
installation's default. With --separate-approvers on, whoever started a run cannot decide its
approvals. GET /organizations lists environment ids.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    "open-runs": { type: "string" }, "running-steps": { type: "string" }, "tokens-per-day": { type: "string" },
    "separate-approvers": { type: "string" },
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

function separateApprovers(): boolean | undefined {
  const value = values["separate-approvers"];
  if (value !== undefined && value !== "on" && value !== "off") throw new Error("--separate-approvers must be on or off");
  return value === undefined ? undefined : value === "on";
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
      separateApprovers: separateApprovers(),
    }).filter(([, value]) => value !== undefined)) as Partial<EnvironmentSettings>;
    const own = Object.keys(changes).length > 0
      ? await setEnvironmentSettings(database, environmentId!, changes)
      : await readEnvironmentSettings(database, environmentId!);
    const defaults = limitDefaults(config);
    for (const name of ["maxOpenRuns", "maxRunningSteps", "maxTokensPerDay"] as const) {
      console.log(`${name}: ${own[name] ?? `${defaults[name] ?? "unlimited"} (default)`}`);
    }
    console.log(`separateApprovers: ${own.separateApprovers ? "on" : "off"}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    await database.end();
  }
}
