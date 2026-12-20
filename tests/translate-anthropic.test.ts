import { describe, it, expect } from "vitest";
import {
  toCCRequest,
  AnthropicStreamEncoder,
  buildAnthropicResponse,
} from "@/translate/anthropic.js";
import type { AnthropicRequest, AnthropicSSERecord } from "@/translate/anthropic-types.js";
import type { CCEvent } from "@/translate/types.js";

describe("toCCRequest", () => {
  it("basic text request maps correctly", () => {
    const req: AnthropicRequest = {
      model: "claude-sonnet-4-5-20250929",
      max_tokens: 100,
      messages: [{ role: "user", content: "Hello" }],
    };
    const result = toCCRequest(req);
    expect(result.params.max_tokens).toBe(100);
    expect(result.params.messages).toHaveLength(1);
    expect(result.params.messages[0].role).toBe("user");
    expect(result.params.messages[0].content).toContain("Hello");
  });

  it("system as string is injected", () => {
    const req: AnthropicRequest = {
      model: "claude-sonnet-4-5-20250929",
      max_tokens: 100,
      system: "You are helpful.",
      messages: [{ role: "user", content: "Hello" }],
    };
    const result = toCCRequest(req);
    expect(result.params.system).toContain("You are helpful.");
  });

  it("system as array joins text blocks", () => {
    const req: AnthropicRequest = {
      model: "claude-sonnet-4-5-20250929",
      max_tokens: 100,
      system: [
        { type: "text", text: "Be helpful." },
        { type: "text", text: "Be concise.", cache_control: { type: "ephemeral" } },
      ],
      messages: [{ role: "user", content: "Hi" }],
    };
    const result = toCCRequest(req);
    expect(result.params.system).toContain("Be helpful.");
    expect(result.params.system).toContain("Be concise.");
  });

  it("tool_use and tool_result translation", () => {
    const req: AnthropicRequest = {
      model: "claude-sonnet-4-5-20250929",
      max_tokens: 100,
      tools: [{ name: "weather", input_schema: { type: "object", properties: {} } }],
      messages: [
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_1", name: "weather", input: { city: "Paris" } }],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_1",
              content: "Sunny",
              is_error: false,
            },
          ],
        },
      ],
    };
    const result = toCCRequest(req);

    const toolResultMsg = result.params.messages.find(
      (m) =>
        Array.isArray(m.content) &&
        m.content.some((p) => (p as Record<string, unknown>).type === "tool-result"),
    );
    expect(toolResultMsg).toBeDefined();
    const parts = toolResultMsg!.content;
    expect(Array.isArray(parts)).toBe(true);
    const part = (parts as Array<Record<string, unknown>>)[0];
    expect(part.type).toBe("tool-result");
    expect(part.toolName).toBe("weather");
  });

  // claude-* resolves to the default model (deepseek-v4-pro), whose CC effort
  // set is {high, max}. So low/medium budgets clip up to "high", and very large
  // budgets reach "max". See resolveEffortForModel.
  it("thinking budget maps to a valid effort for the resolved model (clipped)", () => {
    const base = (budget_tokens: number): AnthropicRequest => ({
      model: "claude-sonnet-4-5-20250929",
      max_tokens: 64000,
      thinking: { type: "enabled", budget_tokens },
      messages: [{ role: "user", content: "Hi" }],
    });
    expect(toCCRequest(base(1500)).params.reasoning_effort).toBe("high"); // low → high
    expect(toCCRequest(base(3000)).params.reasoning_effort).toBe("high"); // medium → high
    expect(toCCRequest(base(10000)).params.reasoning_effort).toBe("high"); // high → high
    expect(toCCRequest(base(24000)).params.reasoning_effort).toBe("high"); // xhigh → high (not in set)
    expect(toCCRequest(base(40000)).params.reasoning_effort).toBe("max"); // max → max
  });

  it("thinking budget clips to the model's own effort set (grok-4.5: low/med/high)", () => {
    const base = (budget_tokens: number): AnthropicRequest => ({
      model: "grok-4.5",
      max_tokens: 64000,
      thinking: { type: "enabled", budget_tokens },
      messages: [{ role: "user", content: "Hi" }],
    });
    expect(toCCRequest(base(1500)).params.reasoning_effort).toBe("low");
    expect(toCCRequest(base(3000)).params.reasoning_effort).toBe("medium");
    expect(toCCRequest(base(10000)).params.reasoning_effort).toBe("high");
    expect(toCCRequest(base(40000)).params.reasoning_effort).toBe("high"); // max → high (grok cap)
  });

  it("thinking not set = no reasoning_effort", () => {
    const req: AnthropicRequest = {
      model: "claude-sonnet-4-5-20250929",
      max_tokens: 100,
      messages: [{ role: "user", content: "Hi" }],
    };
    const result = toCCRequest(req);
    expect(result.params.reasoning_effort).toBeUndefined();
  });

  // Claude Code sends effort via output_config.effort (with adaptive thinking),
  // not via a thinking budget. Explicit output_config.effort wins, and adaptive
  // thinking alone must not fall through to "max".
  it("output_config.effort passes through and clips to the model's effort set", () => {
    const base = (effort: "low" | "medium" | "high" | "xhigh" | "max"): AnthropicRequest => ({
      model: "grok-4.5",
      max_tokens: 100,
      output_config: { effort },
      messages: [{ role: "user", content: "Hi" }],
    });
    expect(toCCRequest(base("low")).params.reasoning_effort).toBe("low");
    expect(toCCRequest(base("medium")).params.reasoning_effort).toBe("medium");
    expect(toCCRequest(base("high")).params.reasoning_effort).toBe("high");
    expect(toCCRequest(base("xhigh")).params.reasoning_effort).toBe("high"); // not in grok's set
    expect(toCCRequest(base("max")).params.reasoning_effort).toBe("high"); // grok cap
  });

  it("output_config.effort takes precedence over thinking.budget_tokens", () => {
    const req: AnthropicRequest = {
      model: "grok-4.5",
      max_tokens: 64000,
      thinking: { type: "enabled", budget_tokens: 40000 }, // would map to max, clipped to high
      output_config: { effort: "low" },
      messages: [{ role: "user", content: "Hi" }],
    };
    expect(toCCRequest(req).params.reasoning_effort).toBe("low");
  });

  it("adaptive thinking without output_config.effort sends no reasoning_effort", () => {
    const req: AnthropicRequest = {
      model: "claude-sonnet-4-5-20250929",
      max_tokens: 100,
      thinking: { type: "adaptive" },
      messages: [{ role: "user", content: "Hi" }],
    };
    expect(toCCRequest(req).params.reasoning_effort).toBeUndefined();
  });

  it("adaptive thinking with output_config.effort honours the explicit effort", () => {
    const req: AnthropicRequest = {
      model: "grok-4.5",
      max_tokens: 100,
      thinking: { type: "adaptive" },
      output_config: { effort: "medium" },
      messages: [{ role: "user", content: "Hi" }],
    };
    expect(toCCRequest(req).params.reasoning_effort).toBe("medium");
  });

  it("an unknown output_config.effort value is ignored", () => {
    const req: AnthropicRequest = {
      model: "grok-4.5",
      max_tokens: 100,
      output_config: { effort: "bogus" as never },
      messages: [{ role: "user", content: "Hi" }],
    };
    expect(toCCRequest(req).params.reasoning_effort).toBeUndefined();
  });

  it("image base64 conversion", () => {
    const req: AnthropicRequest = {
      model: "claude-sonnet-4-5-20250929",
      max_tokens: 100,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: "abc123" },
            },
          ],
        },
      ],
    };
    const result = toCCRequest(req);
    const part = (result.params.messages[0].content as { type: string; image: string }[])[0];
    expect(part.image).toBe("data:image/png;base64,abc123");
  });

  it("image URL passthrough", () => {
    const req: AnthropicRequest = {
      model: "claude-sonnet-4-5-20250929",
      max_tokens: 100,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              source: { type: "url", url: "https://example.com/img.png" },
            },
          ],
        },
      ],
    };
    const result = toCCRequest(req);
    const part = (result.params.messages[0].content as { type: string; image: string }[])[0];
    expect(part.image).toBe("https://example.com/img.png");
  });

  it("thinking dropped from assistant history", () => {
    const req: AnthropicRequest = {
      model: "claude-sonnet-4-5-20250929",
      max_tokens: 100,
      messages: [
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Hmm...", signature: "sig123" },
            { type: "redacted_thinking", data: "redacted content" },
            { type: "text", text: "The answer is 42" },
          ],
        },
      ],
    };
    const result = toCCRequest(req);
    const msg = result.params.messages[0];
    expect(Array.isArray(msg.content)).toBe(true);
    const parts = msg.content as Array<Record<string, unknown>>;
    expect(parts).toHaveLength(1);
    expect(parts[0].type).toBe("text");
    expect(parts[0].text).toBe("The answer is 42");
  });

  it("tool_choice mapping (CC object form)", () => {
    const base: AnthropicRequest = {
      model: "claude-sonnet-4-5-20250929",
      max_tokens: 100,
      messages: [{ role: "user", content: "Hi" }],
      tools: [{ name: "calc", input_schema: {} }],
    };

    // CC's bridge requires an OBJECT; auto/none have no CC equivalent and are omitted.
    expect(
      toCCRequest({ ...base, tool_choice: { type: "auto" } }).params.tool_choice,
    ).toBeUndefined();
    expect(
      toCCRequest({ ...base, tool_choice: { type: "none" } }).params.tool_choice,
    ).toBeUndefined();
    // Anthropic "any" → CC {type:"any"} (CC has no "required").
    expect(toCCRequest({ ...base, tool_choice: { type: "any" } }).params.tool_choice).toEqual({
      type: "any",
    });
    // Anthropic "tool" → CC {type:"tool", name}.
    expect(
      toCCRequest({ ...base, tool_choice: { type: "tool", name: "calc" } }).params.tool_choice,
    ).toEqual({ type: "tool", name: "calc" });
  });

  it("no-tools safeguard not injected for Anthropic", () => {
    const req: AnthropicRequest = {
      model: "claude-sonnet-4-5-20250929",
      max_tokens: 100,
      messages: [{ role: "user", content: "Hello" }],
    };
    const result = toCCRequest(req);
    expect(result.params.system).toBeUndefined();
  });

  it("stream is passed through", () => {
    const req: AnthropicRequest = {
      model: "claude-sonnet-4-5-20250929",
      max_tokens: 100,
      stream: true,
      messages: [{ role: "user", content: "Hi" }],
    };
    expect(toCCRequest(req).params.stream).toBe(true);
  });
});

describe("AnthropicStreamEncoder", () => {
  it("text-only stream", () => {
    const encoder = new AnthropicStreamEncoder("test-model");

    const start = encoder.emit({ type: "start", data: {} });
    expect(start).toHaveLength(0);

    const chunks = encoder.emit({ type: "text-delta", data: { text: "Hello" } });
    const events = chunks.map((c: AnthropicSSERecord) => c.event);
    expect(events).toContain("message_start");
    expect(events).toContain("content_block_start");
    expect(events).toContain("ping");
    expect(events).toContain("content_block_delta");

    const delta = chunks.find((c) => c.event === "content_block_delta");
    expect((delta!.data.delta as { text: string })?.text).toBe("Hello");

    const finish = encoder.emit({ type: "finish", data: { finishReason: "stop" } });
    const finishEvents = finish.map((c) => c.event);
    expect(finishEvents).toContain("content_block_stop");
    expect(finishEvents).toContain("message_delta");
    expect(finishEvents).toContain("message_stop");
  });

  it("stop reason mapping", () => {
    const cases: [string, string][] = [
      ["stop", "end_turn"],
      ["length", "max_tokens"],
      ["tool-call", "tool_use"],
      ["tool-calls", "tool_use"],
      ["pause_turn", "pause_turn"],
      ["refusal", "refusal"],
      ["model_context_window_exceeded", "model_context_window_exceeded"],
    ];

    for (const [ccReason, expected] of cases) {
      const encoder = new AnthropicStreamEncoder("m");
      encoder.emit({ type: "start", data: {} });
      encoder.emit({ type: "text-delta", data: { text: "." } });
      const finish = encoder.emit({ type: "finish", data: { finishReason: ccReason } });
      const md = finish.find((c) => c.event === "message_delta");
      expect((md!.data.delta as { stop_reason: string })?.stop_reason).toBe(expected);
    }
  });

  it("message_delta carries input_tokens/cache_read from finish usage (start carries none)", () => {
    const encoder = new AnthropicStreamEncoder("m");
    encoder.emit({ type: "start", data: {} }); // empty start, like real CC
    encoder.emit({ type: "text-delta", data: { text: "hi" } });
    const finish = encoder.emit({
      type: "finish",
      data: {
        finishReason: "stop",
        totalUsage: { inputTokens: 7856, outputTokens: 67, cachedInputTokens: 7424 },
      },
    });
    const md = finish.find((c) => c.event === "message_delta");
    const usage = md!.data.usage as {
      input_tokens: number;
      output_tokens: number;
      cache_read_input_tokens?: number;
    };
    expect(usage.input_tokens).toBe(7856);
    expect(usage.output_tokens).toBe(67);
    expect(usage.cache_read_input_tokens).toBe(7424);
  });

  it("thinking block emits signature_delta on close", () => {
    const encoder = new AnthropicStreamEncoder("m");
    encoder.emit({ type: "start", data: {} });

    const chunks = encoder.emit({ type: "reasoning-delta", data: { text: "Let me think..." } });
    // After reasoning-delta, current block type is "thinking"
    // But no signature_delta yet — that only comes on close
    expect(chunks.every((c) => c.event !== "signature_delta")).toBe(true);

    const finish = encoder.emit({ type: "finish", data: { finishReason: "stop" } });
    const sig = finish.find((c) => c.event === "signature_delta");
    expect(sig).toBeDefined();
    expect((sig!.data as { signature: string })?.signature).toBe("_cc_proxy_placeholder");
  });

  it("error before content emits message_start then error", () => {
    const encoder = new AnthropicStreamEncoder("m");
    const records = encoder.emit({ type: "error", data: { message: "Boom!" } });
    const events = records.map((r) => r.event);
    expect(events).toContain("message_start");
    expect(events).toContain("error");
    expect(events).toContain("message_stop");
  });

  it("message_start includes full usage shape", () => {
    const encoder = new AnthropicStreamEncoder("m");
    encoder.emit({
      type: "start",
      data: { totalUsage: { inputTokens: 42 } },
    });
    const chunks = encoder.emit({ type: "text-delta", data: { text: "x" } });
    const ms = chunks.find((c) => c.event === "message_start");
    const msg = ms!.data.message as Record<string, unknown>;
    expect(msg.type).toBe("message");
    expect(msg.role).toBe("assistant");
    expect(msg.content).toEqual([]);
    expect(msg.stop_reason).toBeNull();
    expect(msg.stop_sequence).toBeNull();
    const usage = msg.usage as Record<string, unknown>;
    expect(usage.input_tokens).toBe(42);
    expect(usage.output_tokens).toBe(1);
    expect(usage.cache_creation_input_tokens).toBe(0);
    expect(usage.cache_read_input_tokens).toBe(0);
    expect(usage.service_tier).toBe("standard");
  });

  // Regression: if CC sends start + finish with no content events in
  // between (empty response, immediate refusal, max_tokens=0, etc.),
  // handleFinish must synthesize message_start — the Anthropic SDK
  // requires message_start as the first event of the stream.
  it("emits message_start when finish arrives with no prior content", () => {
    const encoder = new AnthropicStreamEncoder("m");
    encoder.emit({ type: "start", data: {} });
    const finishRecords = encoder.emit({
      type: "finish",
      data: { finishReason: "stop" },
    });
    const eventTypes = finishRecords.map((r) => r.event);
    // message_start must come BEFORE message_delta/message_stop.
    const msIdx = eventTypes.indexOf("message_start");
    const mdIdx = eventTypes.indexOf("message_delta");
    const stopIdx = eventTypes.indexOf("message_stop");
    expect(msIdx).toBeGreaterThanOrEqual(0);
    expect(mdIdx).toBeGreaterThan(msIdx);
    expect(stopIdx).toBeGreaterThan(mdIdx);
  });

  it("two encoders are independent (concurrency fix)", () => {
    const a = new AnthropicStreamEncoder("a");
    const b = new AnthropicStreamEncoder("b");
    expect(a.messageId).not.toBe(b.messageId);

    a.emit({ type: "start", data: {} });
    b.emit({ type: "start", data: {} });

    const chunksA = a.emit({ type: "text-delta", data: { text: "A" } });
    const chunksB = b.emit({ type: "text-delta", data: { text: "B" } });

    const startA = chunksA.find((c) => c.event === "message_start");
    const startB = chunksB.find((c) => c.event === "message_start");
    expect((startA!.data.message as { id: string })?.id).not.toBe(
      (startB!.data.message as { id: string })?.id,
    );
  });

  it("tool-call-delta emits content_block_start and input_json_delta", () => {
    const encoder = new AnthropicStreamEncoder("m");
    encoder.emit({ type: "start", data: {} });

    const chunks = encoder.emit({
      type: "tool-call-delta",
      data: { toolCallId: "tc1", name: "weather", arguments: '{"city":' },
    });
    const events = chunks.map((c) => c.event);
    expect(events).toContain("message_start");
    expect(events).toContain("content_block_start");
    const cbs = chunks.find((c) => c.event === "content_block_start");
    expect((cbs!.data.content_block as { type: string }).type).toBe("tool_use");
    expect(events).toContain("content_block_delta");
    const cbd = chunks.find((c) => c.event === "content_block_delta");
    expect((cbd!.data.delta as { type: string; partial_json: string }).partial_json).toBe(
      '{"city":',
    );
  });

  it("tool-call emits content_block_start and input_json_delta with JSON args", () => {
    const encoder = new AnthropicStreamEncoder("m");
    encoder.emit({ type: "start", data: {} });

    const chunks = encoder.emit({
      type: "tool-call",
      data: { toolCallId: "tc1", toolName: "weather", input: { city: "Paris" } },
    });
    const events = chunks.map((c) => c.event);
    expect(events).toContain("content_block_start");
    const cbd = chunks.find((c) => c.event === "content_block_delta");
    expect((cbd!.data.delta as { type: string; partial_json: string }).partial_json).toBe(
      '{"city":"Paris"}',
    );
    expect(events).toContain("content_block_stop");
  });

  // Regression: error events must set `finished` so the server doesn't
  // synthesize a duplicate message_stop on stream end (Anthropic SDK
  // throws on a double message_stop).
  it("marks the encoder as finished after an error event", () => {
    const encoder = new AnthropicStreamEncoder("m");
    expect(encoder.finished).toBe(false);
    encoder.emit({ type: "start", data: {} });
    encoder.emit({ type: "error", data: { message: "boom" } });
    expect(encoder.finished).toBe(true);
  });

  // Regression: when CC sends tool-call-delta events followed by a final
  // tool-call for the same toolCallId, the encoder must reuse the already-
  // open tool_use block instead of opening a second one (which would
  // produce duplicate tool_use blocks for the same id).
  it("tool-call after tool-call-delta for the same id reuses the open block", () => {
    const encoder = new AnthropicStreamEncoder("m");
    encoder.emit({ type: "start", data: {} });

    // Stream partial args via deltas.
    const d1 = encoder.emit({
      type: "tool-call-delta",
      data: { toolCallId: "tc_X", name: "search", arguments: '{"q":' },
    });
    // Final tool-call for the same id.
    const d2 = encoder.emit({
      type: "tool-call",
      data: { toolCallId: "tc_X", toolName: "search", input: { q: "hi" } },
    });

    const allRecords = [...d1, ...d2];
    const blockStarts = allRecords.filter((r) => r.event === "content_block_start");
    // Exactly one tool_use block — not two.
    expect(blockStarts).toHaveLength(1);
    expect((blockStarts[0].data.content_block as { type: string }).type).toBe("tool_use");
  });
});

describe("buildAnthropicResponse", () => {
  it("builds response from text events", () => {
    const events: CCEvent[] = [
      { type: "text-delta", data: { text: "Hello" } },
      { type: "text-delta", data: { text: " world" } },
      {
        type: "finish",
        data: {
          finishReason: "stop",
          totalUsage: { inputTokens: 5, outputTokens: 2 },
        },
      },
    ];
    const resp = buildAnthropicResponse(events, "test-model", "msg-123");
    expect(resp.id).toBe("msg-123");
    expect(resp.type).toBe("message");
    expect(resp.role).toBe("assistant");
    expect(resp.model).toBe("test-model");
    expect(resp.content).toHaveLength(1);
    expect((resp.content[0] as { text: string }).text).toBe("Hello world");
    expect(resp.stop_reason).toBe("end_turn");
    expect(resp.usage.input_tokens).toBe(5);
    expect(resp.usage.output_tokens).toBe(2);
  });

  it("includes thinking block when reasoning-delta received", () => {
    const events: CCEvent[] = [
      { type: "reasoning-delta", data: { text: "thinking..." } },
      { type: "text-delta", data: { text: "Answer" } },
      { type: "finish", data: { finishReason: "stop" } },
    ];
    const resp = buildAnthropicResponse(events, "m", "id");
    expect(resp.content).toHaveLength(2);
    // Thinking must precede text per Anthropic's extended-thinking contract.
    expect(resp.content[0].type).toBe("thinking");
    expect(resp.content[1].type).toBe("text");
    expect((resp.content[0] as { signature: string }).signature).toBe("_cc_proxy_placeholder");
  });

  it("includes tool_use blocks (no text means no empty text block)", () => {
    const events: CCEvent[] = [
      {
        type: "tool-call",
        data: { toolCallId: "tc1", toolName: "weather", input: { city: "Paris" } },
      },
      {
        type: "tool-call",
        data: { toolCallId: "tc2", toolName: "search", input: { q: "test" } },
      },
      { type: "finish", data: { finishReason: "tool-call" } },
    ];
    const resp = buildAnthropicResponse(events, "m", "id");
    expect(resp.stop_reason).toBe("tool_use");
    expect(resp.content).toHaveLength(2);
    expect(resp.content[0].type).toBe("tool_use");
    expect(resp.content[1].type).toBe("tool_use");
  });

  it("includes empty text block when no content", () => {
    const events: CCEvent[] = [{ type: "finish", data: { finishReason: "stop" } }];
    const resp = buildAnthropicResponse(events, "m", "id");
    expect(resp.content).toHaveLength(1);
    expect(resp.content[0].type).toBe("text");
    expect((resp.content[0] as { text: string }).text).toBe("");
  });

  it("defaults to end_turn stop reason on missing finish event", () => {
    const events: CCEvent[] = [{ type: "text-delta", data: { text: "Hi" } }];
    const resp = buildAnthropicResponse(events, "m", "id");
    expect(resp.stop_reason).toBe("end_turn");
  });
});
