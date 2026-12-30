// The rules for requests to other systems (THREAT_MODEL.md, section 6).
import { createServer, request as httpRequest, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createOutboundFetch, isDestination, isPublicAddress, type OutboundOptions } from "@agentflow/harness";
import { afterEach, describe, expect, it } from "vitest";

const host = "api.example.com";
let server: Server | undefined;
afterEach(() => { server?.closeAllConnections(); server?.close(); server = undefined; });

/** A plain HTTP server that stands in for the receiver: only the address check and the encryption are replaced. */
async function receiver(answer: RequestListener, options: Partial<OutboundOptions> = {}) {
  server = createServer(answer);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return createOutboundFetch({ destinations: [host], ...options }, {
    resolve: async () => [{ address: "127.0.0.1", family: 4 }],
    allows: () => true,
    request: (sent, onResponse) => httpRequest({ ...sent, protocol: "http:", port }, onResponse),
  });
}

describe("where a request may go", () => {
  it.each([
    "10.1.2.3", "127.0.0.1", "169.254.169.254", "172.31.0.1", "192.168.1.1", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255",
    "::1", "::", "fe80::1", "fc00::1", "fd00:ec2::254", "ff02::1", "::ffff:10.0.0.1", "::ffff:127.0.0.1", "64:ff9b::a00:1", "2002:a00:1::", "2001:db8::1", "x",
  ])("refuses the address %s", (address) => expect(isPublicAddress(address)).toBe(false));
  it.each(["8.8.8.8", "172.32.0.1", "2606:4700:4700::1111"])("allows the address %s", (address) => expect(isPublicAddress(address)).toBe(true));

  it.each(["127.0.0.1", "[::1]", "localhost", "*.example.com", "example.com:443", "https://example.com", "Example.com", "2130706433", ""])(
    "does not take %j for a destination", (value) => expect(isDestination(value)).toBe(false));

  it.each([
    ["http://api.example.com/", "https"], ["https://user:pw@api.example.com/", "credentials"], ["https://api.example.com:5432/", "Port 5432"],
    ["https://evil.example.com/", "not a declared destination"], ["https://api.example.com.evil.com/", "not a declared destination"],
    ["https://127.0.0.1/", "not a declared destination"], ["nonsense", "not a valid URL"],
  ])("refuses %s before looking it up", async (url, message) => {
    const fetch = createOutboundFetch({ destinations: [host] }, { resolve: () => { throw new Error("looked up"); } });
    await expect(fetch(url)).rejects.toMatchObject({ message: expect.stringContaining(message), sent: false });
  });

  it("refuses every request without destinations, and one of several addresses being private", async () => {
    await expect(createOutboundFetch({ destinations: [] })(`https://${host}/`)).rejects.toMatchObject({ code: "DESTINATION_NOT_ALLOWED" });
    const rebound = createOutboundFetch({ destinations: [host] }, {
      resolve: async () => [{ address: "8.8.8.8", family: 4 }, { address: "169.254.169.254", family: 4 }],
      request: () => { throw new Error("connected"); },
    });
    await expect(rebound(`https://${host}/`)).rejects.toMatchObject({ message: expect.stringContaining("public address"), sent: false });
  });
});

describe("a request", () => {
  it("sends the method, headers and body, and returns a redirect without following it", async () => {
    const seen: unknown[] = [];
    const fetch = await receiver((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; }).on("end", () => {
        seen.push([request.method, request.url, request.headers.host, request.headers["x-key"], body]);
        response.writeHead(302, { location: "http://169.254.169.254/" }).end("moved");
      });
    });
    expect(await fetch(`https://${host}/a?b=c`, { method: "POST", headers: { "x-key": "1" }, body: "hello" }))
      .toMatchObject({ status: 302, body: "moved", headers: { location: "http://169.254.169.254/" } });
    expect(seen).toEqual([["POST", "/a?b=c", expect.stringContaining(host), "1", "hello"]]);
    await expect(fetch(`https://${host}/`, { headers: { Host: "internal" } })).rejects.toMatchObject({ sent: false });
  });

  it("stops at the size limit, the time limit and the caller's signal, and says that it was sent", async () => {
    const large = await receiver((_request, response) => response.end("x".repeat(2_000)), { maxResponseBytes: 1_000 });
    await expect(large(`https://${host}/`)).rejects.toMatchObject({ code: "RESPONSE_TOO_LARGE", sent: true });
    server!.closeAllConnections(); server!.close();
    const silent = await receiver(() => undefined, { timeoutMs: 100 });
    await expect(silent(`https://${host}/`)).rejects.toMatchObject({ code: "OUTBOUND_TIMEOUT", sent: true });
    const stopped = createOutboundFetch({ destinations: [host], signal: AbortSignal.abort() }, { resolve: async () => [] });
    await expect(stopped(`https://${host}/`)).rejects.toMatchObject({ sent: false });
  });

  it("says that nothing was sent when no connection was made", async () => {
    const fetch = createOutboundFetch({ destinations: [host] }, {
      resolve: async () => [{ address: "127.0.0.1", family: 4 }], allows: () => true,
      request: (sent, onResponse) => httpRequest({ ...sent, protocol: "http:", port: 1 }, onResponse),
    });
    await expect(fetch(`https://${host}/`)).rejects.toMatchObject({ code: "OUTBOUND_FAILED", sent: false });
  });
});
