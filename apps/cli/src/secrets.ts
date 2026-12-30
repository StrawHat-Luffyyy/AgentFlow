import type { Config, StoredAuth } from "./config-store.js";
import { CliError, ExitCode } from "./errors.js";

/** The operating system's credential store: Credential Manager, Keychain, or Secret Service. */
export interface SecretStore {
  /** Undefined if it holds nothing under this name. Every method throws if there is no store, or it is locked. */
  get(name: string): Promise<string | undefined>;
  set(name: string, secret: string): Promise<void>;
  delete(name: string): Promise<void>;
}

const SERVICE = "agentflow-cli";

/** Loaded on first use, so that a machine without a store can still use AGENTFLOW_TOKEN. */
export const systemSecrets: SecretStore = {
  async get(name) { return (await (await entry(name)).getPassword()) ?? undefined; },
  async set(name, secret) { await (await entry(name)).setPassword(secret); },
  async delete(name) { await (await entry(name)).deletePassword(); },
};

async function entry(name: string) {
  const { AsyncEntry } = await import("@napi-rs/keyring");
  return new AsyncEntry(SERVICE, name);
}

/** Names a profile's secret. Two config files may have a profile of the same name. */
export const secretName = (configPath: string, profile: string): string => `${profile} in ${configPath}`;

export const noStore = (cause: unknown): CliError => new CliError(
  `The operating system's credential store is not available: ${cause instanceof Error ? cause.message : String(cause)}\n` +
  "Set AGENTFLOW_TOKEN instead, or pass --insecure-storage to `agentflow login` to keep the credential in the config file, readable by whoever can read that file",
  ExitCode.ERROR,
  "NO_CREDENTIAL_STORE",
);

export const inlineSecret = (auth: StoredAuth): string | undefined => (auth.type === "token" ? auth.token : auth.sessionId);

export function withoutSecret(auth: StoredAuth): StoredAuth {
  const { insecure: _insecure, ...rest } = auth;
  if (rest.type === "token") return { type: "token" };
  const { sessionId: _sessionId, ...session } = rest;
  return session;
}

/** The secret of a profile, from wherever it is kept. */
export async function readSecret(secrets: SecretStore, name: string, auth: StoredAuth): Promise<string> {
  const secret = inlineSecret(auth) ?? await secrets.get(name).catch((error: unknown) => { throw noStore(error); });
  if (secret === undefined) {
    throw new CliError("The credential store no longer holds this login. Run `agentflow login`", ExitCode.AUTH, "UNAUTHENTICATED");
  }
  return secret;
}

/**
 * Moves credentials that earlier versions wrote to the config file into the credential store. Returns
 * the profiles it moved: the caller then saves the config. Leaves alone what cannot be moved.
 */
export async function moveSecrets(secrets: SecretStore, configPath: string, config: Config): Promise<string[]> {
  const moved: string[] = [];
  for (const [profile, stored] of Object.entries(config.profiles)) {
    const secret = stored.auth && !stored.auth.insecure ? inlineSecret(stored.auth) : undefined;
    if (!stored.auth || secret === undefined) continue;
    try {
      await secrets.set(secretName(configPath, profile), secret);
    } catch {
      break;
    }
    stored.auth = withoutSecret(stored.auth);
    moved.push(profile);
  }
  return moved;
}
