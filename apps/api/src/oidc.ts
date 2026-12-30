import type { ExternalIdentity } from "@agentflow/runtime";
import * as openid from "openid-client";

export interface OidcOptions { issuer: string; clientId: string; clientSecret?: string; redirectUrl: string }

const withoutSlash = (url: string) => url.replace(/\/+$/, "");

/** Sign-in through one OpenID Connect provider: authorization code flow with PKCE, state and nonce. */
export function createOidcClient(options: OidcOptions) {
  let discovered: Promise<openid.Configuration> | undefined;
  /** Asked once. A failure is not kept, so a provider that was down is tried again. */
  function configuration(): Promise<openid.Configuration> {
    if (!discovered) {
      const insecure = options.issuer.startsWith("http://"); // the configuration allows this only on this machine
      discovered = openid.discovery(
        new URL(options.issuer), options.clientId, options.clientSecret, undefined,
        { timeout: 10, execute: [openid.enableNonRepudiationChecks, ...(insecure ? [openid.allowInsecureRequests] : [])] });
      discovered.catch(() => { discovered = undefined; });
    }
    return discovered;
  }

  const issuer = withoutSlash(options.issuer);
  return {
    /** What identities are stored under. */
    issuer,
    /** Where to send the browser, and what `finish` needs to recognise its return. */
    async start(): Promise<{ url: string; detail: Record<string, string> }> {
      const detail = { state: openid.randomState(), nonce: openid.randomNonce(), verifier: openid.randomPKCECodeVerifier() };
      const url = openid.buildAuthorizationUrl(await configuration(), {
        redirect_uri: options.redirectUrl, scope: "openid email", state: detail.state, nonce: detail.nonce,
        code_challenge: await openid.calculatePKCECodeChallenge(detail.verifier), code_challenge_method: "S256",
      });
      return { url: url.href, detail };
    },
    /** `query` is the callback's query string. Throws unless the provider vouches for whoever came back. */
    async finish(query: string, detail: Record<string, string>): Promise<ExternalIdentity> {
      const returned = new URL(options.redirectUrl);
      returned.search = query;
      const tokens = await openid.authorizationCodeGrant(await configuration(), returned, {
        pkceCodeVerifier: detail.verifier!, expectedState: detail.state!, expectedNonce: detail.nonce!, idTokenExpected: true,
      });
      const claims = tokens.claims()!;
      // A provider that answers for many organisations could have the same subject in two of them.
      if (withoutSlash(claims.iss) !== issuer) throw new Error("The provider answered for another issuer than the configured one");
      const email = claims.email_verified === true && typeof claims.email === "string" ? claims.email.trim().toLowerCase() : null;
      return { issuer, subject: claims.sub, email: email && email.length <= 100 ? email : null };
    },
  };
}
export type OidcClient = ReturnType<typeof createOidcClient>;
