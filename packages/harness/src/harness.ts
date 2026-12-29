import { HarnessValidationError, TurnLimitError, UnusableResponseError } from "./errors.js";
import { ProviderRegistry, ToolRegistry } from "./registry.js";
import type {
  JsonObject,
  LLMRequest,
  LLMResponse,
  NormalizedToolCall,
  ProviderExecutionContext,
  ToolExecutionResult,
} from "./types.js";

export interface ModelOperationInput {
  provider: string;
  request: Omit<LLMRequest, "tools">;
  allowedTools: readonly string[];
  turn: number;
  maxTurns: number;
  context: ProviderExecutionContext;
}

export interface ToolOperationInput {
  call: NormalizedToolCall;
  allowedTools: readonly string[];
  context: ProviderExecutionContext;
}

export interface LLMJournalKeyInput {
  provider: string;
  request: Omit<LLMRequest, "tools">;
  allowedTools: readonly string[];
}

/** Version tag embedded in every journal key; bump when the key's shape changes. */
export const llmJournalKeyVersion = 2;

export class AgentHarness {
  constructor(
    readonly providers: ProviderRegistry,
    readonly tools: ToolRegistry,
  ) {}

  /**
   * Everything that determines a provider response, as plain JSON. The runtime
   * hashes its canonical form to bind a journalled response to its exact request:
   * a different provider, adapter, model, prompt, tool set (including tool
   * versions and schemas) or sampling parameter yields a different key.
   */
  journalKey(input: LLMJournalKeyInput): JsonObject {
    const provider = this.providers.get(input.provider);
    const tools = this.tools.providerTools(input.allowedTools).map((tool) => ({
      name: tool.name,
      version: this.tools.get(tool.name).version,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }));
    const { model, messages, instructions, maxOutputTokens, temperature, seed, opaqueState } = input.request;
    return JSON.parse(JSON.stringify({
      hashVersion: llmJournalKeyVersion,
      provider: provider.name,
      adapterVersion: provider.adapterVersion,
      model,
      instructions: instructions ?? null,
      messages,
      tools,
      // seed is included only when set, so keys (and journal hashes) of unseeded requests are unchanged.
      params: { maxOutputTokens: maxOutputTokens ?? null, temperature: temperature ?? null, ...(seed === undefined ? {} : { seed }) },
      opaqueState: opaqueState ?? null,
    })) as JsonObject;
  }

  async executeModelOperation(input: ModelOperationInput): Promise<LLMResponse> {
    if (!Number.isInteger(input.turn) || input.turn < 1) {
      throw new HarnessValidationError("Agent turn must be a positive integer", "INVALID_AGENT_TURN");
    }
    if (!Number.isInteger(input.maxTurns) || input.maxTurns < 1) {
      throw new HarnessValidationError("maxTurns must be a positive integer", "INVALID_MAX_TURNS");
    }
    if (input.turn > input.maxTurns) throw new TurnLimitError(input.turn, input.maxTurns);
    if (input.context.deadlineAt.getTime() <= Date.now()) {
      throw new HarnessValidationError("Logical operation deadline has expired", "OPERATION_DEADLINE_EXPIRED");
    }

    const provider = this.providers.get(input.provider);
    if (input.allowedTools.length > 0 && !provider.capabilities.toolCalls) {
      throw new HarnessValidationError(
        `Provider ${provider.name} does not support tool calls`,
        "PROVIDER_CAPABILITY_MISMATCH",
      );
    }
    const response = await provider.execute(
      { ...input.request, tools: this.tools.providerTools(input.allowedTools) },
      input.context,
    );
    try {
      return this.validateResponse(response, input.allowedTools);
    } catch (error) {
      if (!(error instanceof HarnessValidationError)) throw error;
      throw new UnusableResponseError(error.message, error.code, response, { cause: error });
    }
  }

  private validateResponse(response: LLMResponse, allowedTools: readonly string[]): LLMResponse {
    // An incomplete answer is not a result: later steps would build on text the model never finished.
    if (response.finishReason === "length") {
      throw new HarnessValidationError("Model output stopped at the token limit", "MODEL_OUTPUT_TRUNCATED");
    }
    if (response.finishReason === "content_filter") {
      throw new HarnessValidationError("Model output was withheld by the provider's content filter", "MODEL_OUTPUT_FILTERED");
    }
    if (response.toolCalls.length > 1) {
      throw new HarnessValidationError(
        "Bounded agent turns support at most one tool call",
        "MULTIPLE_TOOL_CALLS_UNSUPPORTED",
      );
    }
    const seenCallIds = new Set<string>();
    const toolCalls = response.toolCalls.map((call) => {
      if (seenCallIds.has(call.id)) {
        throw new HarnessValidationError(`Duplicate provider tool-call id: ${call.id}`, "DUPLICATE_TOOL_CALL_ID");
      }
      seenCallIds.add(call.id);
      return this.tools.validateCall(call, allowedTools);
    });
    if (toolCalls.length > 0 && response.finishReason !== "tool_calls") {
      throw new HarnessValidationError(
        "Provider returned tool calls without a tool-call finish reason",
        "INVALID_PROVIDER_RESPONSE",
      );
    }
    return { ...response, toolCalls };
  }

  executeToolOperation(input: ToolOperationInput): Promise<ToolExecutionResult> {
    return this.tools.execute(input.call, input.allowedTools, {
      ...input.context,
      toolCallId: input.call.id,
    });
  }
}
