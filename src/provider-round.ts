import type { LlmProvider, Message, ProviderMessage, Session, StreamEvent, StreamOptions, TokenUsage, ToolCall } from "./types.js";

export interface ProviderRoundOptions {
  provider: LlmProvider;
  history: ProviderMessage[];
  streamOptions: StreamOptions;
  signal: AbortSignal;
  session: Session;
  assistantMessage: Message;
  emit: (event: string, data: unknown) => void;
  checkpoint: () => Promise<void>;
  onStopReason: (reason: string) => void;
}

/** Total attempts for a connection-level failure before the stream delivers anything. */
const CONNECT_ATTEMPTS = 3;

function isConnectFailure(error: unknown): boolean {
  // Node's fetch wraps every connection-level failure (DNS, TCP, TLS) in
  // TypeError("fetch failed"); errors after the response headers surface elsewhere.
  return error instanceof TypeError && error.message === "fetch failed";
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const abort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function* streamWithConnectRetry(
  provider: LlmProvider,
  history: ProviderMessage[],
  signal: AbortSignal,
  options: StreamOptions,
): AsyncGenerator<StreamEvent> {
  for (let attempt = 1; ; attempt++) {
    let delivered = false;
    try {
      for await (const event of provider.stream(history, signal, options)) {
        delivered = true;
        yield event;
      }
      return;
    } catch (error) {
      // Only a failure before anything reached the consumer is safe to retry:
      // once events are out, a repeat request could double-bill or duplicate.
      if (delivered || attempt >= CONNECT_ATTEMPTS || signal.aborted || !isConnectFailure(error)) throw error;
    }
    await delay(500 * attempt, signal);
  }
}

export async function collectProviderRound(options: ProviderRoundOptions): Promise<{
  toolDrafts: Map<number, { call: ToolCall; inputJson: string }>;
  stopReason: string;
}> {
  const { provider, history, streamOptions, signal, session, assistantMessage, emit, checkpoint } = options;
  const toolDrafts = new Map<number, { call: ToolCall; inputJson: string }>();
  let usage: Partial<TokenUsage> = {};
  let stopReason = "";
  for await (const event of streamWithConnectRetry(provider, history, signal, streamOptions)) {
    if (event.type === "delta") {
      assistantMessage.content += event.text;
      emit("delta", { text: event.text });
      await checkpoint();
    } else if (event.type === "thinking_delta") {
      assistantMessage.thinkingProvider = provider.protocol;
      assistantMessage.thinking = (assistantMessage.thinking ?? "") + event.thinking;
      emit("thinking_delta", { thinking: event.thinking });
      await checkpoint();
    } else if (event.type === "thinking_signature_delta") {
      assistantMessage.thinkingProvider = provider.protocol;
      assistantMessage.thinkingSignature = (assistantMessage.thinkingSignature ?? "") + event.signature;
      await checkpoint();
    } else if (event.type === "tool_use_start") {
      const call: ToolCall = {
        id: event.id,
        name: event.name,
        input: {},
        status: "queued",
        output: "",
      };
      toolDrafts.set(event.index, { call, inputJson: "" });
      (assistantMessage.toolCalls ??= []).push(call);
      emit("tool_update", { messageId: assistantMessage.id, toolCall: call });
    } else if (event.type === "tool_input_delta") {
      const draft = toolDrafts.get(event.index);
      if (draft) draft.inputJson += event.partialJson;
    } else if (event.type === "usage") {
      usage = { ...usage, ...event.usage };
    } else if (event.type === "done" && event.stopReason !== undefined) {
      stopReason = event.stopReason;
      options.onStopReason(stopReason);
    }
  }

  assistantMessage.status = "complete";
  if (usage.input !== undefined && usage.output !== undefined) {
    assistantMessage.usage = usage as TokenUsage;
    session.contextTokens = usage.total ?? usage.input + usage.output;
  }
  for (const draft of toolDrafts.values()) {
    try {
      const parsed = JSON.parse(draft.inputJson || "{}") as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Tool input must be an object");
      draft.call.input = parsed as Record<string, unknown>;
    } catch (error) {
      draft.call.status = "error";
      draft.call.output = `Invalid tool input: ${error instanceof Error ? error.message : "Unknown provider error"}`;
    }
  }
  return { toolDrafts, stopReason };
}
