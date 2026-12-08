import { spawn, type ChildProcess } from "node:child_process";
import * as readline from "node:readline";

// Types
export type McpToolSchema = {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
};

type PendingCall = {
  resolve: (value: any) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

// Startup can include a first-run package install (uvx/npx); tool calls can be slow (renders, queries)
const INIT_TIMEOUT_MS = 60_000;
const CALL_TIMEOUT_MS = Number.parseInt(process.env.MCP_TIMEOUT_MS ?? "", 10) || 120_000;
const STDERR_TAIL_BYTES = 2048;

// McpClient class
export class McpClient {
  private readonly serverId: string;
  private readonly command: string;
  private readonly args: string[];
  private readonly env: Record<string, string>;

  private process: ChildProcess | null = null;
  private tools: McpToolSchema[] = [];
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private rl: readline.Interface | null = null;
  private stderrTail = "";

  constructor(
    serverId: string,
    command: string,
    args: string[] = [],
    env: Record<string, string> = {},
  ) {
    this.serverId = serverId;
    this.command = command;
    this.args = args;
    this.env = env;
  }

  // Connect to server process and discover tools
  async connect(): Promise<void> {
    const isWin = process.platform === "win32";
    this.process = spawn(this.command, this.args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: process.cwd(),
      env: {
        ...process.env,
        ...this.env,
      },
      shell: isWin,
    });

    if (!this.process.stdout || !this.process.stdin) {
      throw new Error(`McpClient[${this.serverId}]: failed to open stdio pipes`);
    }

    // Drain stderr (an unread pipe can block the server) but keep a tail for error messages
    this.process.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf-8")).slice(-STDERR_TAIL_BYTES);
    });

    // Read responses
    this.rl = readline.createInterface({
      input: this.process.stdout,
      terminal: false,
    });

    this.rl.on("line", (line) => {
      if (!line.trim()) return;
      try {
        const msg = JSON.parse(line);
        const pending = this.pending.get(msg.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(msg.id);
        if (msg.error) {
          pending.reject(
            new Error(`MCP error ${msg.error.code}: ${msg.error.message}`),
          );
        } else {
          pending.resolve(msg.result);
        }
      } catch {
        // Ignore non-JSON output
      }
    });

    this.process.on("error", (err) => {
      this.rejectAll(err);
    });

    this.process.on("close", (code) => {
      // Any exit (clean or not) fails in-flight calls immediately instead of waiting for timeouts
      this.rejectAll(new Error(`McpClient[${this.serverId}]: server exited (code ${code ?? "signal"})${this.stderrHint()}`));
      this.process = null;
    });

    // Initialize handshake
    await this.call(
      "initialize",
      {
        protocolVersion: "2025-06-18",
        clientInfo: { name: "local-agent-harness", version: "1.0.0" },
        capabilities: {},
      },
      INIT_TIMEOUT_MS,
    );

    // Notify initialized according to MCP specification
    this.notify("notifications/initialized", {});

    // Fetch tool list
    const listResult = await this.call("tools/list", {});
    const rawTools: any[] = listResult?.tools ?? [];

    // Map tools with serverId namespace and compacted token-efficient descriptions
    this.tools = rawTools.map((t: any) => {
      const rawDesc = String(t.description ?? t.name).trim();
      const cleaned = rawDesc.split(/Parameters:\s*\n/i)[0].trim().replace(/\s+/g, " ");
      const shortDesc = cleaned.length > 300 ? cleaned.slice(0, 300) + "..." : cleaned;
      return {
        type: "function",
        function: {
          name: `mcp__${this.serverId}__${t.name}`,
          description: `[MCP:${this.serverId}] ${shortDesc || t.name}`,
          parameters: t.inputSchema ?? { type: "object", properties: {} },
        },
      };
    });
  }

  // Get discovered tools
  getTools(): McpToolSchema[] {
    return this.tools;
  }

  // Call tool on server
  async callTool(
    localName: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    const result = await this.call("tools/call", {
      name: localName,
      arguments: args,
    });
    const content: any[] = result?.content ?? [];
    const text = content
      .map((c) => (c.type === "text" ? c.text : `[${c.type ?? "non-text"} content omitted]`))
      .join("\n");
    return result?.isError ? `Error: ${text || "MCP tool reported an error"}` : text;
  }

  // Send JSON-RPC request
  private call(method: string, params: unknown, timeoutMs = CALL_TIMEOUT_MS): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.process?.stdin?.writable) {
        reject(new Error(`McpClient[${this.serverId}]: server is not running${this.stderrHint()}`));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`McpClient[${this.serverId}]: timeout after ${timeoutMs / 1000}s waiting for "${method}"${this.stderrHint()}`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.process.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  // Last stderr line from the server, appended to errors for diagnosis
  private stderrHint(): string {
    const last = this.stderrTail.trim().split(/\r?\n/).pop();
    return last ? ` (stderr: ${last.slice(0, 200)})` : "";
  }

  // Send JSON-RPC notification (one-way, no id expected)
  private notify(method: string, params: unknown = {}): void {
    if (!this.process?.stdin?.writable) return;
    const payload = JSON.stringify({ jsonrpc: "2.0", method, params });
    this.process.stdin.write(payload + "\n");
  }

  // Reject pending calls on crash
  private rejectAll(err: Error) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this.pending.clear();
  }

  // Close connection
  close() {
    this.rejectAll(new Error(`McpClient[${this.serverId}]: closed`));
    this.rl?.close();
    this.process?.kill();
    this.process = null;
  }
}
