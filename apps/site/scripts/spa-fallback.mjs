// GitHub Pages serves 404.html for unknown paths; a copy of index.html lets the SPA route them.
import { copyFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
if (!existsSync(`${dist}index.html`)) {
  console.error("spa-fallback: dist/index.html is missing; run vite build first.");
  process.exit(1);
}
copyFileSync(`${dist}index.html`, `${dist}404.html`);
console.log("spa-fallback: wrote dist/404.html");
