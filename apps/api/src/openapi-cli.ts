// pnpm openapi                  writes apps/api/openapi.v1.json
// pnpm openapi:check <git ref>  fails if the file is out of date, or breaks clients of the one at <git ref>
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { breakingChanges } from "./openapi-compat.js";
import { openApiDocument, type JsonObject } from "./openapi.js";

const name = "apps/api/openapi.v1.json";
const root = fileURLToPath(new URL("../../../", import.meta.url));
const file = fileURLToPath(new URL("../openapi.v1.json", import.meta.url));
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const [mode, ref] = process.argv.slice(2);
const current = openApiDocument();
if (mode === undefined) {
  writeFileSync(file, `${JSON.stringify(current, null, 2)}\n`);
  console.log(`Wrote ${name}`);
} else {
  if (mode !== "--against" || !ref) fail("Usage: pnpm openapi:check <git ref>");
  if (!isDeepStrictEqual(JSON.parse(readFileSync(file, "utf8")), current)) fail(`${name} is out of date. Run: pnpm openapi`);
  // Throws for a ref git does not know, so that a typo or a missing fetch cannot pass as "nothing to compare".
  const commit = git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`).trim();
  if (git("ls-tree", "--name-only", commit, "--", name).trim() === "") {
    console.log(`${ref} has no ${name}, so there is nothing to compare with.`);
  } else {
    const breaking = breakingChanges(JSON.parse(git("show", `${commit}:${name}`)) as JsonObject, current);
    if (breaking.length > 0) fail(`These changes would break clients of /v1, where changes are additive only:\n${breaking.map((entry) => `  ${entry}`).join("\n")}`);
    console.log(`No breaking change since ${ref}.`);
  }
}
