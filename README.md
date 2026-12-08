# Local Agent Harness

A coding agent that runs entirely on your machine. It talks to local models through
[Ollama](https://ollama.com), reads and edits your files, runs commands, and asks before
doing anything risky. No API key, no cloud account.

**Full documentation:** open [`documentation.html`](documentation.html) in a browser. It
has a quickstart, a tutorial, task-by-task guides, a complete reference, and explanations
of how it works.

## Features

- **Works on code:** reads, searches, writes and edits files; runs builds, tests and git.
- **Picks the right local model:** discovers installed models with their real capabilities
  (tools, vision, thinking, context length) and chooses one that fits your GPU.
- **Safe by default:** permission rules, blocked secrets and system paths, refused
  destructive commands, and redacted keys and passwords.
- **Extensible:** MCP servers, PostgreSQL/MySQL/SQLite, skills, personas, custom slash
  commands, hooks and middleware.
- **Three modes:** interactive terminal, one-shot prompts for scripts, and a JSON-RPC
  server for editors and apps.

## Quickstart

You need [Bun](https://bun.sh) 1.1+ and Ollama.

```bash
ollama pull granite4.2:3b          # any model with tool support works

git clone https://github.com/Snaehath/ai-coding-agent.git
cd ai-coding-agent
bun install
cp .env.example .env               # defaults already point at local Ollama

bun app/main.ts -p "Read package.json and tell me the project name"   # one-shot
bun app/main.ts                                                       # interactive
```

In the interactive terminal, type `/help` for commands. Run `bun link` once to get an
`ai-agent` command you can use in any project folder.

## Common tasks

| I want to… | Run |
| --- | --- |
| List models and what they support | `bun app/main.ts --models` |
| Use a specific model | `bun app/main.ts -m qwen -p "…"` |
| Ask about an image | `bun app/main.ts -i shot.png -p "What's wrong here?"` |
| Continue my last conversation | `bun app/main.ts -c` |
| Query a database | `bun app/main.ts --db "$DB_URL" -p "Which tables are largest?"` |
| Embed in an editor | `bun app/main.ts --server` (JSON-RPC over stdio) |

Configuration lives in `.env` and `.agents/` in the folder you run from. See
`.env.example` and the **Reference** section of the documentation.

## Development

```bash
bun run check      # typecheck + tests + build
bun test           # tests only (Ollama integration tests skip when Ollama is offline)
```

The **Codebase map** section of the documentation explains what each module does.
