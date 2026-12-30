// A stand-in OpenID Connect provider for tests. It signs in whoever `next` names, without asking.
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface Person { sub: string; email?: string; email_verified?: boolean }

export async function startOidcProvider(port = 0) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test", alg: "RS256", use: "sig" };
  const codes = new Map<string, { person: Person; nonce: string; challenge: string; clientId: string }>();
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const provider = {
    issuer: "",
    next: { sub: "nobody" } as Person,
    /** Claims to put into the next tokens instead of the right ones. */
    forge: {} as Record<string, unknown>,
    stop: async () => { server.closeAllConnections(); server.close(); await once(server, "close"); },
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, provider.issuer);
    const json = (body: unknown, status = 200) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (url.pathname === "/.well-known/openid-configuration") {
      return json({
        issuer: provider.issuer, authorization_endpoint: `${provider.issuer}/authorize`, token_endpoint: `${provider.issuer}/token`,
        jwks_uri: `${provider.issuer}/jwks`, response_types_supported: ["code"], subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"], code_challenge_methods_supported: ["S256"],
      });
    }
    if (url.pathname === "/jwks") return json({ keys: [jwk] });
    if (url.pathname === "/authorize") {
      const code = randomUUID(), query = url.searchParams;
      codes.set(code, { person: provider.next, nonce: query.get("nonce")!, challenge: query.get("code_challenge")!, clientId: query.get("client_id")! });
      const back = new URL(query.get("redirect_uri")!);
      back.searchParams.set("code", code);
      back.searchParams.set("state", query.get("state")!);
      return response.writeHead(302, { location: back.href }).end();
    }
    if (url.pathname === "/token") {
      let text = "";
      for await (const chunk of request) text += chunk;
      const form = new URLSearchParams(text), grant = codes.get(form.get("code") ?? "");
      codes.delete(form.get("code") ?? "");
      const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
      if (!grant || grant.challenge !== challenge) return json({ error: "invalid_grant" }, 400);
      const now = Math.floor(Date.now() / 1000);
      const content = `${encode({ alg: "RS256", kid: "test" })}.${encode({
        iss: provider.issuer, aud: grant.clientId, iat: now, exp: now + 300, nonce: grant.nonce, ...grant.person, ...provider.forge,
      })}`;
      return json({ access_token: randomUUID(), token_type: "bearer", id_token: `${content}.${sign("sha256", Buffer.from(content), privateKey).toString("base64url")}` });
    }
    return json({ error: "not_found" }, 404);
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  provider.issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return provider;
}
