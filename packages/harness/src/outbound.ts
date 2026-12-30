// The HTTP client given to tools and writes (THREAT_MODEL.md, section 6). A model may choose the
// arguments, so where a request can go is decided here and not by the caller.
import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import type { RequestOptions } from "node:https";
import type { ClientRequest, IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";

export interface OutboundRequest {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface OutboundResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export type OutboundFetch = (url: string, request?: OutboundRequest) => Promise<OutboundResponse>;

export class OutboundRequestError extends Error {
  constructor(
    message: string,
    readonly code: string,
    /** False only if no connection was made, so the receiver cannot have seen the request. */
    readonly sent: boolean,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "OutboundRequestError";
  }
}

const blockedV4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blockedV4.addSubnet(network, prefix, "ipv4");

// IPv6 the other way round: only global unicast, less the parts that stand for something else.
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const specialV6 = new BlockList();
for (const [network, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  specialV6.addSubnet(network, prefix, "ipv6");
}

/** Whether an address is on the public internet: not private, loopback, link-local, multicast or metadata. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blockedV4.check(address, "ipv4");
  return family === 6 && globalV6.check(address, "ipv6") && !specialV6.check(address, "ipv6");
}

const hostName = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/;

/** Whether a destination is an exact, lower-case host name: no address, port, path or wildcard. */
export const isDestination = (value: string): boolean => hostName.test(value);

interface Address { address: string; family: number }

export interface OutboundOptions {
  /** The host names requests may go to. None: every request is refused. */
  destinations: readonly string[];
  signal?: AbortSignal;
  connectTimeoutMs?: number;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

/** Replaced in tests only. */
export interface OutboundInternals {
  resolve?: (host: string) => Promise<Address[]>;
  allows?: (address: string) => boolean;
  request?: (options: RequestOptions, onResponse: (response: IncomingMessage) => void) => ClientRequest;
}

/**
 * HTTPS to the named hosts only, on port 443 or 8443. The name is resolved once and the connection goes
 * to the address that was checked. Redirects are returned, not followed.
 */
export function createOutboundFetch(options: OutboundOptions, internals: OutboundInternals = {}): OutboundFetch {
  const destinations = new Set(options.destinations);
  const resolve = internals.resolve ?? ((host: string) => lookup(host, { all: true }));
  const allows = internals.allows ?? isPublicAddress;
  const send = internals.request ?? httpsRequest;
  const maxResponseBytes = options.maxResponseBytes ?? 1_048_576;

  return async (rawUrl, init = {}) => {
    const refuse = (message: string, code = "DESTINATION_NOT_ALLOWED") => new OutboundRequestError(message, code, false);
    if (!URL.canParse(rawUrl)) throw refuse("The address is not a valid URL", "INVALID_DESTINATION");
    const url = new URL(rawUrl);
    if (url.protocol !== "https:") throw refuse("Requests must use https");
    if (url.username || url.password) throw refuse("The URL must not contain credentials");
    if (url.port !== "" && url.port !== "8443") throw refuse(`Port ${url.port} is not allowed`);
    if (!destinations.has(url.hostname)) throw refuse(`Host is not a declared destination: ${url.hostname}`);
    if (Object.keys(init.headers ?? {}).some((name) => name.toLowerCase() === "host")) throw refuse("The Host header cannot be set");

    const timeout = AbortSignal.timeout(options.timeoutMs ?? 30_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    let sent = false;
    const failed = (error: unknown) => {
      if (error instanceof OutboundRequestError) return error;
      return signal.aborted
        ? new OutboundRequestError(`Request to ${url.hostname} was stopped or took too long`, "OUTBOUND_TIMEOUT", sent, { cause: signal.reason })
        : new OutboundRequestError(`Request to ${url.hostname} failed`, "OUTBOUND_FAILED", sent, { cause: error });
    };

    return new Promise<OutboundResponse>((accept, reject) => {
      const stop = () => reject(failed(signal.reason));
      if (signal.aborted) return stop();
      // Name resolution cannot be cancelled, so the promise is settled without it.
      signal.addEventListener("abort", stop, { once: true });
      const settle = <T>(finish: (value: T) => void) => (value: T) => {
        signal.removeEventListener("abort", stop);
        finish(value);
      };
      const succeed = settle(accept);
      const fail = settle((error: unknown) => reject(failed(error)));

      resolve(url.hostname).then((addresses) => {
        if (signal.aborted) return;
        if (addresses.length === 0 || !addresses.every(({ address }) => allows(address))) {
          throw refuse(`Host does not resolve to a public address: ${url.hostname}`);
        }
        const request = send({
          protocol: "https:", hostname: url.hostname, port: url.port || 443, path: `${url.pathname}${url.search}`,
          method: init.method ?? "GET", headers: { "accept-encoding": "identity", ...init.headers }, signal,
          // A connection of its own: a pooled one was checked for another request.
          agent: false,
          lookup: (_host, how, done) => {
            if (how.all) done(null, addresses);
            else done(null, addresses[0]!.address, addresses[0]!.family);
          },
        }, (response) => {
          const chunks: Buffer[] = [];
          let size = 0;
          response.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size <= maxResponseBytes) chunks.push(chunk);
            else {
              // Settled first: the rest may already be here, and "end" would then count as success.
              fail(new OutboundRequestError(`Response from ${url.hostname} is larger than ${maxResponseBytes} bytes`, "RESPONSE_TOO_LARGE", true));
              request.destroy();
            }
          });
          response.on("error", fail);
          response.on("end", () => succeed({
            status: response.statusCode ?? 0,
            headers: Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name, Array.isArray(value) ? value.join(", ") : value ?? ""])),
            body: Buffer.concat(chunks).toString("utf8"),
          }));
        });
        request.on("error", fail);
        request.on("socket", (socket) => {
          const connecting = setTimeout(() => request.destroy(new OutboundRequestError(
            `Could not connect to ${url.hostname} in time`, "OUTBOUND_TIMEOUT", false)), options.connectTimeoutMs ?? 10_000);
          socket.once("connect", () => { sent = true; clearTimeout(connecting); });
          socket.once("close", () => clearTimeout(connecting));
        });
        request.end(init.body);
      }).catch(fail);
    });
  };
}
