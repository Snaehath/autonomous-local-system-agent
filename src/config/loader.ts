import { DEFAULT_CONFIG } from "./defaults.ts";
import type { AppConfig, ModelSelectionStrategy, ThinkingEffort } from "./types.ts";

let _cachedConfig: AppConfig | null = null;

// Parse model selection strategy from string
function parseModelSelection(raw?: string): { strategy: ModelSelectionStrategy; pinnedId?: string } {
  if (!raw) return { strategy: "auto" };
  const lower = raw.trim().toLowerCase();
  if (lower === "auto") return { strategy: "auto" };
  if (["fastest", "smallest", "best-context", "vision", "reasoning"].includes(lower)) {
    return { strategy: lower as ModelSelectionStrategy };
  }
  return { strategy: "pinned", pinnedId: raw.trim() };
}

// Parse thinking effort from string
function parseThinkingEffort(raw?: string): ThinkingEffort {
  if (!raw) return "auto";
  const lower = raw.trim().toLowerCase();
  if (["off", "low", "medium", "high", "auto"].includes(lower)) {
    return lower as ThinkingEffort;
  }
  return "auto";
}

// Load and validate environment configuration once
export function loadConfig(overrides?: Partial<AppConfig>): AppConfig {
  const envModel = process.env.MODEL_SELECTION || process.env.MODEL;
  const { strategy, pinnedId } = parseModelSelection(envModel);

  // Legacy setups pointed OPENROUTER_BASE_URL at Ollama's /v1 endpoint; treat that as the Ollama host.
  const legacyBaseUrl = process.env.OPENROUTER_BASE_URL;
  const legacyPointsAtOllama = Boolean(legacyBaseUrl && /:11434(\/|$)/.test(legacyBaseUrl));

  const ollamaBaseUrl = (
    process.env.OLLAMA_BASE_URL ||
    (legacyPointsAtOllama ? legacyBaseUrl!.replace(/\/v1\/?$/, "") : DEFAULT_CONFIG.providers.ollama.baseUrl)
  ).replace(/\/+$/, "");

  // Optional cloud / remote OpenAI-compatible endpoint (OpenRouter, LM Studio, vLLM, llama.cpp server...)
  const openaiBaseUrl =
    process.env.OPENAI_COMPAT_BASE_URL ||
    (legacyPointsAtOllama ? "" : legacyBaseUrl) ||
    DEFAULT_CONFIG.providers.openaiCompatible.baseUrl;
  const openaiApiKey =
    process.env.OPENAI_COMPAT_API_KEY ?? (legacyPointsAtOllama ? "" : process.env.OPENROUTER_API_KEY) ?? "";

  const config: AppConfig = {
    runtime: {
      modelSelection: overrides?.runtime?.modelSelection ?? strategy,
      pinnedModelId: overrides?.runtime?.pinnedModelId ?? pinnedId,
      thinkingEffort: overrides?.runtime?.thinkingEffort ?? parseThinkingEffort(process.env.THINKING_EFFORT),
      personaId: overrides?.runtime?.personaId ?? process.env.PERSONA ?? DEFAULT_CONFIG.runtime.personaId,
    },
    providers: {
      ollama: {
        baseUrl: overrides?.providers?.ollama?.baseUrl ?? ollamaBaseUrl,
        enabled: overrides?.providers?.ollama?.enabled ?? true,
        timeoutMs: overrides?.providers?.ollama?.timeoutMs ?? DEFAULT_CONFIG.providers.ollama.timeoutMs,
      },
      openaiCompatible: {
        baseUrl: overrides?.providers?.openaiCompatible?.baseUrl ?? openaiBaseUrl,
        apiKey: overrides?.providers?.openaiCompatible?.apiKey ?? openaiApiKey,
        enabled: overrides?.providers?.openaiCompatible?.enabled ?? true,
      },
      mock: {
        enabled: overrides?.providers?.mock?.enabled ?? process.env.AGENT_PROVIDER === "mock",
      },
    },
    hardware: {
      maxVramUsageRatio:
        overrides?.hardware?.maxVramUsageRatio ?? DEFAULT_CONFIG.hardware.maxVramUsageRatio,
    },
    security: {
      sandboxAllowed:
        overrides?.security?.sandboxAllowed ?? DEFAULT_CONFIG.security.sandboxAllowed,
      permissionsConfigPath:
        overrides?.security?.permissionsConfigPath ?? DEFAULT_CONFIG.security.permissionsConfigPath,
    },
  };

  _cachedConfig = config;
  return config;
}

// Get cached application configuration
export function getConfig(): AppConfig {
  if (!_cachedConfig) {
    return loadConfig();
  }
  return _cachedConfig;
}
