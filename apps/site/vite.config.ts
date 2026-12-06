import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import { loadEvidence } from "./evidence/load.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const VIRTUAL_ID = "virtual:evidence";
const RESOLVED_ID = `\0${VIRTUAL_ID}`;

/** Reads the cited campaigns at build and dev time. A missing campaign or schema drift fails the build. */
function evidence(): Plugin {
  return {
    name: "agentflow-evidence",
    resolveId(source) {
      return source === VIRTUAL_ID ? RESOLVED_ID : undefined;
    },
    load(id) {
      if (id !== RESOLVED_ID) return undefined;
      const { evidence: data, sourceFiles } = loadEvidence(repoRoot);
      for (const file of sourceFiles) this.addWatchFile(file);
      return `export default ${JSON.stringify(data)};`;
    },
  };
}

export default defineConfig({
  base: process.env.SITE_BASE ?? "/",
  plugins: [react(), tailwindcss(), evidence()],
  server: { port: 4190 },
  preview: { port: 4191 },
});
