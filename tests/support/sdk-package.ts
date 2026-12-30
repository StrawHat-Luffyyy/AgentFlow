import { execSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));

/** A new project outside the repository, with the packed SDK installed by npm and the example worker beside it. */
export const projectWithSdk = () => newProject(["sdk"]);
/** The same with the packed CLI too. */
export const projectWithCli = () => newProject(["sdk", "cli"]);

function newProject(packages: Array<"sdk" | "cli">) {
  const directory = mkdtempSync(join(tmpdir(), "agentflow-sdk-"));
  const run = (command: string, cwd = directory) => execSync(command, { cwd, encoding: "utf8", stdio: "pipe" });
  const remove = () => rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  try {
    for (const name of packages) run(`pnpm ${name}:pack --pack-destination "${directory}"`, root);
    writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "outside", private: true, type: "module" }));
    const tarballs = readdirSync(directory).filter((name) => name.endsWith(".tgz")).map((name) => `./${name}`).join(" ");
    // The SDK offline, so that a dependency on anything that is not in the tarball fails here. The CLI has some.
    run(`npm install ${packages.includes("cli") ? "--prefer-offline" : "--offline"} --no-audit --no-fund ${tarballs}`);
    cpSync(join(root, "examples/sdk-worker.ts"), join(directory, "worker.ts"));
  } catch (error) {
    remove();
    throw error;
  }
  return { directory, run, remove };
}
