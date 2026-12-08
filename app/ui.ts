// Shared terminal UI primitives: colors, spinner, text helpers

const wrap = (code: string) => (s: string) => `\x1b[${code}m${s}\x1b[0m`;

export const colors = {
  bold: wrap("1"),
  dim: wrap("2"),
  italic: wrap("3"),
  red: wrap("31"),
  green: wrap("32"),
  yellow: wrap("33"),
  blue: wrap("34"),
  magenta: wrap("35"),
  cyan: wrap("36"),
  gray: wrap("90"),
  boldRed: wrap("1;31"),
  boldGreen: wrap("1;32"),
  boldYellow: wrap("1;33"),
  boldBlue: wrap("1;34"),
  boldMagenta: wrap("1;35"),
  boldCyan: wrap("1;36"),
};

// Printable width of a string (ANSI escape codes removed)
export function visibleWidth(s: string): number {
  return s.replace(/\x1b\[[0-9;]*m/g, "").length;
}

export function padEndVisible(s: string, width: number): string {
  return s + " ".repeat(Math.max(0, width - visibleWidth(s)));
}

// Terminal width, with a sane fallback when not attached to a TTY
export function termWidth(): number {
  return Math.max(40, Math.min(process.stdout.columns || 80, 120));
}

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export interface Spinner {
  start(label: string): void;
  stop(): void;
  readonly active: boolean;
}

// Single-line spinner with elapsed time. Disabled (no-op) when the stream is not a TTY.
export function createSpinner(stream: NodeJS.WriteStream = process.stdout): Spinner {
  let timer: ReturnType<typeof setInterval> | null = null;
  let frame = 0;
  let startedAt = 0;
  let label = "";
  const enabled = Boolean(stream.isTTY);

  const render = () => {
    const secs = ((performance.now() - startedAt) / 1000).toFixed(1);
    stream.write(`\r\x1b[2K  ${colors.cyan(FRAMES[frame++ % FRAMES.length])} ${label} ${colors.gray(`${secs}s`)}`);
  };

  return {
    start(newLabel: string) {
      if (!enabled) return;
      label = newLabel;
      if (timer) return;
      startedAt = performance.now();
      frame = 0;
      render();
      timer = setInterval(render, 80);
    },
    stop() {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
      stream.write("\r\x1b[2K");
    },
    get active() {
      return timer !== null;
    },
  };
}

// Edit distance, for "did you mean" suggestions
export function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return dp[a.length][b.length];
}

// Closest candidate within a small edit distance, or a prefix match
export function suggest(input: string, candidates: string[]): string | null {
  const q = input.toLowerCase();
  const prefix = candidates.find((c) => c.startsWith(q));
  if (prefix) return prefix;
  let best: string | null = null;
  let bestDist = Infinity;
  for (const c of candidates) {
    const d = editDistance(q, c);
    if (d < bestDist) {
      bestDist = d;
      best = c;
    }
  }
  return bestDist <= Math.max(2, Math.floor(q.length / 3)) ? best : null;
}

export function formatDurationShort(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}
