import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/**
 * Content security policy, second line of defence for rendered model output. The dev server injects
 * inline scripts and uses a websocket, so it only gets the image and plugin rules.
 */
function contentSecurityPolicy(): Plugin {
  let policy: string;
  return {
    name: "content-security-policy",
    configResolved(config) {
      const images = "img-src 'self' data:; object-src 'none'; base-uri 'self'";
      const apiBase = config.env.VITE_API_BASE_URL as string | undefined;
      const api = apiBase && /^https?:/.test(apiBase) ? ` ${new URL(apiBase).origin}` : "";
      policy = config.command === "serve" ? images
        : `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self'${api}; form-action 'self'; ${images}`;
    },
    transformIndexHtml: () => [{ tag: "meta", attrs: { "http-equiv": "Content-Security-Policy", content: policy }, injectTo: "head-prepend" }],
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), contentSecurityPolicy()],
  server: {
    port: Number(process.env.AGENTFLOW_WEB_PORT ?? 4173),
    // The e2e stack needs its exact port; plain dev keeps Vite's fallback to the next free one.
    strictPort: Boolean(process.env.AGENTFLOW_WEB_PORT),
    proxy: {
      "/api": {
        // The Playwright console tests point this at their isolated API.
        target: process.env.AGENTFLOW_API_PROXY_TARGET ?? "http://127.0.0.1:3000",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/, ""),
      },
    },
  },
});
