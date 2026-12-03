/**
 * Live-provider tests call the real Gemini/Groq APIs and spend tokens on the configured key.
 * A key in the environment or .env is not enough to run them: the run must ask for them, through
 * `pnpm test:gemini-live` / `pnpm test:groq-live` (which pass `--mode live`) or AGENTFLOW_LIVE_TESTS=1.
 * Plain `pnpm test` therefore never spends tokens.
 */
export const liveTestsRequested =
  import.meta.env.MODE === "live" || process.env.AGENTFLOW_LIVE_TESTS === "1";

/** Loads .env for the key only when live tests were requested, so plain runs never read it here. */
export function liveKey(name: "GEMINI_API_KEY" | "GROQ_API_KEY"): string | undefined {
  if (!liveTestsRequested) return undefined;
  if (!process.env[name]) {
    try {
      process.loadEnvFile?.();
    } catch {
      // .env is optional
    }
  }
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}
