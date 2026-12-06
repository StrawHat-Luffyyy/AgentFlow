import { setTimeout as delay } from "node:timers/promises";

/** Bearer token the DEMO uses when neither AGENTFLOW_DEMO_TOKEN nor --token is given. Publicly known. */
export const DEMO_TOKEN = "agentflow-demo-token-12345678901234567890123456789012";

export interface SupervisorConfig {
  isDemo: boolean;
  apiPort: number;
  token: string;
  isInteractive: boolean;
  interactiveTimeoutMs: number;
  approvalDelayMs: number;
  keepAlive: boolean;
}

/** Value following `name` in argv, or `fallback` when the flag is absent. */
export function argumentReader(argv: readonly string[]) {
  return (name: string, fallback: string): string => {
    const index = argv.indexOf(name);
    return index < 0 ? fallback : argv[index + 1]!;
  };
}

/**
 * The real runner's supervisor settings: API port, bearer token, interactive approval and
 * keep-alive. `scenarios` is the parsed --scenarios list; `randomToken` supplies the token
 * for non-DEMO campaigns.
 */
export function parseSupervisorConfig(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  scenarios: readonly string[],
  randomToken: () => string,
): SupervisorConfig {
  const argument = argumentReader(argv);
  const isDemo = scenarios.includes("DEMO");
  const apiPort = Number(env.AGENTFLOW_API_PORT || argument("--api-port", isDemo ? "3000" : "0"));
  const token = env.AGENTFLOW_DEMO_TOKEN || argument("--token", "") || (isDemo ? DEMO_TOKEN : randomToken());
  return {
    isDemo,
    apiPort,
    token,
    isInteractive: isDemo && !argv.includes("--non-interactive"),
    interactiveTimeoutMs: Number(argument("--approval-timeout-ms", "120000")),
    approvalDelayMs: Number(argument("--approval-delay-ms", isDemo ? "6000" : "0")),
    keepAlive: isDemo
      ? !argv.includes("--no-keep-alive")
      : argv.includes("--keep-alive") || env.AGENTFLOW_KEEP_ALIVE === "true",
  };
}

/**
 * Runs `listen` until it binds, retrying only when the port is still held (EADDRINUSE), as it is
 * briefly after a killed API process. Other errors, and the last attempt's error, are thrown.
 */
export async function listenWithRetry<T>(
  listen: () => Promise<T>,
  options: { attempts: number; delayMs: number },
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await listen();
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code !== "EADDRINUSE" || attempt >= options.attempts) throw error;
      await delay(options.delayMs);
    }
  }
}
