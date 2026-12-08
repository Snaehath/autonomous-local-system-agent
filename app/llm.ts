import OpenAI from "openai";
import { getConfig } from "../src/config/loader.ts";
import { ProviderError } from "../src/core/errors/index.ts";
import type { ModelMetadata } from "../src/models/types.ts";

// Provider-neutral streaming delta consumed by the agent loop
export interface StreamDelta {
  content?: string;
  reasoning?: string;
  toolCalls?: Array<{ index: number; id?: string; name?: string; arguments?: string }>;
  usage?: { promptTokens: number; completionTokens: number; generationMs?: number };
}

export interface StreamRequest {
  messages: any[];
  tools?: any[];
  numCtx: number;
  thinkingEffort?: string; // off | low | medium | high (undefined = model default)
  signal?: AbortSignal;
}

// Route a chat stream to the provider that owns the resolved model
export function streamChat(model: ModelMetadata, req: StreamRequest): AsyncIterable<StreamDelta> {
  if (model.provider === "ollama") return streamOllama(model, req);
  if (model.provider === "openai") return streamOpenAICompatible(model, req);
  throw new ProviderError(
    `Provider "${model.provider}" cannot drive the agent loop. Use an Ollama or OpenAI-compatible model.`,
    model.provider,
  );
}

// ── Ollama native /api/chat ──────────────────────────────────────────────────
// The OpenAI-compatible /v1 endpoint ignores num_ctx and think, so local models go native.

function toOllamaThink(model: ModelMetadata, effort?: string): boolean | string | undefined {
  if (!effort || !model.capabilities.thinking) return undefined;
  if (effort === "off" || effort === "none") return false;
  if (!["low", "medium", "high"].includes(effort)) return undefined;
  // gpt-oss accepts effort levels; other thinking models take a boolean
  return /gpt-oss/i.test(model.id) ? effort : true;
}

// Convert OpenAI-style history into Ollama's native message format
export function toOllamaMessages(messages: any[]): any[] {
  const toolNames = new Map<string, string>();
  return messages.map((m) => {
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      const tool_calls = m.tool_calls.map((tc: any) => {
        if (tc.id) toolNames.set(tc.id, tc.function?.name);
        let args: any = tc.function?.arguments ?? {};
        if (typeof args === "string") {
          try {
            args = JSON.parse(args || "{}");
          } catch {
            args = {};
          }
        }
        return { function: { name: tc.function?.name, arguments: args } };
      });
      return { role: "assistant", content: m.content ?? "", tool_calls };
    }

    if (m.role === "tool") {
      const tool_name = toolNames.get(m.tool_call_id);
      return { role: "tool", content: String(m.content ?? ""), ...(tool_name ? { tool_name } : {}) };
    }

    if (Array.isArray(m.content)) {
      const text: string[] = [];
      const images: string[] = [];
      for (const block of m.content) {
        if (block?.type === "text") text.push(block.text);
        else if (block?.type === "image_url") {
          const url: string = block.image_url?.url ?? "";
          images.push(url.replace(/^data:[^;]+;base64,/, ""));
        }
      }
      return { role: m.role, content: text.join("\n"), ...(images.length ? { images } : {}) };
    }

    return { role: m.role, content: m.content ?? "" };
  });
}

async function* streamOllama(model: ModelMetadata, req: StreamRequest): AsyncIterable<StreamDelta> {
  const { baseUrl } = getConfig().providers.ollama;
  const body: Record<string, any> = {
    model: model.id,
    messages: toOllamaMessages(req.messages),
    stream: true,
    options: { num_ctx: req.numCtx },
  };
  if (req.tools && req.tools.length > 0) body.tools = req.tools;
  const think = toOllamaThink(model, req.thinkingEffort);
  if (think !== undefined) body.think = think;

  let res: Response;
  try {
    res = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: req.signal,
    });
  } catch (e: any) {
    if (e?.name === "AbortError") throw e;
    throw new ProviderError(`Cannot reach Ollama at ${baseUrl} (${e.message}). Is "ollama serve" running?`, "ollama");
  }
  if (!res.ok || !res.body) {
    const detail = await res.text().catch(() => "");
    throw new ProviderError(`Ollama error ${res.status}: ${detail || res.statusText}`, "ollama", res.status);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let toolIndex = 0;

  const parseLine = (line: string): StreamDelta | null => {
    const trimmed = line.trim();
    if (!trimmed) return null;
    let chunk: any;
    try {
      chunk = JSON.parse(trimmed);
    } catch {
      return null;
    }
    if (chunk.error) throw new ProviderError(`Ollama: ${chunk.error}`, "ollama");

    const msg = chunk.message ?? {};
    const delta: StreamDelta = {};
    if (msg.content) delta.content = msg.content;
    if (msg.thinking) delta.reasoning = msg.thinking;
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      delta.toolCalls = msg.tool_calls.map((tc: any) => ({
        index: toolIndex++,
        id: tc.id,
        name: tc.function?.name,
        arguments:
          typeof tc.function?.arguments === "string"
            ? tc.function.arguments
            : JSON.stringify(tc.function?.arguments ?? {}),
      }));
    }
    if (chunk.done) {
      delta.usage = {
        promptTokens: chunk.prompt_eval_count ?? 0,
        completionTokens: chunk.eval_count ?? 0,
        // eval_duration is reported in nanoseconds
        generationMs: chunk.eval_duration ? chunk.eval_duration / 1e6 : undefined,
      };
    }
    return delta;
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const delta = parseLine(line);
        if (delta) yield delta;
      }
    }
    const tail = parseLine(buffer);
    if (tail) yield tail;
  } finally {
    reader.releaseLock();
  }
}

// ── OpenAI-compatible endpoints (OpenRouter, LM Studio, vLLM, llama.cpp server) ──

let _openai: { client: OpenAI; key: string } | null = null;

function getOpenAIClient(): OpenAI {
  const { baseUrl, apiKey } = getConfig().providers.openaiCompatible;
  const key = `${baseUrl}|${apiKey}`;
  if (!_openai || _openai.key !== key) {
    _openai = { client: new OpenAI({ baseURL: baseUrl, apiKey: apiKey || "not-needed" }), key };
  }
  return _openai.client;
}

async function* streamOpenAICompatible(model: ModelMetadata, req: StreamRequest): AsyncIterable<StreamDelta> {
  const payload: Record<string, any> = {
    model: model.id,
    messages: req.messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (req.tools && req.tools.length > 0) payload.tools = req.tools;
  if (req.thinkingEffort && ["low", "medium", "high"].includes(req.thinkingEffort)) {
    payload.reasoning_effort = req.thinkingEffort;
  }

  const stream = (await getOpenAIClient().chat.completions.create(payload as any, {
    signal: req.signal,
  })) as unknown as AsyncIterable<any>;

  for await (const chunk of stream) {
    const delta: any = chunk.choices?.[0]?.delta;
    const out: StreamDelta = {};
    if (delta?.content) out.content = delta.content;
    const reasoning = delta?.reasoning_content || delta?.reasoning;
    if (reasoning) out.reasoning = reasoning;
    if (Array.isArray(delta?.tool_calls)) {
      out.toolCalls = delta.tool_calls.map((tc: any) => ({
        index: tc.index ?? 0,
        id: tc.id,
        name: tc.function?.name,
        arguments: tc.function?.arguments,
      }));
    }
    if (chunk.usage) {
      out.usage = {
        promptTokens: chunk.usage.prompt_tokens ?? 0,
        completionTokens: chunk.usage.completion_tokens ?? 0,
      };
    }
    yield out;
  }
}
