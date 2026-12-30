// Issues a link that lets one person choose a new password, for the operator of an installation. This
// is how someone without a confirmed email address, or on an installation without email, gets back in.
import { parseArgs } from "node:util";
import { loadConfig } from "@agentflow/config";
import { createDatabase } from "@agentflow/db";
import { findAccount, issuePasswordReset } from "@agentflow/runtime";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { help: { type: "boolean" } } });
if (values.help || positionals.length !== 1) {
  console.log(`pnpm reset-password <username or email>

Prints a link that sets a new password for this account. It works once, for one hour. Pass it to its
owner yourself: whoever opens it gets the account.`);
  process.exitCode = values.help ? 0 : 2;
} else {
  const config = loadConfig();
  const database = createDatabase(config.DATABASE_URL);
  try {
    const account = await findAccount(database, positionals[0]!);
    if (!account) throw new Error("No account has this username or email address");
    const token = await issuePasswordReset(database, account, { id: null }, 3_600_000);
    const webUrl = (config.AGENTFLOW_WEB_URL ?? "http://localhost:4173").replace(/\/+$/, "");
    console.log(`For ${account.username}, within the next hour:\n${webUrl}/reset-password#token=${token}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    await database.end();
  }
}
