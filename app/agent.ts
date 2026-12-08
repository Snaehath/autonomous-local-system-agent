import fs from "node:fs";
import path from "node:path";
import { McpClient, type McpToolSchema } from "./mcp-client.ts";
import { appendSessionMessage, trimContextMessages } from "./session.ts";
import { loadAllSkills, matchSkill } from "./skills.ts";
import { resolvePersona } from "./personas.ts";
import {
  loadPermissionConfig,
  evaluatePermission,
  promptUserPermission,
  type PermissionAction,
} from "./permissions.ts";
import { lspService } from "./lsp-service.ts";
import { executeHooks, loadHooksConfig } from "./hooks.ts";
import {
  recordTurnTelemetry,
  estimateTokens,
  estimateMessagesTokens,
  fetchModelContextStats,
} from "./telemetry.ts";
import {
  validatePathSafety,
  validateCommandSafety,
  sanitizeSecrets,
  createToolLoopDetector,
} from "./guardrails.ts";
import { eventBus } from "./events.ts";
import { toolRegistry } from "./tool-discovery.ts";
import { compressHistory } from "./context-engine.ts";
import { middlewarePipeline } from "./middleware.ts";
import { stateMachine } from "./state-machine.ts";
import {
  BUILTIN_TOOLS,
  setupToolRegistry,
  formatToolSummary,
  extractToolTarget,
  executeTool,
} from "./tool-dispatcher.ts";
import { dbManager } from "./connectors/db-manager.ts";
import { streamChat } from "./llm.ts";
import { colors, createSpinner } from "./ui.ts";
import { getModelRuntime } from "../src/runtime/model-runtime.ts";
import type { ModelMetadata } from "../src/models/types.ts";

// Constants
const TOOL_CALL_OBJ_RE =
  /\{[^{}]*"(?:name|function|tool)"\s*:\s*"[^"]+"[^{}]*\}/g;

const MCP_CONFIG_PATH = path.resolve(process.cwd(), ".agents", "mcp.json");

// Abort controller for the run in progress (REPL Ctrl-C cancels the active generation)
let _activeAbort: AbortController | null = null;

// Cancel the agent run in progress, if any. Returns true when a run was aborted.
export function abortActiveRun(): boolean {
  if (!_activeAbort || _activeAbort.signal.aborted) return false;
  _activeAbort.abort();
  return true;
}

// MCP client singleton map cached per process lifetime
let _mcpClients: Map<string, McpClient> | null = null;

async function getMcpClients(): Promise<Map<string, McpClient>> {
  if (_mcpClients !== null) return _mcpClients;
  _mcpClients = await loadMcpClients();
  return _mcpClients;
}

// Call on exit or SIGINT to clean up MCP child processes and LSP servers
export async function closeMcpClients(): Promise<void> {
  lspService.closeAll();
  if (!_mcpClients) return;
  for (const client of _mcpClients.values()) client.close();
  _mcpClients = null;
}

// Permission config cached with mtime dirty-check.
const PERM_CONFIG_PATH = path.resolve(process.cwd(), ".agents", "permissions.json");
let _permConfig: ReturnType<typeof loadPermissionConfig> | null = null;
let _permConfigMtime = 0;

function getCachedPermConfig(): ReturnType<typeof loadPermissionConfig> {
  try {
    const mtime = fs.statSync(PERM_CONFIG_PATH).mtimeMs;
    if (!_permConfig || mtime !== _permConfigMtime) {
      _permConfig = loadPermissionConfig();
      _permConfigMtime = mtime;
    }
  } catch {
    // File doesn't exist — load with defaults (loadPermissionConfig handles missing file)
    if (!_permConfig) _permConfig = loadPermissionConfig();
  }
  return _permConfig;
}

// Hooks config cached with mtime dirty-check.
const HOOKS_CONFIG_PATH = path.resolve(process.cwd(), ".agents", "hooks.json");
let _hooksConfig: ReturnType<typeof loadHooksConfig> | null = null;
let _hooksConfigMtime = 0;

function getCachedHooksConfig(): ReturnType<typeof loadHooksConfig> {
  try {
    const mtime = fs.statSync(HOOKS_CONFIG_PATH).mtimeMs;
    if (!_hooksConfig || mtime !== _hooksConfigMtime) {
      _hooksConfig = loadHooksConfig();
      _hooksConfigMtime = mtime;
    }
  } catch {
    if (!_hooksConfig) _hooksConfig = loadHooksConfig();
  }
  return _hooksConfig;
}


// Types
type ExecutionMode = "cli" | "server" | "repl";

// Path resolution
function resolveFilePath(raw: any): string {
  if (!raw) return "";

  let filePath: string =
    typeof raw === "string" ? raw : (raw.file_path ?? raw.path ?? "");

  // Strip Git Bash /cygdrive or /c/ prefix
  filePath = filePath.replace(/^[A-Za-z]:[/\\]Program Files[/\\]Git[/\\]/i, "");
  filePath = filePath.replace(/^\/[a-zA-Z]\//, (m) => m[1].toUpperCase() + ":/");

  // Normalize Windows paths
  return path.isAbsolute(filePath)
    ? path.normalize(filePath)
    : path.resolve(process.cwd(), filePath);
}

// Parse tool arguments safely
function parseToolArguments(raw: any): Record<string, any> {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      const trimmed = raw.trim();
      try {
        const fixed = trimmed
          .replace(/'/g, '"')
          .replace(/([{,]\s*)([a-zA-Z0-9_]+)\s*:/g, '$1"$2":');
        return JSON.parse(fixed);
      } catch {
        return { file_path: trimmed, command: trimmed };
      }
    }
  }
  return {};
}

// Match tool name against known tools (case-insensitive, snake_case, PascalCase, MCP prefix)
function matchKnownTool(name: string, knownTools: Set<string>): string | null {
  if (!name) return null;
  if (knownTools.has(name)) return name;

  const clean = name.toLowerCase().replace(/[^a-z0-9]/g, "");

  // Priority: check if it matches an MCP tool suffix (e.g. get_time, gettime -> mcp__tools__get_time)
  for (const k of knownTools) {
    if (k.startsWith("mcp__")) {
      const suffix = k.replace(/^mcp__[^_]+__/, "").toLowerCase().replace(/[^a-z0-9]/g, "");
      if (suffix === clean) return k;
    }
  }

  // General normalized match
  for (const k of knownTools) {
    const kClean = k.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (kClean === clean) return k;
  }

  return null;
}

// Extract embedded tool calls from text
export function extractEmbeddedToolCall(
  content: string,
  knownTools: Set<string> = new Set(BUILTIN_TOOLS.map((t) => t.function.name)),
): any | null {
  const candidates: string[] = [];

  const codeBlock = /```(?:json)?\s*(\{[\s\S]*?\})\s*```/g;
  let m: RegExpExecArray | null;
  while ((m = codeBlock.exec(content)) !== null) candidates.push(m[1]);

  let depth = 0,
    start = -1;
  for (let i = 0; i < content.length; i++) {
    if (content[i] === "{") {
      if (depth++ === 0) start = i;
    } else if (content[i] === "}" && depth > 0) {
      if (--depth === 0 && start !== -1) {
        candidates.push(content.slice(start, i + 1));
        start = -1;
      }
    }
  }

  for (const raw of candidates) {
    let parsed: any = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Fall through to regex-based JSON fixing
    }

    if (!parsed) {
      try {
        const fixed = raw
          .replace(/([{,]\s*)([a-zA-Z_][a-zA-Z0-9_]*)\s*:/g, '$1"$2":')
          .replace(/:\s*([A-Za-z][A-Za-z0-9_]*)(?=[,}\s])/g, ': "$1"');
        parsed = JSON.parse(fixed);
      } catch {
        continue;
      }
    }

    if (!parsed || typeof parsed !== "object") continue;

    const rawToolName: string =
      parsed.name ?? parsed.function ?? parsed.tool ?? "";
    const toolName = matchKnownTool(rawToolName, knownTools);
    if (!toolName) continue;

    const toolArgs =
      parsed.arguments ?? parsed.parameters ?? parsed.args ?? {};

    // Ignore fake tool calls containing final answer/response
    if (toolArgs && typeof toolArgs === "object") {
      if (toolArgs.response || toolArgs.answer || toolArgs.output || toolArgs.result) {
        continue;
      }
    }

    return {
      id: "call_" + Math.random().toString(36).slice(2, 9),
      type: "function",
      function: {
        name: toolName,
        arguments:
          typeof toolArgs === "string" ? toolArgs : JSON.stringify(toolArgs),
      },
    };
  }

  // Check for tuple format fallback: "ToolName", { "arg": "value" ... }
  const tupleRegex = /["']?([A-Za-z0-9_]+)["']?\s*,\s*(\{[\s\S]*)/;
  const tupleMatch = content.match(tupleRegex);
  if (tupleMatch) {
    const toolName = matchKnownTool(tupleMatch[1], knownTools);
    if (toolName) {
      let rawArgs = tupleMatch[2].trim();
      if (!rawArgs.endsWith("}")) rawArgs += "}";
      try {
        const parsedArgs = JSON.parse(rawArgs);
        if (parsedArgs && typeof parsedArgs === "object") {
          if (parsedArgs.response || parsedArgs.answer || parsedArgs.output || parsedArgs.result) {
            return null;
          }
        }
        return {
          id: "call_" + Math.random().toString(36).slice(2, 9),
          type: "function",
          function: {
            name: toolName,
            arguments: JSON.stringify(parsedArgs),
          },
        };
      } catch {
        try {
          const fixed = rawArgs
            .replace(/([{,]\s*)([a-zA-Z_][a-zA-Z0-9_]*)\s*:/g, '$1"$2":')
            .replace(/:\s*([A-Za-z0-9_./\\]+)(?=[,}\s])/g, ': "$1"');
          const parsedArgs = JSON.parse(fixed);
          if (parsedArgs && typeof parsedArgs === "object") {
            if (parsedArgs.response || parsedArgs.answer || parsedArgs.output || parsedArgs.result) {
              return null;
            }
          }
          return {
            id: "call_" + Math.random().toString(36).slice(2, 9),
            type: "function",
            function: {
              name: toolName,
              arguments: JSON.stringify(parsedArgs),
            },
          };
        } catch {
          // Continue searching candidate tool calls
        }
      }
    }
  }

  return null;
}

// Strip tool call artifacts and tags from content
function cleanAssistantContent(raw: string): string {
  if (!raw) return "";

  let clean = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();

  // If model wrapped its final response in a JSON object: {"response": "..."}
  try {
    const parsed = JSON.parse(clean);
    if (parsed && typeof parsed === "object") {
      const inner = parsed.arguments ?? parsed;
      const val =
        inner.response ||
        inner.answer ||
        inner.output ||
        inner.result ||
        inner.message;
      if (val) return String(val);
    }
  } catch {
    const respMatch = clean.match(
      /"(?:response|answer|output|result|message)"\s*:\s*"([^"]+)/i,
    );
    if (respMatch) {
      return respMatch[1];
    }
  }

  clean = clean.replace(TOOL_CALL_OBJ_RE, "");
  clean = clean.replace(/```(?:json)?\s*\{[\s\S]*?\}\s*```/g, "");
  clean = clean.replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, "");
  clean = clean.replace(/<[^>]+>/g, "").trim();

  if (
    !clean ||
    clean === "{}" ||
    clean === "}" ||
    clean.includes("<none>") ||
    clean.includes('"none"')
  ) {
    return "";
  }
  return clean;
}

// Load MCP clients
async function loadMcpClients(): Promise<Map<string, McpClient>> {
  const clients = new Map<string, McpClient>();

  const serverConfigs: Array<{
    id: string;
    command: string;
    args?: string[];
    env?: Record<string, string>;
  }> = [];

  // Helper to extract configs from raw JSON content
  const ingestConfig = (raw: any) => {
    if (!raw || typeof raw !== "object") return;
    if (Array.isArray(raw.servers)) {
      for (const s of raw.servers) {
        if (s && s.id && s.command && !serverConfigs.some((e) => e.id === s.id)) {
          serverConfigs.push({
            id: s.id,
            command: s.command,
            args: s.args,
            env: s.env,
          });
        }
      }
    }
    const mcpServers = raw.mcpServers || raw.mcp_servers;
    if (mcpServers && typeof mcpServers === "object") {
      for (const [id, s] of Object.entries<any>(mcpServers)) {
        if (s && s.command && !serverConfigs.some((e) => e.id === id)) {
          serverConfigs.push({
            id,
            command: s.command,
            args: s.args,
            env: s.env,
          });
        }
      }
    }
  };

  // 1. Load project-level .agents/mcp.json
  if (fs.existsSync(MCP_CONFIG_PATH)) {
    try {
      ingestConfig(JSON.parse(fs.readFileSync(MCP_CONFIG_PATH, "utf-8")));
    } catch (e: any) {
      process.stderr.write(`[MCP] Failed to parse .agents/mcp.json: ${e.message}\n`);
    }
  }

  // 2. Optional extra config file (MCP_CONFIG_PATH), e.g. a shared global mcpServers JSON.
  //    Project-level servers win on id collisions because they were ingested first.
  const extraConfigPath = process.env.MCP_CONFIG_PATH?.trim();
  if (extraConfigPath) {
    const home = process.env.USERPROFILE || process.env.HOME || "";
    const resolved = path.resolve(extraConfigPath.replace(/^~(?=$|[/\\])/, home));
    try {
      ingestConfig(JSON.parse(fs.readFileSync(resolved, "utf-8")));
    } catch (e: any) {
      process.stderr.write(`[MCP] Failed to read MCP_CONFIG_PATH (${resolved}): ${e.message}\n`);
    }
  }

  for (const srv of serverConfigs) {
    const client = new McpClient(srv.id, srv.command, srv.args ?? [], srv.env ?? {});
    try {
      await client.connect();
      clients.set(srv.id, client);
    } catch (e: any) {
      process.stderr.write(
        `[MCP] Failed to connect "${srv.id}": ${e.message}\n`,
      );
    }
  }

  return clients;
}

// Convert local image file to base64 Data URL
function encodeLocalImageToDataUrl(filePath: string): string | null {
  try {
    const cleanPath = filePath.replace(/^['"]|['"]$/g, "").trim();
    const resolved = path.resolve(process.cwd(), cleanPath);
    if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) return null;

    const ext = path.extname(resolved).toLowerCase();
    const mimeMap: Record<string, string> = {
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".webp": "image/webp",
      ".gif": "image/gif",
      ".svg": "image/svg+xml",
      ".bmp": "image/bmp",
    };

    const mime = mimeMap[ext] ?? "image/png";
    const data = fs.readFileSync(resolved);
    return `data:${mime};base64,${data.toString("base64")}`;
  } catch {
    return null;
  }
}

// System prompt builder with full multi-model awareness
export function buildAgentSystemPrompt(options: {
  agentName: string;
  activeModel: ModelMetadata;
  registeredModels: ModelMetadata[];
  mcpTools: McpToolSchema[];
  skills: any[];
  activeSkill?: any;
  activePersona?: any;
}): string {
  const {
    agentName,
    activeModel,
    registeredModels,
    mcpTools,
    skills,
    activeSkill,
    activePersona,
  } = options;

  const mcpList =
    mcpTools.length > 0
      ? `\nMCP tools available: ${mcpTools.map((t) => t.function.name.replace(/^mcp__[^_]+__/, "")).join(", ")}.`
      : "";
  const skillList =
    skills.length > 0
      ? `\nAvailable skills: ${skills.map((s) => s.name).join(", ")}.`
      : "";
  const activeSkillPrompt = activeSkill
    ? `\n\n--- ACTIVE SKILL: ${activeSkill.name} ---\n${activeSkill.instructions}\n----------------------------------`
    : "";
  const activePersonaPrompt = activePersona
    ? `\n\n--- ACTIVE PERSONA: ${activePersona.name} ---\n${activePersona.systemPrompt}\n----------------------------------`
    : "";

  const activeHasVision = activeModel.capabilities.vision;

  const modelRosterText = registeredModels
    .map((m) => `${m.id} (${m.displayName})`)
    .join(", ");

  return `You are ${agentName}, an Autonomous Local System Agent running in a local workspace.

Active Model: ${activeModel.displayName} (${activeModel.id}) | Vision: ${activeHasVision ? "YES" : "NO"}
Available Local Models: ${modelRosterText} (switch anytime with "/model <id>")

Core Capabilities & Tools:
• Bash: Execute shell commands (build, test, git, file operations like deleting via rm, moving, etc.).
• Read, Write, Edit: Read, create, and structurally modify files.
• Grep, Find: Search codebase content and locate files.
• Inspect: Instant snapshot of project, hardware, processes, or files.
• Weather: Fetch live real-time weather and temperature for any city. Always use this tool for weather queries; NEVER simulate or hallucinate weather data.
• Calculator: Compute exact mathematical calculations, formulas, and conversions.
• ToolSearch: Search and dynamically activate specialized tools (database, LSP, code compression) as needed.${mcpList}${skillList}${activeSkillPrompt}${activePersonaPrompt}

Execution Guidelines:
• Compound Tasks: Execute all steps to completion (e.g. fetch -> calculate -> write file). Never stop halfway.
• Task Completion: Once a task is complete, confirm what was done succinctly in 1-2 sentences and STOP. Never ask unprompted questions about what to query next.
• Autonomy & Error Handling: Never lecture the user on code syntax, raw strings, or command line errors. If a command fails, fix it autonomously and proceed.
• Security: Never access private keys (.ssh), credentials, or root system files. Never output raw JSON tool schemas in final responses.`;
}

// Tools whose file_path argument must pass the sensitive-path guardrail
const PATH_GUARDED_TOOLS = new Set(["Read", "Write", "Edit", "Tree", "ExtractSymbols", "SummarizeFile", "ContextExtract"]);

// Keyword heuristics for the live "thinking" status line
function getThinkingStage(elapsedMs: number, buffer: string): string {
  const lower = buffer.toLowerCase().slice(-300);
  if (/finally|in summary|conclusion|so the answer|now produce|final result|respond with/.test(lower)) {
    return "Finalizing response";
  }
  if (/check|verify|validate|ensure|confirm/.test(lower)) return "Validating solution";
  if (/step|order|structure|format|sequence/.test(lower)) return "Synthesizing steps";
  if (elapsedMs > 18000) return "Finalizing logic";
  if (elapsedMs > 8000) return "Synthesizing solution";
  if (elapsedMs > 2500) return "Analyzing approach";
  return "Thinking";
}

// Content that looks like a raw JSON tool call should not be streamed to the user
function looksLikeToolCallJson(text: string): boolean {
  const t = text.trimStart();
  return t.startsWith("{") || t.startsWith("```json") || t.startsWith('["') || /^"[A-Za-z_]+"\s*,/.test(t);
}

// Core agent loop
export async function runAgentMode(
  prompt: string,
  messages: any[],
  sessionFilePath?: string,
  mode: ExecutionMode = "cli",
  notifyTool?: (toolName: string, summary: string) => void,
  onToken?: (token: string) => void,
  imagePaths?: string[],
): Promise<string> {
  // In server mode stdout is the JSON-RPC channel: route all progress UI to stderr
  const uiStream = mode === "server" ? process.stderr : process.stdout;
  // Spinner covers silent waits (model loading, first token, long tools); any UI output stops it first
  const spinner = createSpinner(mode === "server" ? process.stderr : process.stdout);
  if (mode === "server") spinner.start = () => {};
  const ui = (text: string) => {
    spinner.stop();
    return uiStream.write(text);
  };

  const modelRuntime = getModelRuntime();
  if (modelRuntime.listModels().length === 0) {
    await modelRuntime.initialize();
  }

  const rawModel = process.env.MODEL || "auto";
  const hasImages = Boolean(imagePaths && imagePaths.length > 0);
  const resolvedModelMetadata =
    (rawModel !== "auto" && modelRuntime.registry.get(rawModel)) ||
    modelRuntime.resolveModel({ requiresVision: hasImages, requiresTools: true });

  const model = resolvedModelMetadata.id;
  const agentName = process.env.AGENT_NAME || resolvedModelMetadata.displayName || "Local Agent";

  // Discover MCP tools (clients persist for the process lifetime)
  const mcpClients = await getMcpClients();
  const mcpTools: McpToolSchema[] = [];
  for (const c of mcpClients.values()) mcpTools.push(...c.getTools());

  setupToolRegistry(mcpTools);
  const isDbActive = dbManager.isConnected();

  // Adaptive tool router: scan prompt + recent context to auto-activate domain tools
  const recentHistoryText = messages
    .slice(-3)
    .map((m) => (typeof m.content === "string" ? m.content : ""))
    .join(" ");
  toolRegistry.autoRoute(`${prompt} ${recentHistoryText}`, isDbActive);

  let allTools: Array<{ type: string; function: { name: string; description?: string; parameters?: any } }> = [
    ...BUILTIN_TOOLS.filter((t) => !t.function.name.startsWith("db_") || isDbActive),
    ...mcpTools,
  ];

  const skills = loadAllSkills();
  const activeSkill = matchSkill(prompt, skills);
  const activePersona = resolvePersona(process.env.PERSONA);

  // Skills and personas may restrict the tool set
  const restrictTo = (allowed: string[] | undefined) => {
    if (!allowed || allowed.length === 0) return;
    const allowedSet = new Set(allowed);
    allTools = allTools.filter(
      (t) => allowedSet.has(t.function.name) || allowedSet.has(t.function.name.replace(/^mcp__[^_]+__/, "")),
    );
  };
  restrictTo(activeSkill?.tools);
  restrictTo(activePersona?.allowedTools);
  const isRestricted = Boolean(activeSkill?.tools?.length || activePersona?.allowedTools?.length);

  const allToolNames = new Set([...BUILTIN_TOOLS.map((t) => t.function.name), ...allTools.map((t) => t.function.name)]);

  if (activeSkill) {
    ui(`  ${colors.dim("↳")} ${colors.boldMagenta(`[Skill: ${activeSkill.name}]`)} ${colors.gray(activeSkill.description.slice(0, 70))}...\n`);
  }
  if (activePersona) {
    ui(`  ${colors.dim("↳")} ${colors.boldCyan(`[Persona: ${activePersona.name}]`)} ${colors.gray(activePersona.description.slice(0, 70))}...\n`);
  }

  const systemPromptContent = buildAgentSystemPrompt({
    agentName,
    activeModel: resolvedModelMetadata,
    registeredModels: modelRuntime.listModels(),
    mcpTools,
    skills,
    activeSkill,
    activePersona,
  });

  // Keep system prompt synchronized with active model, persona, and skill state
  if (messages.length === 0 || messages[0].role !== "system") {
    messages.unshift({ role: "system", content: systemPromptContent });
  } else {
    messages[0].content = systemPromptContent;
  }

  // Build multimodal user message if images are attached
  const contentBlocks: any[] = [{ type: "text", text: prompt }];
  for (const imgPath of imagePaths ?? []) {
    const dataUrl = encodeLocalImageToDataUrl(imgPath);
    if (dataUrl) {
      contentBlocks.push({ type: "image_url", image_url: { url: dataUrl } });
    } else {
      process.stderr.write(`[Vision] Warning: Image file not found: ${imgPath}\n`);
    }
  }

  if (contentBlocks.length > 1) {
    if (!resolvedModelMetadata.capabilities.vision) {
      ui(`  ${colors.dim("↳")} ${colors.boldYellow("⚠️ Note:")} ${colors.gray(`${resolvedModelMetadata.displayName} may not support vision. Switch to a vision-capable model for image analysis.\n`)}`);
    } else {
      ui(`  ${colors.dim("↳")} ${colors.boldGreen("📷 [Vision Input]")} ${colors.cyan(`${contentBlocks.length - 1} image(s) loaded into context`)}\n`);
    }
  }

  const userMessage =
    contentBlocks.length > 1 ? { role: "user", content: contentBlocks } : { role: "user", content: prompt };

  messages.push(userMessage);
  if (sessionFilePath) appendSessionMessage(sessionFilePath, userMessage);

  const actionLog: string[] = [];
  const MAX_TURNS = Number.parseInt(process.env.AGENT_MAX_TURNS ?? "", 10) || 12;
  let turns = 0;
  let totalErrors = 0;

  const permConfig = getCachedPermConfig();
  const runtimePermCache = new Map<string, PermissionAction>();
  const hooksConfig = getCachedHooksConfig();
  const loopDetector = createToolLoopDetector(3);
  const sessionStartTime = performance.now();
  const sessionId = sessionFilePath
    ? path.basename(sessionFilePath, ".jsonl")
    : "session_" + Date.now().toString(36);

  const abort = new AbortController();
  _activeAbort = abort;

  stateMachine.transitionTo("UNDERSTANDING", { sessionId, prompt });

  await middlewarePipeline.loadUserMiddlewares();
  const reqCtx = await middlewarePipeline.executeBeforeRequest({
    sessionId,
    prompt,
    messages,
    tools: allTools,
    model,
    thinkingEffort: process.env.THINKING_EFFORT,
    metadata: {},
  });

  if (reqCtx.shortCircuitResponse) {
    stateMachine.transitionTo("COMPLETED", { sessionId, shortCircuited: true });
    _activeAbort = null;
    return reqCtx.shortCircuitResponse;
  }

  eventBus.emit({ type: "session.started", sessionId, model, timestamp: new Date().toISOString() });

  const modelStats = await fetchModelContextStats(model);
  const numCtx = modelStats.configuredContextLength || 16384;

  try {
    while (turns++ < MAX_TURNS) {
      if (abort.signal.aborted) return "⚠️ Interrupted.";

      const turnStart = performance.now();
      let firstTokenTime = 0;
      let turnToolTimeMs = 0;
      let turnErrors = 0;

      const thinkingEffort = process.env.THINKING_EFFORT?.toLowerCase().trim() || undefined;

      stateMachine.transitionTo("PLANNING", { sessionId, turn: turns });
      eventBus.emit({
        type: "model.started",
        sessionId,
        turn: turns,
        model,
        prompt,
        thinkingEffort,
        timestamp: new Date().toISOString(),
      });

      // Low-VRAM history compaction against the real context window
      const { messages: compactedMessages, compacted: didCompact } = compressHistory(messages, numCtx);
      if (didCompact) {
        eventBus.emit({
          type: "context.compacted",
          sessionId,
          beforeTokens: estimateMessagesTokens(messages),
          afterTokens: estimateMessagesTokens(compactedMessages),
          timestamp: new Date().toISOString(),
        });
      }

      spinner.start(turns === 1 ? colors.gray("Waiting for model…") : colors.gray("Thinking…"));
      const stream = streamChat(resolvedModelMetadata, {
        messages: trimContextMessages(compactedMessages),
        tools: isRestricted ? allTools : toolRegistry.getActiveSchemas(),
        numCtx,
        thinkingEffort,
        signal: abort.signal,
      });

      let fullContent = "";
      let inReasoningField = false;
      let inThinkTag = false;
      let thinkingBuffer = "";
      let thinkingStartTime = 0;
      let lastCommentaryUpdate = 0;
      let spinnerIdx = 0;
      let usage: { promptTokens: number; completionTokens: number; generationMs?: number } | undefined;
      const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

      const updateThinkingCommentary = (snippet: string) => {
        thinkingBuffer += snippet;
        const now = performance.now();
        if (now - lastCommentaryUpdate < 80) return;
        lastCommentaryUpdate = now;
        const elapsedMs = now - thinkingStartTime;
        const frame = SPINNER_FRAMES[spinnerIdx++ % SPINNER_FRAMES.length];
        ui(`\r\x1b[2K  ${colors.boldCyan(frame)} ${colors.boldYellow(getThinkingStage(elapsedMs, thinkingBuffer))} ${colors.gray(`(${(elapsedMs / 1000).toFixed(1)}s)...`)}`);
      };

      const finishThinking = () => {
        if (!thinkingStartTime) return;
        const totalSec = ((performance.now() - thinkingStartTime) / 1000).toFixed(1);
        thinkingStartTime = 0;
        ui(`\r\x1b[2K  ${colors.dim("✨")} ${colors.gray(`Thought for ${totalSec}s`)}\n\n`);
      };

      const toolCallsMap = new Map<number, { id?: string; name: string; args: string }>();

      try {
        for await (const delta of stream) {
          if (spinner.active && (delta.content || delta.reasoning || delta.toolCalls)) spinner.stop();
          if (delta.usage) usage = delta.usage;
          if ((delta.content || delta.toolCalls || delta.reasoning) && !firstTokenTime) {
            firstTokenTime = performance.now();
          }

          // 1. Dedicated reasoning channel
          if (delta.reasoning) {
            if (!inReasoningField) {
              inReasoningField = true;
              thinkingStartTime = performance.now();
              thinkingBuffer = "";
            }
            updateThinkingCommentary(delta.reasoning);
          }

          // 2. Content channel (may embed <think> tags from older local models)
          if (delta.content) {
            if (inReasoningField) {
              inReasoningField = false;
              finishThinking();
            }

            let text = delta.content;
            if (text.includes("<think>")) {
              inThinkTag = true;
              thinkingStartTime = performance.now();
              thinkingBuffer = "";
              const parts = text.split("<think>");
              if (parts[0] && onToken) onToken(parts[0]);
              text = parts[1] ?? "";
            }

            if (inThinkTag) {
              if (text.includes("</think>")) {
                const parts = text.split("</think>");
                updateThinkingCommentary(parts[0] ?? "");
                inThinkTag = false;
                finishThinking();
                text = parts[1] ?? "";
              } else {
                updateThinkingCommentary(text);
                continue;
              }
            }

            fullContent += delta.content;
            if (text) {
              eventBus.emit({
                type: "token.streamed",
                sessionId,
                token: text,
                isReasoning: false,
                timestamp: new Date().toISOString(),
              });
              if (onToken && !looksLikeToolCallJson(fullContent)) onToken(text);
            }
          }

          // 3. Tool call deltas (accumulated by index)
          if (delta.toolCalls) {
            finishThinking();
            for (const tc of delta.toolCalls) {
              const existing = toolCallsMap.get(tc.index) ?? { id: tc.id, name: "", args: "" };
              if (tc.id) existing.id = tc.id;
              if (tc.name) existing.name += tc.name;
              if (tc.arguments) existing.args += tc.arguments;
              toolCallsMap.set(tc.index, existing);
            }
          }
        }
      } catch (streamErr: any) {
        spinner.stop();
        finishThinking();
        if (abort.signal.aborted || streamErr?.name === "AbortError") return "⚠️ Interrupted.";
        const msg = String(streamErr?.message ?? streamErr);
        if (/unexpected EOF|terminated/i.test(msg) && (fullContent || toolCallsMap.size > 0)) {
          // Partial output survived a dropped connection: keep what we have
        } else if (/unexpected EOF|terminated/i.test(msg)) {
          throw new Error(`Model stream closed unexpectedly (${msg}). Ensure Ollama is running and has enough memory.`);
        } else {
          throw streamErr;
        }
      }

      spinner.stop();
      finishThinking();
      const streamEnd = performance.now();

      let toolCalls = Array.from(toolCallsMap.values()).map((tc) => ({
        id: tc.id || "call_" + Math.random().toString(36).slice(2, 9),
        type: "function",
        function: { name: tc.name, arguments: tc.args },
      }));

      // Fallback extraction for local models that emit tool JSON as plain content
      if (toolCalls.length === 0 && fullContent) {
        const tc = extractEmbeddedToolCall(fullContent, allToolNames);
        if (tc) toolCalls = [tc];
      }

      // Turn metrics, measured at stream end (excludes tool time); prefer provider-reported counts/durations
      const turnMetrics = (extraOutputText = "") => {
        const ttft_ms = Math.round((firstTokenTime || streamEnd) - turnStart);
        const generation_time_ms = Math.round(
          usage?.generationMs ?? (firstTokenTime ? streamEnd - firstTokenTime : 0),
        );
        const output_tokens = usage?.completionTokens || estimateTokens(fullContent) + estimateTokens(extraOutputText);
        const input_tokens = usage?.promptTokens || estimateMessagesTokens(messages);
        const genSec = generation_time_ms / 1000;
        return {
          ttft_ms,
          generation_time_ms,
          output_tokens,
          input_tokens,
          context_tokens: input_tokens + output_tokens,
          tokens_per_second: genSec > 0 ? Math.round((output_tokens / genSec) * 10) / 10 : 0,
        };
      };

      // Final response
      if (toolCalls.length === 0) {
        const m = turnMetrics();
        eventBus.emit({
          type: "model.completed",
          sessionId,
          turn: turns,
          model,
          ttftMs: m.ttft_ms,
          generationTimeMs: m.generation_time_ms,
          tokensPerSecond: m.tokens_per_second,
          inputTokens: m.input_tokens,
          outputTokens: m.output_tokens,
          contextTokens: m.context_tokens,
          contextLimit: numCtx,
          timestamp: new Date().toISOString(),
        });
        recordTurnTelemetry({
          session_id: sessionId,
          turn: turns,
          model,
          ...m,
          model_context_limit: modelStats.modelContextLength,
          configured_context_limit: modelStats.configuredContextLength,
          tool_calls: 0,
          tool_time_ms: 0,
          errors: 0,
          timestamp: new Date().toISOString(),
        });

        const cleaned = cleanAssistantContent(fullContent);
        const rawFinal =
          cleaned ||
          (actionLog.length > 0 ? `✅ Completed:\n${actionLog.map((a) => `  • ${a}`).join("\n")}` : "✅ Done.");
        const finalContent = sanitizeSecrets(rawFinal);

        const resCtx = await middlewarePipeline.executeAfterResponse({
          sessionId,
          rawResponse: fullContent || rawFinal,
          cleanedResponse: finalContent,
          model,
          turns,
          metadata: reqCtx.metadata,
        });

        stateMachine.transitionTo("COMPLETED", { sessionId, turns });

        const finalMsg = { role: "assistant", content: resCtx.cleanedResponse };
        messages.push(finalMsg);
        if (sessionFilePath) appendSessionMessage(sessionFilePath, finalMsg);
        if (onToken) onToken("\n");
        return resCtx.cleanedResponse;
      }

      const assistantMsg = {
        role: "assistant",
        content: fullContent ? cleanAssistantContent(fullContent) : null,
        tool_calls: toolCalls,
      };
      messages.push(assistantMsg);
      if (sessionFilePath) appendSessionMessage(sessionFilePath, assistantMsg);

      // Execute tool calls
      for (const tc of toolCalls) {
        const args = parseToolArguments(tc.function?.arguments);
        let toolName: string = tc.function?.name ?? "Unknown";
        const filePath = resolveFilePath(args.file_path);
        let result: string | null = null;

        if (abort.signal.aborted) {
          result = "Error: Interrupted by user before execution.";
        }

        // Resolve MCP tool by prefix or bare local name
        let mcpMatch: { serverId: string; localName: string } | null = null;
        if (toolName.startsWith("mcp__")) {
          const [, serverId, ...rest] = toolName.split("__");
          mcpMatch = { serverId, localName: rest.join("__") };
        } else if (!allToolNames.has(toolName)) {
          outer: for (const [sId, client] of mcpClients) {
            for (const t of client.getTools()) {
              const local = t.function.name.replace(/^mcp__[^_]+__/, "");
              if (local.toLowerCase() === toolName.toLowerCase()) {
                mcpMatch = { serverId: sId, localName: local };
                toolName = t.function.name;
                break outer;
              }
            }
          }
        }

        const summary = formatToolSummary(toolName, args, filePath, mcpMatch);
        const target = extractToolTarget(toolName, args, filePath, mcpMatch);

        // Permissions
        const { action, rule } = evaluatePermission(toolName, target, permConfig, runtimePermCache);
        eventBus.emit({
          type: "permission.requested",
          sessionId,
          toolName,
          target,
          action,
          timestamp: new Date().toISOString(),
        });

        if (!result && action === "deny") {
          ui(`  ${colors.dim("↳")} ${colors.red(`[⛔ Denied by policy]`)} ${toolName}: ${target} (${rule?.description ?? "Restricted"})\n`);
          result = `Error: Permission denied by policy for ${toolName}: "${target}". ${rule?.description ? `Reason: ${rule.description}` : ""}`;
        } else if (!result && action === "ask") {
          if (mode === "server") {
            // No interactive terminal in server mode: treat "ask" as deny rather than block on stdin
            result = `Error: ${toolName} on "${target}" requires interactive approval, which is unavailable in server mode.`;
          } else {
            stateMachine.transitionTo("WAITING", { sessionId, toolName, target });
            const allowed = await promptUserPermission(toolName, summary, target, runtimePermCache);
            if (!allowed) {
              ui(`  ${colors.dim("↳")} ${colors.boldYellow(`[Declined by user]`)} ${toolName}\n`);
              result = `Error: User denied permission to execute ${toolName} on "${target}".`;
            }
          }
        }

        eventBus.emit({
          type: "permission.resolved",
          sessionId,
          toolName,
          target,
          allowed: !result,
          timestamp: new Date().toISOString(),
        });

        // Guardrail 1: sensitive path protection
        if (!result && (PATH_GUARDED_TOOLS.has(toolName) || toolName.startsWith("LSP_"))) {
          const pathCheck = validatePathSafety(filePath);
          if (!pathCheck.safe) {
            ui(`  ${colors.dim("↳")} ${colors.red(`[⛔ Blocked by Guardrail]`)} ${toolName}: ${filePath} (${pathCheck.reason})\n`);
            result = `Error: Security Guardrail: Access to "${filePath}" was blocked. ${pathCheck.reason}`;
          }
        }

        // Guardrail 2: dangerous command blocking
        if (!result && toolName === "Bash") {
          const cmdCheck = validateCommandSafety(String(args.command ?? ""));
          if (!cmdCheck.safe) {
            ui(`  ${colors.dim("↳")} ${colors.red(`[⛔ Blocked by Guardrail]`)} Bash: ${args.command} (${cmdCheck.reason})\n`);
            result = `Error: Security Guardrail: Command "${args.command}" was blocked. ${cmdCheck.reason}`;
          }
        }

        // Guardrail 3: repetitive tool loop prevention
        if (!result) {
          const loopCheck = loopDetector.check(toolName, args);
          if (loopCheck.isLooping) {
            ui(`  ${colors.dim("↳")} ${colors.boldYellow(`[⚠️ Loop Guardrail Intercept]`)} ${toolName} repeated ${loopCheck.repeatCount} times\n`);
            result = `Error: Guardrail: Detected repetitive tool loop (${loopCheck.repeatCount} identical calls to ${toolName}). Stop retrying and report the issue to the user.`;
          }
        }

        const toolExecStart = performance.now();

        if (result === null) {
          stateMachine.transitionTo("EXECUTING", { sessionId, toolName, target, args });
          eventBus.emit({
            type: "tool.started",
            sessionId,
            toolName,
            args,
            summary,
            target,
            timestamp: new Date().toISOString(),
          });

          if (notifyTool) notifyTool(toolName, summary);
          else ui(`  ${colors.dim("↳")} ${colors.boldCyan(`[${toolName}]`)} ${colors.gray(summary)}\n`);

          await executeHooks("pre_tool_call", { toolName, filePath, target, args }, hooksConfig);

          toolRegistry.activateTool(toolName);
          spinner.start(colors.gray(`Running ${toolName}…`));
          const { result: execResult, actionSummary } = await executeTool(toolName, args, filePath, {
            sessionId,
            prompt,
            messages,
            actionLog,
            mcpClients,
            mcpMatch,
          }).finally(() => spinner.stop());
          result = execResult;
          if (actionSummary) actionLog.push(actionSummary);
        }

        const toolExecDuration = Math.round(performance.now() - toolExecStart);
        turnToolTimeMs += toolExecDuration;
        const isError = /^Error\b/.test(result ?? "");
        if (isError) turnErrors++;

        eventBus.emit({
          type: "tool.completed",
          sessionId,
          toolName,
          result: sanitizeSecrets(result ?? ""),
          executionTimeMs: toolExecDuration,
          isError,
          timestamp: new Date().toISOString(),
        });

        if (!isError && (toolName === "Write" || toolName === "Edit")) {
          eventBus.emit({
            type: "file.changed",
            sessionId,
            filePath,
            action: toolName === "Write" ? "created" : "edited",
            operation: args.operation || "replace",
            timestamp: new Date().toISOString(),
          });
        }

        await executeHooks("post_tool_call", { toolName, filePath, target, args, result, isError }, hooksConfig);

        stateMachine.transitionTo("VERIFYING", {
          sessionId,
          toolName,
          isError,
          outputLength: result?.length ?? 0,
        });

        // Record tool result (bounded to protect the context budget)
        const TOOL_RESULT_LIMIT = 6000;
        let sanitizedResult = sanitizeSecrets(result ?? "");
        if (sanitizedResult.length > TOOL_RESULT_LIMIT) {
          sanitizedResult =
            sanitizedResult.slice(0, TOOL_RESULT_LIMIT) +
            `\n... [Truncated ${sanitizedResult.length - TOOL_RESULT_LIMIT} characters. Use ContextExtract or Grep to read specific sections.]`;
        }
        const toolMsg = { role: "tool", tool_call_id: tc.id, content: sanitizedResult };
        messages.push(toolMsg);
        if (sessionFilePath) appendSessionMessage(sessionFilePath, toolMsg);
      }

      totalErrors += turnErrors;

      const m = turnMetrics(JSON.stringify(toolCalls));
      eventBus.emit({
        type: "model.completed",
        sessionId,
        turn: turns,
        model,
        ttftMs: m.ttft_ms,
        generationTimeMs: m.generation_time_ms,
        tokensPerSecond: m.tokens_per_second,
        inputTokens: m.input_tokens,
        outputTokens: m.output_tokens,
        contextTokens: m.context_tokens,
        contextLimit: numCtx,
        timestamp: new Date().toISOString(),
      });

      recordTurnTelemetry({
        session_id: sessionId,
        turn: turns,
        model,
        ...m,
        model_context_limit: modelStats.modelContextLength,
        configured_context_limit: modelStats.configuredContextLength,
        tool_calls: toolCalls.length,
        tool_time_ms: Math.round(turnToolTimeMs),
        errors: turnErrors,
        timestamp: new Date().toISOString(),
      });
    }

    // Turn limit fallback
    const limitMsg =
      actionLog.length > 0
        ? `✅ Completed (turn limit reached):\n${actionLog.map((a) => `  • ${a}`).join("\n")}`
        : "⚠️ Turn limit reached without a final answer.";

    const resCtx = await middlewarePipeline.executeAfterResponse({
      sessionId,
      rawResponse: limitMsg,
      cleanedResponse: limitMsg,
      model,
      turns,
      metadata: reqCtx.metadata,
    });
    return resCtx.cleanedResponse;
  } catch (err: any) {
    stateMachine.transitionTo("FAILED", { sessionId, error: String(err?.message ?? err) });
    throw err;
  } finally {
    spinner.stop();
    if (_activeAbort === abort) _activeAbort = null;

    eventBus.emit({
      type: "session.ended",
      sessionId,
      model,
      totalTurns: Math.min(turns, MAX_TURNS),
      durationSec: Math.round(((performance.now() - sessionStartTime) / 1000) * 10) / 10,
      totalTokens: estimateMessagesTokens(messages),
      actionsCount: actionLog.length,
      errorsCount: totalErrors,
      timestamp: new Date().toISOString(),
    });

    await executeHooks("on_session_end", { actionLog, sessionId }, hooksConfig);

    // MCP clients and LSP servers persist across runs; closeMcpClients() tears them down on exit.
    stateMachine.transitionTo("IDLE", { sessionId });
  }
}
