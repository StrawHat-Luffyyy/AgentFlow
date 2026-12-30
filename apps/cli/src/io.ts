import type { Readable, Writable } from "node:stream";
import type { SecretStore } from "./secrets.js";

/** Every process-level dependency the CLI touches, injectable for tests. */
export interface CliIO {
  stdout: Writable & { isTTY?: boolean; columns?: number };
  stderr: Writable & { isTTY?: boolean };
  stdin: Readable & { isTTY?: boolean; setRawMode?: (on: boolean) => unknown };
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  homedir: string;
  cwd: string;
  fetch: typeof fetch;
  secrets: SecretStore;
  /** The script that started this process, so that `dev` and `deploy` can start it again. */
  entry: string;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  now: () => number;
  /** Aborted on Ctrl-C, but only while a command has trapped interrupts. */
  signal: AbortSignal;
  /**
   * Opts the running command into graceful Ctrl-C handling (abort `signal` instead of
   * exiting 130 immediately). Returns a release function.
   */
  trapInterrupts: () => () => void;
}
