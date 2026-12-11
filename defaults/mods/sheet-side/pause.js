// Idle Claude sessions give their memory back. A Claude that has sat idle (or
// done) for the chosen time, in a pane nobody looked at since, ends with
// Ctrl+C; its shell stays and says it is paused. The moment that pane is
// focused again, the same conversation comes back with `claude --resume`.
//
// Left alone: a Claude that is working or needs you, one with something of its
// own still running (a dev server or a background command it started), one
// with a half-written message, one not started from a shell Herdr can type
// into, and anything on another machine.

import { agents, checking, focused, hc, processScan, shared, terminals, window } from "herdr";
import { claudeSessionId, keptFlags } from "./accounts.js";

export const PAUSE_KEY = "runs.pause"; // minutes idle before pausing; 0: never
export const PAUSE_CHOICES = [[15, "15 min"], [30, "30 min"], [60, "1 hour"], [0, "Never"]];
// The menu offers PAUSE_CHOICES; shared.json may hold any other number of minutes.
export const pauseMinutes = () => {
  const minutes = shared(PAUSE_KEY);
  return typeof minutes === "number" && Number.isFinite(minutes) && minutes >= 0 ? minutes : 30;
};
export const PAUSED_LABEL = "herdr.paused"; // on the terminal: the session it will resume

const CHECK_MS = 60_000;
const WATCH_MS = 1000;
const SHELL = /^(pwsh|powershell|cmd|bash|zsh|sh|dash|ksh|fish)(\.exe)?$/i;
const NOTE = "Paused to save memory. Click here or press Enter to continue this conversation.";

const stem = (name) => String(name ?? "").replace(/\.exe$/i, "").toLowerCase();
export const isClaude = (program) => Boolean(program?.pid) && (stem(program.name) === "claude"
  || (stem(program.name) === "node" && (program.argv ?? []).some((a) => /claude-code/i.test(a))));

// Claude's own Bash and PowerShell tools run commands in these. One still there while Claude
// sits idle is work it left running (a dev server, a watcher). The MCP servers it starts
// (npx through cmd, uvx, node) are not.
function isToolCommand(proc) {
  const name = stem(proc.name);
  const line = proc.command ?? "";
  if (["bash", "sh", "zsh", "dash"].includes(name)) return true;
  if (name === "pwsh" || name === "powershell") return /-noninteractive\b/i.test(line);
  if (name === "cmd") return /chcp|powershell|pwsh/i.test(line);
  return false;
}

// The shell Claude returns to, if one waits there for typing.
function shellKind(proc) {
  const name = stem(proc?.name);
  const line = proc?.command ?? "";
  if (name === "pwsh" || name === "powershell") return /-noexit\b/i.test(line) || !/\s-(c|command|f|file)\b/i.test(line) ? "powershell" : null;
  if (name === "cmd") return /\s\/k\b/i.test(line) || !/\s\/c\b/i.test(line) ? "cmd" : null;
  if (SHELL.test(proc?.name ?? "")) return !/\s-c\b/.test(line) || /exec\b.*-i\b/.test(line) ? "posix" : null;
  return null;
}

// Clears the screen, says it is paused, waits for Enter, then resumes.
export function resumeLine(kind, args) {
  if (kind === "powershell") {
    const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
    return `Clear-Host; Write-Host ''; Write-Host ${q(`  ${NOTE}`)} -ForegroundColor DarkGray; $null = Read-Host; & 'claude' ${args.map(q).join(" ")}`;
  }
  if (kind === "cmd") {
    const q = (s) => `"${String(s).replace(/"/g, '""')}"`;
    return `cls & echo. & echo   ${NOTE} & pause >nul & claude ${args.map(q).join(" ")}`;
  }
  const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
  return `clear; printf '\\n  %s\\n' ${q(NOTE)}; read -r _; claude ${args.map(q).join(" ")}`;
}

// The message being typed in Claude's input box, if any (its placeholder is "Try …").
export function draftOf(screen) {
  const line = String(screen ?? "").split(/\r?\n/).filter((l) => /^\s*❯/.test(l)).pop();
  const text = line?.replace(/^\s*❯\s?/, "").trim() ?? "";
  return text && !/^Try "/.test(text) ? text : null;
}

const terminal = (address) => terminals().find((t) => t.address === address);

/** How many Claude sessions wait paused, shown in the Runs count. */
export const pausedCount = () => terminals().filter((t) => t.labels?.[PAUSED_LABEL] && t.state === "live").length;

export class Pauser {
  constructor(cx, persist) {
    this.seen = new Map(); // agent address -> its status and focus at the last look
    this.since = new Map(); // agent address -> when it was last focused or changed status
    this.busy = new Set(); // terminals being paused or resumed
    this.pausing = false;
    // `herdr-app check` runs init for real: it must not pause anything.
    if (!persist || checking()) return;
    cx.timer.every(CHECK_MS, (cx) => this.check(cx));
    cx.timer.every(WATCH_MS, (cx) => this.watch(cx));
  }

  // Each second, nothing unless something is paused: a paused pane that is focused comes back.
  watch(cx) {
    const paused = terminals().filter((t) => t.labels?.[PAUSED_LABEL]);
    if (!paused.length) return;
    const shown = window()?.active !== false ? focused()?.terminal : null;
    for (const t of paused) {
      if (this.busy.has(t.address)) continue;
      // Back already (Enter pressed in it): only the label is left to clear.
      if (isClaude(t.foreground)) this.settle(t.address, cx, false);
      else if (t.address === shown) this.settle(t.address, cx, true);
    }
  }

  resume(address, cx) {
    if (!this.busy.has(address)) this.settle(address, cx, true);
  }

  settle(address, cx, press) {
    this.busy.add(address);
    this.since.set(address, Date.now());
    cx.spawn(async () => {
      try {
        if (press) await hc(["keys", address, "enter"]);
        await hc(["label", address, `${PAUSED_LABEL}=`]);
      } catch {}
      this.busy.delete(address);
    });
  }

  check(cx) {
    const now = Date.now();
    const shown = focused()?.terminal;
    const list = agents();
    for (const a of list) {
      const state = `${a.status}|${a.address === shown}`;
      if (this.seen.get(a.address) !== state || a.address === shown) {
        this.seen.set(a.address, state);
        this.since.set(a.address, now);
      }
    }
    const live = new Set(list.map((a) => a.address));
    for (const address of this.since.keys()) if (!live.has(address)) { this.since.delete(address); this.seen.delete(address); }
    const minutes = pauseMinutes();
    if (!minutes || this.pausing) return;
    const byAddress = new Map(terminals().map((t) => [t.address, t]));
    const due = list.find((a) => {
      const t = byAddress.get(a.address);
      return t && !a.address.includes("/") && (a.status === "idle" || a.status === "done") && a.address !== shown
        && isClaude(t.foreground) && Number.isInteger(t.pid) && !t.labels?.[PAUSED_LABEL] && !t.labels?.["herdr.probe"]
        && now - (this.since.get(a.address) ?? now) >= minutes * 60_000;
    });
    if (!due) return;
    this.pausing = true;
    cx.spawn(async (cx) => {
      try { await this.pause(byAddress.get(due.address), cx); } catch {}
      // Tried: whether it paused or not, it waits another round before the next try.
      this.since.set(due.address, Date.now());
      this.pausing = false;
    });
  }

  async pause(t, cx) {
    const address = t.address;
    const claude = t.foreground;
    const id = await claudeSessionId(t, claude.pid);
    if (!id) return false;
    const { processes } = await processScan({ roots: [t.pid] });
    const me = processes.find((p) => p.pid === claude.pid);
    const kind = shellKind(processes.find((p) => p.pid === me?.parent));
    if (!me || !kind) return false;
    // A command it started itself (a dev server, a background job) would end with it.
    if (processes.some((p) => p.parent === me.pid && isToolCommand(p))) return false;
    // A message being typed would be lost.
    const screen = (await hc(["read", address, "--lines", "40"])).stdout ?? "";
    if (draftOf(screen)) return false;
    // Still idle and unseen, now that the checks are done.
    const now = agents().find((a) => a.address === address);
    if (!now || (now.status !== "idle" && now.status !== "done") || focused()?.terminal === address) return false;
    const line = resumeLine(kind, [...keptFlags(claude.argv ?? []), "--resume", id]);
    this.busy.add(address);
    try {
      // The first Ctrl+C clears its input, the second ends it.
      await hc(["keys", address, "ctrl+c"]);
      await cx.sleep(400);
      await hc(["keys", address, "ctrl+c"]);
      let ended = false;
      for (let i = 0; i < 20 && !ended; i++) {
        await cx.sleep(300);
        ended = !isClaude(terminal(address)?.foreground);
      }
      if (!ended) return false;
      await hc(["label", address, `${PAUSED_LABEL}=${id}`]);
      await hc(["send", address, line]);
      return true;
    } finally {
      this.busy.delete(address);
    }
  }
}
