import crypto from "node:crypto";
import { toolArgumentSuffix } from "./tool-arguments.js";
import type {
  AnthropicRequest,
  AnthropicEffort,
  AnthropicContentBlock,
  ImageBlockParam,
  ToolResultBlockParam,
  OutputContentBlock,
  OutputToolUseBlock,
  AnthropicSSERecord,
  AnthropicStopReason,
  AnthropicResponse,
  ContentBlockStartShape,
  DeltaShape,
} from "@/translate/anthropic-types.js";
import type {
  CCMessage,
  CCContentPart,
  CCRequestBody,
  CCToolChoice,
  CCEvent,
} from "@/translate/types.js";
import { resolveAnthropicModel } from "@/translate/anthropic-models.js";
import { resolveEffortForModel } from "@/translate/models.js";
import { extractUsage, pruneDanglingTools, buildCCConfig } from "@/translate/util.js";
import { logger } from "@/logger.js";

// ── Constants ──

const REASONING_THRESHOLDS = { LOW: 2000, MEDIUM: 8000, HIGH: 16000, XHIGH: 32000 } as const;
const ANTHROPIC_STOP_REASON_MAP: Record<string, AnthropicStopReason> = {
  stop: "end_turn",
  length: "max_tokens",
  "tool-call": "tool_use",
  "tool-calls": "tool_use",
  tool_call: "tool_use",
  content_filtered: "stop_sequence",
  pause_turn: "pause_turn",
  refusal: "refusal",
  model_context_window_exceeded: "model_context_window_exceeded",
};
const INITIAL_OUTPUT_TOKENS = 1;

// ── Request translator ──

function toCCMessages(messages: AnthropicRequest["messages"]): {
  ccMessages: CCMessage[];
  systemPrompt: string | undefined;
} {
  const toolUseIdToName = new Map<string, string>();

  for (const msg of messages) {
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const block of msg.content as AnthropicContentBlock[]) {
      if (block.type === "tool_use") {
        toolUseIdToName.set(block.id, block.name);
      }
    }
  }

  const ccMessages: CCMessage[] = [];
  const systemParts: string[] = [];

  for (const msg of messages) {
    const content = msg.content;

    if (msg.role === "system") {
      if (typeof content === "string") {
        systemParts.push(content);
      }
      continue;
    }

    if (msg.role === "user") {
      if (typeof content === "string") {
        ccMessages.push({ role: "user", content });
      } else {
        const blocks = content as AnthropicContentBlock[];
        const hasToolResult = blocks.some((b) => b.type === "tool_result");
        if (hasToolResult) {
          const textParts: CCContentPart[] = [];
          for (const block of blocks) {
            if (block.type === "tool_result") {
              const trb = block as ToolResultBlockParam;
              const name = toolUseIdToName.get(trb.tool_use_id) ?? "";
              const resultText =
                typeof trb.content === "string"
                  ? trb.content
                  : (trb.content as Array<{ type: string; text?: string }>)
                      .map((p) => p.text ?? "")
                      .join("");
              ccMessages.push({
                role: "tool",
                content: [
                  {
                    type: "tool-result",
                    toolCallId: trb.tool_use_id,
                    toolName: name,
                    output: { type: "text", value: resultText },
                    isError: trb.is_error,
                  },
                ],
              });
            } else {
              const part = toCCPartByBlock(block);
              if (part) textParts.push(part);
            }
          }
          if (textParts.length > 0) {
            ccMessages.push({ role: "user", content: textParts });
          }
        } else {
          const parts = blocks.map((b) => toCCPartByBlock(b)).filter(Boolean) as CCContentPart[];
          ccMessages.push({ role: "user", content: parts });
        }
      }
      continue;
    }

    // assistant
    if (typeof content === "string") {
      ccMessages.push({ role: "assistant", content });
    } else if (Array.isArray(content)) {
      const parts: CCContentPart[] = [];
      for (const block of content as AnthropicContentBlock[]) {
        if (block.type === "text") {
          parts.push({ type: "text", text: block.text });
        } else if (block.type === "tool_use") {
          parts.push({
            type: "tool-call",
            toolCallId: block.id,
            toolName: block.name,
            input: block.input,
          });
        }
      }
      if (parts.length > 0) {
        ccMessages.push({ role: "assistant", content: parts });
      }
    }
  }

  return {
    ccMessages: pruneDanglingTools(ccMessages),
    systemPrompt: systemParts.length > 0 ? systemParts.join("\n\n") : undefined,
  };
}

function toCCPartByBlock(block: AnthropicContentBlock): CCContentPart | null {
  if (block.type === "text") return { type: "text", text: block.text };
  if (block.type === "image") {
    const src = (block as ImageBlockParam).source;
    if (src.type === "base64") {
      return { type: "image", image: `data:${src.media_type};base64,${src.data}` };
    }
    return { type: "image", image: src.url };
  }
  return null;
}

const ANTHROPIC_EFFORTS: readonly AnthropicEffort[] = ["low", "medium", "high", "xhigh", "max"];

function isAnthropicEffort(value: unknown): value is AnthropicEffort {
  return typeof value === "string" && (ANTHROPIC_EFFORTS as readonly string[]).includes(value);
}

/**
 * Resolve the requested effort level for an Anthropic request.
 *
 * `output_config.effort` (sent by Claude Code's `/effort`) is authoritative
 * when present. Otherwise a non-adaptive `thinking` budget maps to an effort
 * bucket. Adaptive thinking (`{type: "adaptive"}`) carries no budget and must
 * not fall through to maximum effort.
 */
function resolveReasoningEffort(req: AnthropicRequest): AnthropicEffort | undefined {
  const effort = req.output_config?.effort;
  if (isAnthropicEffort(effort)) return effort;

  const thinking = req.thinking;
  if (!thinking || thinking.type !== "enabled") return undefined;
  const b = thinking.budget_tokens;
  if (b <= REASONING_THRESHOLDS.LOW) return "low";
  if (b <= REASONING_THRESHOLDS.MEDIUM) return "medium";
  if (b <= REASONING_THRESHOLDS.HIGH) return "high";
  if (b <= REASONING_THRESHOLDS.XHIGH) return "xhigh";
  return "max";
}

/**
 * Map an Anthropic `tool_choice` to the object form CC's bridge requires.
 * CC accepts `{type:"auto"|"any"|"tool", name?}` only. Anthropic "any" → "any";
 * Anthropic "none" has no CC equivalent, so we omit it (default auto).
 */
function resolveToolChoice(anthropic: AnthropicRequest): CCToolChoice | undefined {
  const tc = anthropic.tool_choice;
  if (!tc || tc.type === "auto" || tc.type === "none") return undefined;
  if (tc.type === "any") return { type: "any" };
  if (tc.type === "tool") return { type: "tool", name: tc.name };
  return undefined;
}

export function toCCRequest(
  req: AnthropicRequest,
  configOverrides?: Partial<CCRequestBody["config"]>,
): CCRequestBody {
  const { ccMessages, systemPrompt } = toCCMessages(req.messages);

  let systemText: string | undefined;
  if (typeof req.system === "string") {
    systemText = req.system;
  } else if (Array.isArray(req.system)) {
    systemText = req.system
      .filter((b) => b.type === "text")
      .map((b) => (b.type === "text" ? b.text : ""))
      .filter(Boolean)
      .join("\n\n");
  }

  const resolvedModel = resolveAnthropicModel(req.model);

  const ccTools = req.tools?.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.input_schema,
  }));

  const finalSystem = systemText
    ? systemPrompt != null
      ? `${systemPrompt}\n\n${systemText}`
      : systemText
    : systemPrompt;

  const body: CCRequestBody = {
    config: buildCCConfig(configOverrides),
    memory: "",
    taste: "",
    skills: "",
    permissionMode: "standard",
    params: {
      model: resolvedModel,
      messages: ccMessages,
      stream: req.stream ?? false,
      max_tokens: req.max_tokens,
      temperature: req.temperature,
      top_p: req.top_p,
      stop: req.stop_sequences,
      tools: ccTools,
      tool_choice: resolveToolChoice(req),
      reasoning_effort: resolveEffortForModel(resolvedModel, resolveReasoningEffort(req)),
    },
    threadId: crypto.randomUUID(),
  };

  // Add system prompt from top-level field
  if (finalSystem) {
    body.params.system = finalSystem;
  }

  return body;
}

// ── Streaming encoder ──

export class AnthropicStreamEncoder {
  readonly messageId: string;
  private blockIndex = 0;
  private currentBlockIndex = 0;
  private currentBlockType: "text" | "thinking" | "tool_use" | null = null;
  private readonly toolBlocks = new Map<
    string,
    { index: number; arguments: string; closed: boolean }
  >();
  private pendingStart: CCEvent | null = null;
  private started = false;
  private pinged = false;
  private sawFinish = false;

  constructor(private readonly model: string) {
    this.messageId = `msg_${crypto.randomUUID()}`;
  }

  get finished(): boolean {
    return this.sawFinish;
  }

  emit(event: CCEvent): AnthropicSSERecord[] {
    if (event.type === "start") {
      this.blockIndex = 0;
      this.currentBlockType = null;
      this.pendingStart = event;
      return [];
    }

    if (event.type === "error") {
      this.sawFinish = true;
      const msg =
        (event.data.message as string) ??
        (event.data.error as { message?: string } | undefined)?.message ??
        JSON.stringify(event.data);
      logger.error(`[CC upstream error] ${msg}`);

      const records: AnthropicSSERecord[] = [];
      if (!this.started) {
        records.push(this.makeMessageStart(0));
      }
      this.closeCurrentBlock(records);
      this.closeToolBlocks(records);
      records.push({
        event: "error",
        data: { type: "error", error: { type: "api_error", message: msg } },
      });
      records.push({ event: "message_stop", data: {} });
      return records;
    }

    if (event.type === "finish") {
      return this.handleFinish(event);
    }

    // Content event
    if (!this.started) {
      const records: AnthropicSSERecord[] = [];
      const startInputTokens = this.pendingStart
        ? (
            this.pendingStart.data.totalUsage as Record<string, unknown> as
              | {
                  inputTokens?: number;
                }
              | undefined
          )?.inputTokens
        : undefined;

      records.push(this.makeMessageStart(startInputTokens ?? 0));
      this.started = true;
      return [...records, ...this.handleContent(event)];
    }

    return this.handleContent(event);
  }

  private handleFinish(event: CCEvent): AnthropicSSERecord[] {
    this.sawFinish = true;
    const records: AnthropicSSERecord[] = [];

    // If we never emitted a content event, `started` is still false and no
    // message_start was sent. The Anthropic SDK requires message_start as
    // the first event — synthesize one before the closing records so we
    // don't deliver a stream that starts with message_delta.
    if (!this.started) {
      records.push(this.makeMessageStart(0));
      this.started = true;
    }

    this.closeCurrentBlock(records);
    this.closeToolBlocks(records);

    const finishReason = (event.data.finishReason as string) ?? "stop";
    const usage = extractUsage(event.data as Record<string, unknown>);

    // CC's `start` event carries no usage — input/output token counts are only
    // known at `finish`. Anthropic's SDK merges `message_delta.usage` over the
    // `message_start.usage`, so emitting them here corrects the final values
    // (message_start reported input_tokens as 0 because start was empty).
    const cachedTokens = usage?.promptTokensDetails?.cachedTokens;
    records.push({
      event: "message_delta",
      data: {
        type: "message_delta",
        delta: {
          stop_reason: ANTHROPIC_STOP_REASON_MAP[finishReason] ?? "end_turn",
          stop_sequence: null,
        },
        usage: {
          input_tokens: usage?.promptTokens ?? 0,
          output_tokens: usage?.completionTokens ?? 0,
          ...(cachedTokens != null ? { cache_read_input_tokens: cachedTokens } : {}),
        },
      },
    });

    records.push({ event: "message_stop", data: {} });
    return records;
  }

  private handleContent(event: CCEvent): AnthropicSSERecord[] {
    const records: AnthropicSSERecord[] = [];

    switch (event.type) {
      case "text-delta":
        this.ensureBlockOpen(records, "text", () => ({ type: "text", text: "" }));
        records.push(
          this.makeDelta({ type: "text_delta", text: (event.data.text as string) ?? "" }),
        );
        break;

      case "reasoning-delta":
        this.ensureBlockOpen(records, "thinking", () => ({
          type: "thinking",
          thinking: "",
        }));
        records.push(
          this.makeDelta({ type: "thinking_delta", thinking: (event.data.text as string) ?? "" }),
        );
        break;

      case "tool-call-delta": {
        const tcId = (event.data.toolCallId as string) ?? "";
        const tcName = (event.data.name as string) ?? "";
        const block = this.ensureToolBlock(records, tcId, tcName);
        if (block.closed) throw new Error("Inconsistent upstream tool arguments");
        const args = (event.data.arguments as string) ?? "";
        block.arguments += args;
        records.push(
          this.makeDelta(
            {
              type: "input_json_delta",
              partial_json: args,
            },
            block.index,
          ),
        );
        break;
      }

      case "tool-call": {
        const tcId = (event.data.toolCallId as string) ?? "";
        const tcName = (event.data.toolName as string) ?? (event.data.name as string) ?? "";
        const input = event.data.input ?? event.data.arguments;
        const argsStr =
          typeof input === "string" ? input : input != null ? JSON.stringify(input) : "";
        const block = this.ensureToolBlock(records, tcId, tcName);
        const suffix = toolArgumentSuffix(block.arguments, argsStr);
        if (suffix) {
          if (block.closed) throw new Error("Inconsistent upstream tool arguments");
          records.push(
            this.makeDelta({ type: "input_json_delta", partial_json: suffix }, block.index),
          );
          block.arguments += suffix;
        }
        this.closeToolBlock(records, block);
        break;
      }
    }

    return records;
  }

  private ensureToolBlock(records: AnthropicSSERecord[], id: string, name: string) {
    const existing = this.toolBlocks.get(id);
    if (existing) return existing;
    this.closeCurrentBlock(records);
    this.ensureBlockOpenWith(records, "tool_use", { type: "tool_use", id, name, input: {} });
    const block = { index: this.currentBlockIndex, arguments: "", closed: false };
    this.toolBlocks.set(id, block);
    // Tool blocks have independent lifetimes: interleaved deltas retain indices.
    this.currentBlockType = null;
    return block;
  }

  private closeToolBlock(
    records: AnthropicSSERecord[],
    block: { index: number; closed: boolean },
  ): void {
    if (block.closed) return;
    records.push({
      event: "content_block_stop",
      data: { type: "content_block_stop", index: block.index },
    });
    block.closed = true;
  }

  private closeToolBlocks(records: AnthropicSSERecord[]): void {
    for (const block of this.toolBlocks.values()) this.closeToolBlock(records, block);
  }

  private ensureBlockOpen(
    records: AnthropicSSERecord[],
    type: "text" | "thinking" | "tool_use",
    blockFactory: () => ContentBlockStartShape,
  ): void {
    if (this.currentBlockType === type) return;
    this.closeCurrentBlock(records);

    this.ensureBlockOpenWith(records, type, blockFactory());
  }

  private ensureBlockOpenWith(
    records: AnthropicSSERecord[],
    type: "text" | "thinking" | "tool_use",
    block: ContentBlockStartShape,
  ): void {
    this.currentBlockType = type;
    this.currentBlockIndex = this.blockIndex++;
    records.push({
      event: "content_block_start",
      data: {
        type: "content_block_start",
        index: this.currentBlockIndex,
        content_block: block,
      },
    });

    if (!this.pinged) {
      this.pinged = true;
      records.push({ event: "ping", data: { type: "ping" } });
    }
  }

  private closeCurrentBlock(records: AnthropicSSERecord[]): void {
    if (this.currentBlockType === null) return;

    if (this.currentBlockType === "thinking") {
      records.push({
        event: "signature_delta",
        data: { type: "signature_delta", signature: "_cc_proxy_placeholder" },
      } as AnthropicSSERecord);
    }

    records.push({
      event: "content_block_stop",
      data: { type: "content_block_stop", index: this.currentBlockIndex },
    });

    this.currentBlockType = null;
  }

  private makeDelta(delta: DeltaShape, index = this.currentBlockIndex): AnthropicSSERecord {
    return {
      event: "content_block_delta",
      data: { type: "content_block_delta", index, delta },
    };
  }

  private makeMessageStart(inputTokens: number): AnthropicSSERecord {
    return {
      event: "message_start",
      data: {
        type: "message_start",
        message: {
          id: this.messageId,
          type: "message",
          role: "assistant",
          model: this.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: inputTokens,
            output_tokens: INITIAL_OUTPUT_TOKENS,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            service_tier: "standard",
          },
        },
      },
    };
  }

  /**
   * Build the closing records for a stream that ended without a `finish`
   * event from the upstream (e.g. upstream connection dropped mid-response).
   * Emits synthetic message_delta + message_stop so the Anthropic SDK sees
   * a well-formed end-of-stream instead of a truncated response.
   */
  finishRecords(stopReason: AnthropicStopReason = "end_turn"): AnthropicSSERecord[] {
    const records: AnthropicSSERecord[] = [];
    if (!this.started) {
      records.push(this.makeMessageStart(0));
      this.started = true;
    }
    this.closeCurrentBlock(records);
    this.closeToolBlocks(records);
    records.push({
      event: "message_delta",
      data: {
        type: "message_delta",
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
    records.push({ event: "message_stop", data: {} });
    return records;
  }
}

// ── Non-streaming response builder ──

export function buildAnthropicResponse(
  events: CCEvent[],
  model: string,
  messageId: string,
): AnthropicResponse {
  let textContent = "";
  let thinkingContent = "";
  const toolUseBlocks: OutputToolUseBlock[] = [];

  for (const event of events) {
    switch (event.type) {
      case "error":
        // Do not turn failed generations (or private diagnostics) into content.
        throw new Error("CC upstream generation failed");
      case "text-delta":
        textContent += (event.data.text as string) ?? "";
        break;
      case "reasoning-delta":
        thinkingContent += (event.data.text as string) ?? "";
        break;
      case "tool-call": {
        const input = event.data.input ?? event.data.arguments;
        toolUseBlocks.push({
          type: "tool_use",
          id: (event.data.toolCallId as string) ?? "",
          name: (event.data.toolName as string) ?? (event.data.name as string) ?? "",
          input:
            typeof input === "object" && input != null ? (input as Record<string, unknown>) : {},
        });
        break;
      }
      case "finish":
        break;
    }
  }

  // Block ordering follows Anthropic's extended-thinking contract:
  // thinking blocks must precede the text they reason about, and tool_use
  // blocks come last. Mixing this up confuses strict clients (Claude Code
  // uses thinking-block position to continue reasoning across turns).
  const content: OutputContentBlock[] = [];
  if (thinkingContent) {
    content.push({
      type: "thinking",
      thinking: thinkingContent,
      signature: "_cc_proxy_placeholder",
    });
  }
  if (textContent) content.push({ type: "text", text: textContent });
  content.push(...toolUseBlocks);
  // Anthropic requires content to be non-empty — if there was no text, no
  // thinking, and no tool calls (e.g. empty refusal), synthesize an empty
  // text block rather than sending an empty array.
  if (content.length === 0) content.push({ type: "text", text: "" });

  const finishEvent = events.find((e) => e.type === "finish");
  const finishReason = (finishEvent?.data.finishReason as string) ?? "stop";
  const usage = finishEvent ? extractUsage(finishEvent.data as Record<string, unknown>) : undefined;

  return {
    id: messageId,
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: ANTHROPIC_STOP_REASON_MAP[finishReason] ?? "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: usage?.promptTokens ?? 0,
      output_tokens: usage?.completionTokens ?? 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: usage?.promptTokensDetails?.cachedTokens ?? 0,
    },
  };
}
