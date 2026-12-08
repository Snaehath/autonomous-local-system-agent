import type { ProviderModelListing } from "../../providers/types.ts";
import type { ModelMetadata, ModelCapabilities, ModelRole } from "../types.ts";

const DEFAULT_CONTEXT_LENGTH = 16384;

// Estimate VRAM consumption in MB based on parameter size and quantization
export function estimateVramMb(paramSize?: string, quant?: string): number {
  if (!paramSize) return 3000;
  const match = paramSize.match(/([0-9.]+)\s*([BMK])/i);
  if (!match) return 3000;

  const count = parseFloat(match[1]);
  const unit = match[2].toUpperCase();
  const billions = unit === "B" ? count : unit === "M" ? count / 1000 : 1;

  // ~0.65 GB per billion params at Q4, ~1.1 at Q8/FP16-ish, plus ~600 MB runtime overhead
  const isQ4 = !quant || /q4|qat/i.test(quant);
  const bytesPerParam = isQ4 ? 0.65 : 1.1;
  const estimatedGb = billions * bytesPerParam + 0.6;
  return Math.round(estimatedGb * 1024);
}

// Model family → extra aliases (matched against the model's base name)
const FAMILY_ALIASES: Array<[RegExp, string[]]> = [
  [/granite/, ["granite", "ibm"]],
  [/qwen/, ["qwen", "alibaba"]],
  [/gemma/, ["gemma", "google"]],
  [/mistral|ministral|devstral/, ["ministral", "mistral"]],
  [/llama/, ["llama", "meta"]],
  [/phi/, ["phi", "microsoft"]],
  [/deepseek/, ["deepseek"]],
  [/gpt-oss/, ["gpt-oss"]],
  [/minicpm/, ["minicpm"]],
  [/fable|parable/, ["fable"]],
  [/lfm|liquid/, ["lfm", "liquid"]],
];

// Generate sensible aliases for a model ID
export function generateModelAliases(modelId: string): string[] {
  const aliases = new Set<string>();
  const [base, tag] = modelId.toLowerCase().split(":");
  const simpleBase = base.split("/").pop() || base;

  aliases.add(simpleBase);
  if (tag) {
    aliases.add(`${simpleBase}:${tag}`);
    aliases.add(`${simpleBase}${tag.replace(/\./g, "")}`);
  }

  for (const [pattern, family] of FAMILY_ALIASES) {
    if (pattern.test(simpleBase)) {
      for (const a of family) aliases.add(a);
      break;
    }
  }

  return Array.from(aliases);
}

// Read the architectural context length from listing details or /api/show model_info
function detectContextLength(listing?: ProviderModelListing, rawInspect?: Record<string, any>): number {
  if (listing?.contextLength) return listing.contextLength;
  for (const [key, val] of Object.entries(rawInspect?.model_info ?? {})) {
    if (key.endsWith(".context_length") && typeof val === "number") return val;
  }
  const fromParams = Number(rawInspect?.parameters?.num_ctx);
  return fromParams > 0 ? fromParams : DEFAULT_CONTEXT_LENGTH;
}

// Detect capabilities. Prefers the provider-reported capability list (Ollama >= 0.7 reports
// completion/tools/vision/thinking/embedding); falls back to name and template heuristics.
export function detectCapabilities(
  modelId: string,
  rawInspect?: Record<string, any>,
  listing?: ProviderModelListing,
): ModelCapabilities {
  const reported: string[] | undefined =
    listing?.capabilities ?? (Array.isArray(rawInspect?.capabilities) ? rawInspect.capabilities : undefined);
  const maxContextLength = detectContextLength(listing, rawInspect);

  if (reported && reported.length > 0) {
    const has = (c: string) => reported.includes(c);
    return {
      text: has("completion"),
      vision: has("vision"),
      tools: has("tools"),
      thinking: has("thinking"),
      reasoning: has("thinking"),
      maxContextLength,
    };
  }

  const lower = modelId.toLowerCase();
  const template = String(rawInspect?.template || "");
  const modelfile = String(rawInspect?.modelfile || "");
  const isEmbedding = /\b(embed|embedding|bge|nomic-embed|minilm)\b|embed/i.test(lower);

  const hasVision =
    /\b(gemma3|gemma4|qwen3\.5|qwen2\.5vl|qwen3-vl|ministral|mistral-small3|llava|llama3\.2-vision|minicpm-v|vision|vl|omni)\b/i.test(lower) ||
    /vision|image/i.test(modelfile);

  const hasReasoning =
    /\b(granite4|fable|deepseek|r1|qwq|qwen3|gpt-oss|magistral|reasoning|think)\b/i.test(lower) ||
    /<think>/i.test(template) ||
    /<think>/i.test(modelfile);

  const hasTools = !isEmbedding && !/\b(base|instruct-unaligned|whisper)\b/i.test(lower);

  return {
    text: !isEmbedding,
    vision: hasVision,
    tools: hasTools,
    thinking: hasReasoning,
    reasoning: hasReasoning,
    maxContextLength,
  };
}

// Derive routing roles from capabilities and model family
export function deriveRoles(modelId: string, caps: ModelCapabilities): ModelRole[] {
  const roles: ModelRole[] = ["general"];
  if (caps.reasoning) roles.push("reasoning");
  if (caps.vision) roles.push("vision");
  if (caps.tools && /granite|qwen|fable|mistral|ministral|devstral|gpt-oss|code|coder|coding/i.test(modelId)) {
    roles.push("coding", "agent");
  }
  return roles;
}

// Normalize a raw model listing into ModelMetadata
export function normalizeModel(
  providerId: ModelMetadata["provider"],
  listing: ProviderModelListing,
  rawInspect?: Record<string, any>,
): ModelMetadata {
  const id = listing.id;
  const paramSize = listing.parameterSize || listing.rawDetails?.parameter_size || (providerId === "ollama" ? "4B" : undefined);
  const quant = listing.quantization || listing.rawDetails?.quantization_level || (providerId === "ollama" ? "Q4_K_M" : undefined);
  const capabilities = detectCapabilities(id, rawInspect, listing);
  const vramMb = estimateVramMb(paramSize, quant);

  return {
    id,
    displayName: listing.name || id,
    provider: providerId,
    parameterSize: paramSize || "Unknown",
    quantization: quant || "Unknown",
    vramEstimatedMb: vramMb,
    estimatedMemoryMb: vramMb,
    memoryEstimateSource: "heuristic",
    capabilities,
    curatedRoles: deriveRoles(id, capabilities),
    aliases: generateModelAliases(id),
  };
}

// Backwards-compatible Ollama normalizer
export function normalizeOllamaModel(
  listing: ProviderModelListing,
  rawInspect?: Record<string, any>,
): ModelMetadata {
  return normalizeModel("ollama", listing, rawInspect);
}
