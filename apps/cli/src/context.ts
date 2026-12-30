import { ApiClient } from "./api-client.js";
import { ConfigStore, configPath, type Config, type StoredAuth } from "./config-store.js";
import type { CliIO } from "./io.js";
import { Output } from "./output/emit.js";
import { colorEnabled } from "./output/style.js";
import { inlineSecret, moveSecrets, readSecret, secretName } from "./secrets.js";

export const DEFAULT_URL = "http://localhost:3000";

export interface GlobalFlags {
  profile?: string;
  url?: string;
  json: boolean;
  color: boolean;
  quiet: boolean;
  verbose: boolean;
}

export interface Settings {
  profileName: string;
  baseUrl: string;
  auth?: StoredAuth;
  authSource: "env" | "profile" | "none";
}

export interface CliContext {
  io: CliIO;
  out: Output;
  flags: GlobalFlags;
  store: ConfigStore;
  config: Config;
  settings: Settings;
  client: ApiClient;
}

export type ContextFactory = () => Promise<CliContext>;

export function resolveSettings(config: Config, flags: GlobalFlags, env: CliIO["env"]): Settings {
  const profileName = flags.profile ?? env.AGENTFLOW_PROFILE ?? config.currentProfile ?? "default";
  const profile = config.profiles[profileName] ?? {};
  const baseUrl = (flags.url ?? env.AGENTFLOW_URL ?? profile.url ?? DEFAULT_URL).replace(/\/+$/, "");
  if (env.AGENTFLOW_TOKEN) {
    return { profileName, baseUrl, auth: { type: "token", token: env.AGENTFLOW_TOKEN }, authSource: "env" };
  }
  return profile.auth
    ? { profileName, baseUrl, auth: profile.auth, authSource: "profile" }
    : { profileName, baseUrl, authSource: "none" };
}

export async function createContext(io: CliIO, flags: GlobalFlags): Promise<CliContext> {
  const out = new Output(io, {
    json: flags.json,
    quiet: flags.quiet,
    verbose: flags.verbose,
    color: colorEnabled(io, flags.color),
  });
  const store = new ConfigStore(configPath(io));
  const config = await store.load();
  const moved = await moveSecrets(io.secrets, store.path, config);
  if (moved.length > 0) {
    await store.save(config);
    out.info(`Moved the stored credentials of ${moved.join(", ")} from ${store.path} to the operating system's credential store`);
  }
  if (Object.values(config.profiles).some(({ auth }) => auth && !auth.insecure && inlineSecret(auth))) {
    out.warn(`Warning: ${store.path} holds credentials in plain text, and there is no credential store to move them to. ` +
      "Run `agentflow login --insecure-storage` to keep it that way");
  }
  const settings = resolveSettings(config, flags, io.env);
  const { auth, profileName, baseUrl } = settings;
  const client = new ApiClient({
    baseUrl,
    io,
    out,
    // Read when a request needs it: some systems ask the user first.
    ...(auth ? { auth: { type: auth.type, secret: () => readSecret(io.secrets, secretName(store.path, profileName), auth) } } : {}),
  });
  return { io, out, flags, store, config, settings, client };
}
