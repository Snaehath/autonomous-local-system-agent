import fs from "node:fs";
import path from "node:path";
import * as readline from "node:readline";
import { runAgentMode, closeMcpClients, abortActiveRun } from "./agent.ts";
import {
  createNewSessionPath,
  getSessionFileByID,
  getLatestSessionFile,
  listAllSessions,
  loadSessionMessages,
  rewriteSessionFile,
} from "./session.ts";
import { loadAllSkills } from "./skills.ts";
import { loadPermissionConfig } from "./permissions.ts";
import { loadHooksConfig } from "./hooks.ts";
import { loadAllCommands, expandCommandTemplate } from "./commands.ts";
import { aggregateSessionTelemetry, formatTelemetryBox } from "./telemetry.ts";
import { createMarkdownStreamer, renderTerminalMarkdown } from "./markdown.ts";
import { renderEntropyReport } from "./entropy.ts";
import { middlewarePipeline } from "./middleware.ts";
import { evaluatorEngine } from "./evaluators.ts";
import { dbManager } from "./connectors/db-manager.ts";
import { eventBus } from "./events.ts";
import { loadAllPersonas, resolvePersona } from "./personas.ts";
import { colors, formatDurationShort, padEndVisible, suggest, termWidth } from "./ui.ts";
import { defaultCommandRegistry, type CommandContext } from "../src/cli/commands/index.ts";
import { getModelRuntime } from "../src/runtime/model-runtime.ts";
import type { ModelMetadata } from "../src/models/types.ts";

export { colors };

// ── Command catalog: single source for /help, Tab completion and "did you mean" ──

type CommandSpec = { name: string; aliases?: string[]; args?: string; desc: string; group: string };

const COMMANDS: CommandSpec[] = [
  { group: "Conversation", name: "/clear", aliases: ["/new"], desc: "Start a fresh session and clear the screen" },
  { group: "Conversation", name: "/compact", desc: "Summarize the conversation to free context" },
  { group: "Conversation", name: "/history", desc: "Show recent messages" },
  { group: "Conversation", name: "/sessions", aliases: ["/list"], desc: "List saved sessions" },
  { group: "Conversation", name: "/resume", args: "<id>", desc: "Resume a saved session (Tab completes ids)" },
  { group: "Conversation", name: "/paste", desc: 'Multi-line input; finish with """ or /end' },
  { group: "Conversation", name: "/image", aliases: ["/img"], args: "<path> [question]", desc: "Ask about an image (vision model)" },
  { group: "Conversation", name: "/instruct", aliases: ["/instruction", "/load"], args: "<file>", desc: "Run a prompt from a file" },

  { group: "Model", name: "/model", aliases: ["/switch-model"], args: "[alias|auto|status|why]", desc: "Show, switch or explain the active model" },
  { group: "Model", name: "/models", aliases: ["/list-models"], args: "[--refresh]", desc: "List installed models and capabilities" },
  { group: "Model", name: "/thinking", args: "[off|low|medium|high|default]", desc: "Set reasoning effort for thinking models" },
  { group: "Model", name: "/persona", aliases: ["/role"], args: "[name|off]", desc: "Switch the agent's role" },

  { group: "Tools & data", name: "/tools", aliases: ["/tools-available"], args: "[category]", desc: "Tool catalog and what's active" },
  { group: "Tools & data", name: "/db", aliases: ["/database"], args: "[subcommand]", desc: "Database: connect, tables, schema, use…" },
  { group: "Tools & data", name: "/skills", desc: "List skills" },
  { group: "Tools & data", name: "/permissions", desc: "Show permission rules" },
  { group: "Tools & data", name: "/hooks", desc: "Show lifecycle hooks" },
  { group: "Tools & data", name: "/middleware", desc: "Show request/response middleware" },

  { group: "Insights", name: "/stats", aliases: ["/telemetry"], desc: "Speed, tokens and context use" },
  { group: "Insights", name: "/state", aliases: ["/lifecycle"], desc: "Agent state machine history" },
  { group: "Insights", name: "/eval", aliases: ["/judge"], desc: "Score the last answer" },
  { group: "Insights", name: "/entropy", aliases: ["/gc", "/dead-code"], desc: "Find dead code and unused dependencies" },

  { group: "Session", name: "/help", args: "[command]", desc: "Show commands, or details for one" },
  { group: "Session", name: "/exit", aliases: ["/quit"], desc: "Exit (or press Ctrl-C twice / Ctrl-D)" },
];

const DB_SUBCOMMANDS = [
  "status", "connect", "test", "tables", "schema", "preview", "relationships",
  "search", "explain", "save", "use", "profiles", "disconnect",
];
const TOOL_CATEGORIES = ["filesystem", "terminal", "introspection", "navigation", "web", "database", "mcp", "compression", "analysis", "utility"];
const THINKING_LEVELS = ["off", "low", "medium", "high"];

const HISTORY_FILE = path.resolve(process.cwd(), ".agents", "repl_history");
const HISTORY_LIMIT = 500;
const EXIT = Symbol("exit");

// ── Persistent input history (newest first, as readline expects) ──

function loadInputHistory(): string[] {
  try {
    return fs.readFileSync(HISTORY_FILE, "utf-8").split("\n").filter(Boolean).slice(-HISTORY_LIMIT).reverse();
  } catch {
    return [];
  }
}

function appendInputHistory(entry: string): void {
  try {
    fs.mkdirSync(path.dirname(HISTORY_FILE), { recursive: true });
    // One line per entry; multi-line prompts are stored on a single line
    fs.appendFileSync(HISTORY_FILE, entry.replace(/\r?\n/g, " ⏎ ") + "\n");
  } catch {
    // History is a convenience; never fail the REPL over it
  }
}

// ── Tab completion ──

function completePath(partial: string): string[] {
  const dirPart = partial.includes("/") || partial.includes("\\") ? partial.replace(/[^/\\]*$/, "") : "";
  const base = partial.slice(dirPart.length).toLowerCase();
  try {
    return fs
      .readdirSync(path.resolve(process.cwd(), dirPart || "."), { withFileTypes: true })
      .filter((e) => e.name.toLowerCase().startsWith(base) && (base.startsWith(".") || !e.name.startsWith(".")))
      .slice(0, 200)
      .map((e) => dirPart + e.name + (e.isDirectory() ? "/" : ""));
  } catch {
    return [];
  }
}

function argCandidates(cmd: string): string[] | "path" {
  switch (cmd) {
    case "/model":
    case "/switch-model": {
      const models = getModelRuntime().listModels();
      return ["auto", "status", "why", ...new Set(models.flatMap((m) => [m.id, ...m.aliases]))];
    }
    case "/persona":
    case "/role":
      return ["off", ...loadAllPersonas().map((p) => p.id)];
    case "/resume":
      return listAllSessions().map((s) => s.id);
    case "/thinking":
      return THINKING_LEVELS;
    case "/db":
    case "/database":
      return DB_SUBCOMMANDS;
    case "/tools":
      return TOOL_CATEGORIES;
    case "/models":
      return ["--refresh"];
    case "/help":
      return COMMANDS.map((c) => c.name.slice(1));
    case "/image":
    case "/img":
    case "/instruct":
    case "/instruction":
    case "/load":
      return "path";
    default:
      return [];
  }
}

// ── Helpers ──

function shortModelName(m: ModelMetadata): string {
  const simple = m.id.split(":")[0].split("/").pop() ?? m.id;
  return simple.length <= 18 ? simple : simple.slice(0, 17) + "…";
}

function capabilityBadges(m: ModelMetadata): string {
  const caps = [m.capabilities.tools && "tools", m.capabilities.vision && "vision", m.capabilities.thinking && "thinking"].filter(Boolean);
  return caps.join(" · ");
}

function formatTokens(n: number): string {
  return n >= 1000 ? `${Math.round(n / 1024)}k` : String(n);
}

function messagePreview(m: any, max = 200): string {
  const raw =
    typeof m.content === "string"
      ? m.content
      : Array.isArray(m.content)
        ? (m.content.find((b: any) => b.type === "text")?.text ?? "[image]")
        : "[tool calls]";
  const flat = raw.replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max) + "…" : flat;
}

// ── REPL ──

export async function runReplMode(options: { isContinue?: boolean; resumeId?: string }) {
  let currentSessionFile: string;
  let history: any[] = [];
  let resumedNote = "";
  const customCommands = loadAllCommands();
  const inputHistory = loadInputHistory();
  const runtime = getModelRuntime();

  if (options.resumeId) {
    const target = getSessionFileByID(options.resumeId);
    if (target) {
      currentSessionFile = target;
      history = loadSessionMessages(target);
      resumedNote = `resumed · ${history.length} messages`;
    } else {
      currentSessionFile = createNewSessionPath();
      resumedNote = colors.yellow(`session "${options.resumeId}" not found, started a new one`);
    }
  } else if (options.isContinue) {
    const latest = getLatestSessionFile();
    currentSessionFile = latest ?? createNewSessionPath();
    history = latest ? loadSessionMessages(latest) : [];
    resumedNote = latest ? `continued · ${history.length} messages` : "";
  } else {
    currentSessionFile = createNewSessionPath();
  }

  const sessionId = () => path.basename(currentSessionFile, ".jsonl");
  const sessionStartTime = Date.now();

  // Last-turn context use, fed by agent events (avoids re-reading telemetry files on every prompt)
  let ctxUsed = 0;
  let ctxLimit = 0;
  const ctxPercent = () => (ctxLimit > 0 ? Math.min(100, Math.round((ctxUsed / ctxLimit) * 100)) : 0);

  // Show our own per-answer footer unless the user configured the equivalent stats hook
  const statsHookEnabled = () => {
    const cfg = loadHooksConfig();
    return cfg.enabled !== false && cfg.hooks.some((h) => h.event === "on_session_end" && h.action === "stats");
  };

  // Resolve the model the next prompt will use (mirrors the agent's choice)
  const activeModel = (): ModelMetadata | null => {
    try {
      const pinned = process.env.MODEL;
      return (pinned && pinned !== "auto" && runtime.registry.get(pinned)) || runtime.resolveModel({ requiresTools: true });
    } catch {
      return null;
    }
  };

  // ── Header ──

  const printHeader = () => {
    const width = termWidth();
    const model = activeModel();
    const gpu = runtime.hardware.gpu;
    const label = (s: string) => colors.gray(padEndVisible(s, 9));
    const lines: string[] = [""];
    lines.push(`  ${colors.boldCyan("◆")} ${colors.bold("Local Agent Harness")}  ${colors.gray(process.cwd())}`);
    lines.push(colors.gray("  " + "─".repeat(Math.min(width - 4, 72))));

    if (model) {
      const mode = !process.env.MODEL || process.env.MODEL === "auto" ? colors.gray(" (auto)") : "";
      const mem = model.estimatedMemoryMb ? ` · ~${(model.estimatedMemoryMb / 1024).toFixed(1)} GB` : "";
      lines.push(
        `  ${label("Model")}${colors.boldGreen(model.id)}${mode}  ${colors.gray(`${capabilityBadges(model)} · ${formatTokens(model.capabilities.maxContextLength)} max ctx${mem}`)}`,
      );
    } else {
      const url = runtime.config.providers.ollama.baseUrl;
      lines.push(`  ${label("Model")}${colors.boldYellow("none available")}`);
      lines.push(`  ${label("")}${colors.yellow(`Is Ollama running at ${url}? Start it with`)} ${colors.bold("ollama serve")}${colors.yellow(", pull a model, then")} ${colors.bold("/models --refresh")}`);
    }
    if (gpu) {
      lines.push(`  ${label("GPU")}${gpu.name} ${colors.gray(`· ${(gpu.totalVramMB / 1024).toFixed(1)} GB VRAM`)}`);
    }
    lines.push(`  ${label("Session")}${resumedNote || "new"} ${colors.gray(`· ${sessionId()}`)}`);
    lines.push("");
    lines.push(
      colors.gray("  ") +
        [`${colors.boldYellow("/help")} commands`, `${colors.boldYellow("Tab")} complete`, `${colors.boldYellow('"""')} multi-line`, `${colors.boldYellow("Ctrl-C")} cancel`]
          .map((s) => colors.gray(s))
          .join(colors.gray("  ·  ")),
    );
    lines.push("");
    process.stdout.write(lines.join("\n") + "\n");

    // Show where a continued conversation left off
    if (history.length > 0) {
      const lastUser = [...history].reverse().find((m) => m.role === "user");
      const lastAgent = [...history].reverse().find((m) => m.role === "assistant" && typeof m.content === "string");
      if (lastUser) process.stdout.write(`  ${colors.gray("last you:")}   ${colors.dim(messagePreview(lastUser, width - 18))}\n`);
      if (lastAgent) process.stdout.write(`  ${colors.gray("last agent:")} ${colors.dim(messagePreview(lastAgent, width - 18))}\n`);
      process.stdout.write("\n");
    }
  };

  // ── Prompt string: model · extras · context ──

  const buildPrompt = () => {
    const model = activeModel();
    const parts: string[] = [model ? shortModelName(model) : "no model"];
    if (process.env.PERSONA) parts.push(process.env.PERSONA);
    if (process.env.THINKING_EFFORT) parts.push(`think:${process.env.THINKING_EFFORT}`);
    if (dbManager.isConnected()) parts.push(`db:${dbManager.getActiveInfo()?.database ?? "on"}`);
    const pct = ctxPercent();
    let ctx = "";
    if (pct > 0) {
      const color = pct >= 90 ? colors.red : pct >= 75 ? colors.yellow : colors.gray;
      ctx = " " + color(`${pct}%`);
    }
    return `${colors.gray(parts.join(" · "))}${ctx} ${colors.boldGreen("❯")} `;
  };

  // ── Line input: a fresh readline per prompt, so nothing reads stdin while the agent runs ──

  let lastIdleInterrupt = 0;

  const completer = (line: string): [string[], string] => {
    const customNames = Array.from(customCommands.keys()).map((n) => `/${n}`);
    if (!line.startsWith("/")) return [[], line];

    const spaceIdx = line.indexOf(" ");
    if (spaceIdx === -1) {
      const all = [...COMMANDS.flatMap((c) => [c.name, ...(c.aliases ?? [])]), ...customNames];
      const hits = all.filter((c) => c.startsWith(line.toLowerCase()));
      return [hits.length ? hits : COMMANDS.map((c) => c.name), line];
    }

    const cmd = line.slice(0, spaceIdx).toLowerCase();
    const partial = line.slice(line.lastIndexOf(" ") + 1);
    const candidates = argCandidates(cmd);
    if (candidates === "path") return [completePath(partial), partial];
    return [candidates.filter((c) => c.toLowerCase().startsWith(partial.toLowerCase())), partial];
  };

  // Piped (non-TTY) input: one shared reader feeding a line queue, so no buffered line is lost
  const pipedLines: string[] = [];
  let pipedEnded = false;
  let pipedWaiter: (() => void) | null = null;
  if (!process.stdin.isTTY) {
    const pipeRl = readline.createInterface({ input: process.stdin, terminal: false });
    pipeRl.on("line", (line) => {
      pipedLines.push(line);
      pipedWaiter?.();
    });
    pipeRl.on("close", () => {
      pipedEnded = true;
      pipedWaiter?.();
    });
  }
  const readPipedLine = async (prompt: string): Promise<string | typeof EXIT> => {
    process.stdout.write(prompt);
    while (pipedLines.length === 0 && !pipedEnded) {
      await new Promise<void>((r) => (pipedWaiter = r));
      pipedWaiter = null;
    }
    const line = pipedLines.shift();
    if (line === undefined) {
      process.stdout.write("\n");
      return EXIT;
    }
    process.stdout.write(line + "\n");
    return line;
  };

  const readInput = (prompt: string): Promise<string | typeof EXIT> =>
    !process.stdin.isTTY ? readPipedLine(prompt) : new Promise((resolve) => {
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
        terminal: Boolean(process.stdin.isTTY),
        completer,
        history: [...inputHistory],
        historySize: HISTORY_LIMIT,
        removeHistoryDuplicates: true,
      } as readline.ReadLineOptions);

      let settled = false;
      const lines: string[] = [];
      let pasteTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = (value: string | typeof EXIT) => {
        if (settled) return;
        settled = true;
        if (pasteTimer) clearTimeout(pasteTimer);
        rl.close();
        resolve(value);
      };

      // Lines that arrive together (a paste) are submitted as one multi-line prompt
      rl.on("line", (line) => {
        lines.push(line);
        if (pasteTimer) clearTimeout(pasteTimer);
        pasteTimer = setTimeout(() => finish(lines.join("\n")), 30);
      });

      rl.on("SIGINT", () => {
        // Ctrl-C with text: clear the line. On an empty line: press twice to exit.
        if (rl.line.length > 0) {
          rl.write(null, { ctrl: true, name: "e" });
          rl.write(null, { ctrl: true, name: "u" });
          return;
        }
        const now = Date.now();
        if (now - lastIdleInterrupt < 2000) {
          process.stdout.write("\n");
          finish(EXIT);
          return;
        }
        lastIdleInterrupt = now;
        process.stdout.write(`\n${colors.gray("  (press Ctrl-C again to exit)")}\n`);
        rl.prompt();
      });

      rl.on("close", () => finish(lines.length > 0 ? lines.join("\n") : EXIT)); // Ctrl-D
      rl.setPrompt(prompt);
      rl.prompt();
    });

  // Read a full prompt: handles """ blocks and trailing-backslash continuation
  const readPrompt = async (): Promise<string | typeof EXIT> => {
    let first = await readInput(buildPrompt());
    if (first === EXIT) return EXIT;

    const startsBlock = (s: string) => s.trim() === '"""' || s.trim() === "'''" || s.trim() === "/paste";
    if (startsBlock(first)) {
      process.stdout.write(colors.gray('  Multi-line mode. End with """ or /end on its own line.\n'));
      const block: string[] = [];
      while (true) {
        const next = await readInput(colors.gray("  … "));
        if (next === EXIT) return EXIT;
        const doneIdx = next.split("\n").findIndex((l) => ['"""', "'''", "/end"].includes(l.trim()));
        if (doneIdx !== -1) {
          block.push(...next.split("\n").slice(0, doneIdx));
          return block.join("\n");
        }
        block.push(next);
      }
    }

    while (first.endsWith("\\")) {
      const next = await readInput(colors.gray("  … "));
      if (next === EXIT) return EXIT;
      first = first.slice(0, -1) + "\n" + next;
    }
    return first;
  };

  // ── Running a prompt ──

  let isRunning = false;

  process.on("SIGINT", () => {
    // Reaches here while the agent runs (no readline active). Idle Ctrl-C is handled by readline.
    if (isRunning && abortActiveRun()) {
      process.stdout.write(`\n${colors.yellow("  Cancelling…")}\n`);
    }
  });
  process.once("exit", () => {
    closeMcpClients();
  });

  const runPrompt = async (text: string, imagePaths?: string[]) => {
    process.stdout.write("\n");
    isRunning = true;

    let streamedAny = false;
    const md = createMarkdownStreamer((chunk) => {
      if (!streamedAny) {
        process.stdout.write(colors.boldCyan("◆ "));
        streamedAny = true;
      }
      process.stdout.write(chunk);
    });

    let toolCount = 0;
    let tokensPerSecond = 0;
    const started = performance.now();
    const unsubscribe = eventBus.onAny((ev) => {
      if (ev.type === "tool.started") toolCount++;
      if (ev.type === "model.completed") {
        tokensPerSecond = ev.tokensPerSecond;
        ctxUsed = ev.contextTokens;
        if (ev.contextLimit) ctxLimit = ev.contextLimit;
      }
    });

    try {
      const result = await runAgentMode(text, history, currentSessionFile, "repl", undefined, (t) => md.write(t), imagePaths);
      md.flush();
      const interrupted = result === "⚠️ Interrupted.";

      if (interrupted) {
        process.stdout.write(`${streamedAny ? "\n" : ""}${colors.yellow("  ⏹ Cancelled.")}\n\n`);
        return;
      }
      if (!streamedAny) process.stdout.write(colors.boldCyan("◆ ") + renderTerminalMarkdown(result));
      process.stdout.write("\n");

      if (!statsHookEnabled()) {
        const parts = [
          formatDurationShort(performance.now() - started),
          toolCount > 0 ? `${toolCount} tool${toolCount === 1 ? "" : "s"}` : null,
          tokensPerSecond > 0 ? `${tokensPerSecond.toFixed(0)} tok/s` : null,
          ctxLimit > 0 ? `ctx ${ctxPercent()}% of ${formatTokens(ctxLimit)}` : null,
        ].filter(Boolean);
        process.stdout.write(colors.gray(`  ✓ ${parts.join(" · ")}`) + "\n");
      }
      process.stdout.write("\n");

      await maybeAutoCompact();
    } catch (e: any) {
      md.flush();
      printError(e);
    } finally {
      unsubscribe();
      isRunning = false;
    }
  };

  const printError = (e: any) => {
    const msg: string = e?.message ?? String(e);
    process.stdout.write(`\n${colors.red("✗ " + msg)}\n`);
    let hint = "Your message was not answered; it's safe to resend.";
    if (/cannot reach ollama|ECONNREFUSED|fetch failed/i.test(msg)) hint = "Start Ollama with `ollama serve`, then try again.";
    else if (/no models|not available or installed/i.test(msg)) hint = "Pull a model (e.g. `ollama pull granite4.2:3b`) and run /models --refresh.";
    else if (/out of memory|oom|CUDA/i.test(msg)) hint = "The model ran out of VRAM. Try /compact, a smaller model (/model), or a lower OLLAMA_NUM_CTX.";
    else if (/timeout|timed out|ETIMEDOUT/i.test(msg)) hint = "The request timed out. Ollama may be busy; try again.";
    else if (/unexpected eof|ECONNRESET|socket hang up|closed unexpectedly/i.test(msg)) {
      hint = "The model stream dropped (Ollama restarted?). Safe to resend.";
      if (history.at(-1)?.role === "assistant") history.pop();
    }
    process.stdout.write(colors.gray(`  → ${hint}`) + "\n\n");
  };

  const compactHistory = async (): Promise<boolean> => {
    const summaryPrompt =
      "Summarize the key facts, decisions, and instructions from our conversation so far in 3-4 concise bullet points.";
    const summary = await runAgentMode(summaryPrompt, history, currentSessionFile, "cli");
    history = [
      { role: "user", content: `[Context summary of the earlier conversation]:\n${summary}` },
      { role: "assistant", content: "Understood. I have the earlier context and am ready to continue." },
    ];
    rewriteSessionFile(currentSessionFile, history);
    ctxUsed = 0;
    return true;
  };

  const maybeAutoCompact = async () => {
    const pct = ctxPercent();
    if (pct >= 92) {
      process.stdout.write(colors.yellow(`  Context is ${pct}% full; compacting automatically…\n`));
      try {
        await compactHistory();
        process.stdout.write(colors.green("  ✓ Compacted to a short summary.\n\n"));
      } catch {
        process.stdout.write(colors.yellow("  Auto-compact failed; run /compact manually.\n\n"));
      }
    } else if (pct >= 75) {
      process.stdout.write(colors.yellow(`  Context ${pct}% full`) + colors.gray(" · /compact frees space\n\n"));
    }
  };

  // ── /help ──

  const printHelp = (topic?: string) => {
    if (topic) {
      const key = "/" + topic.replace(/^\//, "").toLowerCase();
      const spec = COMMANDS.find((c) => c.name === key || c.aliases?.includes(key));
      if (!spec) {
        const custom = customCommands.get(key.slice(1));
        if (custom) {
          process.stdout.write(`\n  ${colors.boldCyan(key)} ${colors.gray("(custom)")}\n  ${custom.description}\n\n`);
        } else {
          process.stdout.write(colors.red(`\n  No command ${key}.`) + colors.gray(" Type /help for the list.\n\n"));
        }
        return;
      }
      process.stdout.write(`\n  ${colors.boldYellow(spec.name)} ${colors.gray(spec.args ?? "")}\n  ${spec.desc}\n`);
      if (spec.aliases?.length) process.stdout.write(colors.gray(`  Aliases: ${spec.aliases.join(", ")}\n`));
      process.stdout.write("\n");
      return;
    }

    const nameWidth = Math.max(...COMMANDS.map((c) => c.name.length + (c.args ? c.args.length + 1 : 0))) + 2;
    const out: string[] = [""];
    for (const group of [...new Set(COMMANDS.map((c) => c.group))]) {
      out.push(`  ${colors.bold(group)}`);
      for (const c of COMMANDS.filter((x) => x.group === group)) {
        const usage = `${colors.boldYellow(c.name)}${c.args ? " " + colors.gray(c.args) : ""}`;
        out.push(`    ${padEndVisible(usage, nameWidth)} ${c.desc}`);
      }
      out.push("");
    }
    const custom = Array.from(customCommands.values());
    if (custom.length > 0) {
      out.push(`  ${colors.bold("Your commands")} ${colors.gray("(.agents/commands)")}`);
      for (const c of custom) out.push(`    ${padEndVisible(colors.boldCyan("/" + c.name), nameWidth)} ${c.description}`);
      out.push("");
    }
    out.push(`  ${colors.bold("Keys")}`);
    out.push(`    ${padEndVisible(colors.boldYellow("Tab"), nameWidth)} Complete commands, model names, session ids, file paths`);
    out.push(`    ${padEndVisible(colors.boldYellow("↑ / ↓"), nameWidth)} Previous prompts (kept across restarts)`);
    out.push(`    ${padEndVisible(colors.boldYellow("Ctrl-C"), nameWidth)} Cancel a running answer · clear the line · twice to exit`);
    out.push(`    ${padEndVisible(colors.boldYellow('"""') + colors.gray("  or line ending in \\"), nameWidth)} Multi-line input (pasting multiple lines also works)`);
    out.push(`    ${padEndVisible(colors.boldYellow("Ctrl-L"), nameWidth)} Clear the screen`);
    out.push("");
    out.push(colors.gray("  Details for one command: /help <command>"));
    out.push("");
    process.stdout.write(out.join("\n") + "\n");
  };

  // ── Built-in command handlers ──

  const listSection = (title: string) => {
    process.stdout.write(`\n  ${colors.bold(title)}\n`);
  };

  const handleCommand = async (input: string): Promise<boolean | typeof EXIT> => {
    const [rawCmd, ...rest] = input.split(/\s+/);
    const cmd = rawCmd.toLowerCase();
    const arg = rest.join(" ").trim();

    // Registry-backed commands (/model, /models, /state, /tools)
    if (defaultCommandRegistry.canHandle(input)) {
      if (runtime.listModels().length === 0) await runtime.initialize();
      const ctx: CommandContext = {
        modelRuntime: runtime,
        sessionFile: currentSessionFile,
        history,
        stdout: (t) => process.stdout.write(t),
        stderr: (t) => process.stderr.write(t),
      };
      await defaultCommandRegistry.execute(input, ctx);
      return true;
    }

    switch (cmd) {
      case "/exit":
      case "/quit":
        return EXIT;

      case "/help":
        printHelp(rest[0]);
        return true;

      case "/clear":
      case "/new":
        currentSessionFile = createNewSessionPath();
        history = [];
        resumedNote = "";
        ctxUsed = 0;
        console.clear();
        printHeader();
        return true;

      case "/compact":
        if (history.length <= 2) {
          process.stdout.write(colors.gray("  Nothing to compact yet.\n\n"));
          return true;
        }
        process.stdout.write(colors.gray("  Summarizing the conversation…\n"));
        try {
          await compactHistory();
          process.stdout.write(colors.green("  ✓ Compacted to a short summary.\n\n"));
        } catch (e: any) {
          printError(e);
        }
        return true;

      case "/thinking": {
        const level = rest[0]?.toLowerCase();
        if (level && [...THINKING_LEVELS, "none", "auto", "default"].includes(level)) {
          if (level === "auto" || level === "default") delete process.env.THINKING_EFFORT;
          else process.env.THINKING_EFFORT = level === "none" ? "off" : level;
          process.stdout.write(colors.green(`  ✓ Thinking: ${process.env.THINKING_EFFORT ?? "model default"}\n\n`));
        } else {
          process.stdout.write(
            `\n  Thinking: ${colors.boldCyan(process.env.THINKING_EFFORT ?? "model default")}\n` +
              colors.gray("  /thinking off | low | medium | high | default\n\n"),
          );
        }
        return true;
      }

      case "/image":
      case "/img": {
        const imgPath = rest[0];
        if (!imgPath) {
          process.stdout.write(colors.yellow("  Usage: /image <path> [question]\n\n"));
          return true;
        }
        if (!fs.existsSync(path.resolve(process.cwd(), imgPath))) {
          process.stdout.write(colors.red(`  ✗ File not found: ${imgPath}\n\n`));
          return true;
        }
        await runPrompt(rest.slice(1).join(" ").trim() || "Describe and analyze this image in detail.", [imgPath]);
        return true;
      }

      case "/instruct":
      case "/instruction":
      case "/load": {
        if (!arg) {
          process.stdout.write(colors.yellow("  Usage: /instruct <file>\n\n"));
          return true;
        }
        const file = Bun.file(path.resolve(process.cwd(), arg));
        if (!(await file.exists())) {
          process.stdout.write(colors.red(`  ✗ File not found: ${arg}\n\n`));
          return true;
        }
        const text = (await file.text()).trim();
        process.stdout.write(colors.gray(`  Running ${arg} (${text.length} chars)\n`));
        await runPrompt(text);
        return true;
      }

      case "/history": {
        const visible = history.filter((m) => m.role === "user" || m.role === "assistant").slice(-10);
        if (visible.length === 0) {
          process.stdout.write(colors.gray("  No messages yet.\n\n"));
          return true;
        }
        listSection(`Last ${visible.length} messages`);
        const width = termWidth() - 14;
        for (const m of visible) {
          const tag = m.role === "user" ? colors.boldGreen("you  ") : colors.boldCyan("agent");
          process.stdout.write(`  ${tag}  ${messagePreview(m, width)}\n`);
        }
        process.stdout.write("\n");
        return true;
      }

      case "/sessions":
      case "/list": {
        const sessions = listAllSessions();
        if (sessions.length === 0) {
          process.stdout.write(colors.gray("  No saved sessions.\n\n"));
          return true;
        }
        listSection("Saved sessions");
        for (const s of sessions.slice(0, 20)) {
          const cur = s.id === sessionId();
          process.stdout.write(
            `  ${cur ? colors.boldGreen("▶") : " "} ${colors.cyan(s.id)}  ${colors.gray(`${s.messageCount} msgs`)}  ${s.title}\n`,
          );
        }
        if (sessions.length > 20) process.stdout.write(colors.gray(`  …and ${sessions.length - 20} more\n`));
        process.stdout.write(colors.gray("\n  Resume with /resume <id> (Tab completes ids)\n\n"));
        return true;
      }

      case "/resume": {
        if (!arg) {
          process.stdout.write(colors.yellow("  Usage: /resume <id>   (see /sessions)\n\n"));
          return true;
        }
        const target = getSessionFileByID(arg);
        if (!target) {
          process.stdout.write(colors.red(`  ✗ Session not found: ${arg}\n\n`));
          return true;
        }
        currentSessionFile = target;
        history = loadSessionMessages(target);
        ctxUsed = 0;
        process.stdout.write(colors.green(`  ✓ Resumed ${arg} · ${history.length} messages\n\n`));
        return true;
      }

      case "/persona":
      case "/role": {
        if (!arg) {
          listSection("Personas");
          for (const p of loadAllPersonas()) {
            const cur = process.env.PERSONA === p.id;
            process.stdout.write(`  ${cur ? colors.boldGreen("▶") : " "} ${colors.boldCyan(p.id)}  ${p.name}\n    ${colors.gray(p.description)}\n`);
          }
          process.stdout.write(colors.gray("\n  /persona <id> to switch · /persona off to reset\n\n"));
        } else if (["off", "clear", "reset", "none"].includes(arg.toLowerCase())) {
          delete process.env.PERSONA;
          process.stdout.write(colors.green("  ✓ Persona reset to default.\n\n"));
        } else {
          const matched = resolvePersona(arg);
          if (matched) {
            process.env.PERSONA = matched.id;
            process.stdout.write(colors.green(`  ✓ Persona: ${matched.name}\n`) + colors.gray(`    ${matched.description}\n\n`));
          } else {
            process.stdout.write(colors.red(`  ✗ No persona "${arg}".`) + colors.gray(" Type /persona to list them.\n\n"));
          }
        }
        return true;
      }

      case "/db":
      case "/database":
        await dbManager.handleCliCommand(rest[0] ?? "", rest.slice(1).join(" "));
        return true;

      case "/permissions": {
        const cfg = loadPermissionConfig();
        listSection(`Permission rules · default: ${cfg.defaultAction}`);
        process.stdout.write(colors.gray("  First matching rule wins.\n"));
        const toolW = Math.max(4, ...cfg.rules.map((r) => r.tool.length)) + 1;
        const patW = Math.max(5, ...cfg.rules.map((r) => (r.pattern ?? "(any)").length)) + 1;
        for (const r of cfg.rules) {
          const color = r.action === "deny" ? colors.red : r.action === "ask" ? colors.yellow : colors.green;
          process.stdout.write(
            `  ${padEndVisible(color(r.action.toUpperCase()), 7)} ${padEndVisible(colors.bold(r.tool), toolW)} ${padEndVisible(r.pattern ?? colors.gray("(any)"), patW)} ${colors.gray(r.description ?? "")}\n`,
          );
        }
        process.stdout.write("\n");
        return true;
      }

      case "/skills": {
        const skills = loadAllSkills();
        if (skills.length === 0) {
          process.stdout.write(colors.gray("  No skills in .agents/skills/\n\n"));
          return true;
        }
        listSection("Skills");
        for (const s of skills) {
          process.stdout.write(`  ${colors.boldCyan(s.name)}  ${colors.gray(s.description)}\n`);
          if (s.tools?.length) process.stdout.write(colors.gray(`    tools: ${s.tools.join(", ")}\n`));
        }
        process.stdout.write("\n");
        return true;
      }

      case "/hooks": {
        const cfg = loadHooksConfig();
        listSection(`Hooks · ${cfg.enabled !== false ? "enabled" : "disabled"}`);
        if (cfg.hooks.length === 0) process.stdout.write(colors.gray("  None configured (.agents/hooks.json)\n"));
        for (const h of cfg.hooks) {
          const what = h.command ? colors.gray(`$ ${h.command}`) : colors.yellow(h.action ?? "");
          process.stdout.write(`  ${padEndVisible(colors.boldMagenta(h.event), 16)} ${padEndVisible(h.tool ?? colors.gray("any"), 8)} ${what}\n`);
        }
        process.stdout.write("\n");
        return true;
      }

      case "/middleware": {
        await middlewarePipeline.loadUserMiddlewares();
        listSection("Middleware (outermost first)");
        for (const m of middlewarePipeline.list()) {
          process.stdout.write(`  ${colors.gray(String(m.priority ?? 50).padStart(3))}  ${colors.boldCyan(m.name)}  ${colors.gray(m.description ?? "")}\n`);
        }
        process.stdout.write("\n");
        return true;
      }

      case "/eval":
      case "/judge": {
        const lastAgent = [...history].reverse().find((m) => m.role === "assistant" && typeof m.content === "string");
        const lastUser = [...history].reverse().find((m) => m.role === "user");
        if (!lastAgent) {
          process.stdout.write(colors.gray("  Nothing to evaluate yet.\n\n"));
          return true;
        }
        const res = await evaluatorEngine.evaluate({
          prompt: typeof lastUser?.content === "string" ? lastUser.content : "",
          output: lastAgent.content,
          messages: history,
        });
        process.stdout.write("\n" + evaluatorEngine.formatEvaluationReport(res) + "\n\n");
        return true;
      }

      case "/stats":
      case "/telemetry":
        process.stdout.write("\n" + formatTelemetryBox(aggregateSessionTelemetry(sessionId(), sessionStartTime)) + "\n\n");
        return true;

      case "/entropy":
      case "/gc":
      case "/dead-code":
        process.stdout.write(colors.gray("  Scanning project…\n"));
        process.stdout.write("\n" + renderEntropyReport() + "\n\n");
        return true;
    }

    // Custom commands from .agents/commands
    const custom = customCommands.get(cmd.slice(1));
    if (custom) {
      process.stdout.write(colors.gray(`  /${custom.name}: ${custom.description}\n`));
      await runPrompt(expandCommandTemplate(custom.template, arg));
      return true;
    }

    return false;
  };

  // ── Main loop ──

  try {
    await runtime.initialize();
  } catch {
    // Header explains how to fix a missing Ollama
  }
  printHeader();

  while (true) {
    const raw = await readPrompt();
    if (raw === EXIT) break;
    const input = raw.trim();
    if (!input) continue;

    if (inputHistory[0] !== input) {
      inputHistory.unshift(input);
      inputHistory.length = Math.min(inputHistory.length, HISTORY_LIMIT);
      appendInputHistory(input);
    }

    // A leading "/" that looks like a path (e.g. "/src/app.ts explain") is a prompt, not a command
    const firstToken = input.split(/\s+/)[0];
    const looksLikePath = /^\/[^\s]*[/.]/.test(firstToken);

    if (input.startsWith("/") && !looksLikePath) {
      const handled = await handleCommand(input);
      if (handled === EXIT) break;
      if (!handled) {
        const names = [...COMMANDS.flatMap((c) => [c.name, ...(c.aliases ?? [])]), ...Array.from(customCommands.keys()).map((n) => `/${n}`)];
        const guess = suggest(firstToken.toLowerCase(), names);
        process.stdout.write(
          colors.red(`  Unknown command ${firstToken}.`) +
            colors.gray(guess ? ` Did you mean ${colors.boldYellow(guess)}?` : " Type /help for the list.") +
            "\n\n",
        );
      }
      continue;
    }

    await runPrompt(input);
  }

  process.stdout.write(colors.gray("  Goodbye.\n"));
  await closeMcpClients();
  process.exit(0);
}
