import { Operations, type ApiFailure } from "./generated.js";

export interface ClientOptions {
  /** Where the API is, without `/v1`: https://agentflow.example.com */
  baseUrl: string;
  /** An API key (`af_...`). A browser session needs `credentials` instead. */
  token?: string | undefined;
  /** The environment to act in, for a person who belongs to several. An API key always acts in its own. */
  environmentId?: string | undefined;
  /** Whether a browser sends cookies with a request. */
  credentials?: "include" | "omit" | "same-origin" | undefined;
  /** How long a request may take. 30 seconds unless given. */
  timeoutMs?: number | undefined;
  /** Used instead of the global `fetch`. */
  fetch?: typeof fetch | undefined;
}

export interface RequestOptions {
  /** Gives up on the request. It may have taken effect all the same. */
  signal?: AbortSignal | undefined;
  /** How long this request may take, instead of the client's `timeoutMs`. */
  timeoutMs?: number | undefined;
}

/** A request that AgentFlow refused, or that got no answer. */
export class AgentFlowError extends Error {
  override readonly name = "AgentFlowError";
  /** A stable code, such as `NOT_FOUND`. `UNREACHABLE` if there was no answer. */
  readonly code: string;
  /** For `VALIDATION_ERROR`: what is wrong, and where. */
  readonly details: NonNullable<ApiFailure["details"]>;
  /** Helps the operator find the request in the logs. */
  readonly requestId: string | undefined;
  /** How long AgentFlow asks to wait before another request. */
  readonly retryAfterMs: number | undefined;

  constructor(
    /** The HTTP status. 0 if there was no answer: the request may have taken effect or not. */
    readonly status: number,
    failure: Partial<ApiFailure>,
    more: { retryAfterMs?: number | undefined; cause?: unknown } = {},
  ) {
    const details = Array.isArray(failure.details) ? failure.details : [];
    const issues = details.map(({ path, message }) => `${path?.length ? path.join(".") : "input"}: ${message ?? "invalid"}`).join("; ");
    const reason = issues || failure.message || failure.error || "Request failed";
    super(status === 0 ? reason : `${reason} (${status})`, { cause: more.cause });
    this.code = failure.error ?? `HTTP_${status}`;
    this.details = details;
    this.requestId = failure.requestId;
    this.retryAfterMs = more.retryAfterMs;
  }
}

/**
 * The `/v1` API, one method per operation. A request that fails throws an AgentFlowError and is not
 * repeated: give `createRun` a `creationKey` to be able to send it again safely.
 */
export class AgentFlowClient extends Operations {
  readonly #options: ClientOptions;

  constructor(options: ClientOptions) {
    super();
    this.#options = { ...options, baseUrl: options.baseUrl.replace(/\/+$/, "") };
  }

  protected async send<Answer>(
    method: string, path: string, given: { id?: string; query?: object | undefined; body?: object | undefined }, options: RequestOptions = {},
  ): Promise<Answer> {
    const { baseUrl, token, environmentId, credentials, fetch: send = fetch } = this.#options;
    // An empty id or ".." would make it the path of another operation.
    if (given.id !== undefined && !/^[\w-]+$/.test(given.id)) throw new TypeError(`Not an id: ${JSON.stringify(given.id)}`);
    const query = new URLSearchParams(
      Object.entries(given.query ?? {}).filter(([, value]) => value !== undefined).map(([name, value]): [string, string] => [name, String(value)]),
    ).toString();
    // Before the request, so that a value JSON cannot hold is not taken for a failed connection.
    const body = given.body === undefined ? undefined : JSON.stringify(given.body);
    const timeout = AbortSignal.timeout(options.timeoutMs ?? this.#options.timeoutMs ?? 30_000);
    let response: Response;
    let text: string;
    try {
      response = await send(`${baseUrl}/v1${path.replace("{id}", given.id ?? "")}${query && `?${query}`}`, {
        method,
        headers: {
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(environmentId ? { "x-agentflow-environment": environmentId } : {}),
        },
        ...(body === undefined ? {} : { body }),
        ...(credentials ? { credentials } : {}),
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      });
      text = await response.text();
    } catch (cause) {
      options.signal?.throwIfAborted();
      const reason = timeout.aborted ? "did not answer in time" : "is unreachable";
      throw new AgentFlowError(0, { error: "UNREACHABLE", message: `AgentFlow API ${reason}` }, { cause });
    }
    const answer = parse(text);
    if (response.ok && answer) return answer as Answer;
    const seconds = Number(response.headers.get("retry-after") ?? NaN);
    throw new AgentFlowError(response.status, response.ok ? { error: "INVALID_ANSWER", message: "The answer is not JSON. Is baseUrl right?" } : answer ?? {}, {
      retryAfterMs: Number.isFinite(seconds) ? seconds * 1_000 : undefined,
    });
  }
}

function parse(text: string): object | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
}
