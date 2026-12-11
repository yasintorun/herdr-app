// What each project runs: the agents in its terminals, and the work they and
// their shells started (dev servers, renders, scripts), each with what it
// costs. One native scan (processScan) every few seconds while the window
// shows, and a process's command line is read once: the list costs a few
// tens of milliseconds per scan, nothing in between.
//
// A run is a job: the first program a shell started (`npm run dev`, an
// `ffmpeg` render), with everything under it. Shells and console hosts are
// only containers. An agent's own helpers (its MCP servers, its search
// tools) are part of the agent, not runs of their own. A run that outlives
// its terminal (the tab closed, the agent exited) stays listed under its
// project while it runs, and so does a server found working in a project's
// folder that no Herdr terminal started.

import { processScan, processStop, terminals, spaces, panes, settings, window, home, exec, notify, shared } from "herdr";

export const RUN_SORT_KEY = "runs.sort";
export const RUN_SORTS = { ram: { label: "Memory", icon: "layers" }, cpu: { label: "CPU", icon: "monitor" }, name: { label: "Name", icon: "file-text" } };
export const runSort = () => (RUN_SORTS[shared(RUN_SORT_KEY)] ? shared(RUN_SORT_KEY) : "ram");

export const SCAN_MS = 5000;
const FIRST_SCAN_MS = 1500;
// A shell an agent starts this soon after itself is its own plumbing (an MCP server's launcher).
const AGENT_STARTUP_MS = 20000;
// Quick commands come and go between scans: a run shows once it has lasted this long (servers at once).
const SETTLE_MS = 3000;
const KNOWN_KEY = "runs.known";
const KNOWN_MAX = 200;

const SHELLS = new Set(["cmd", "powershell", "pwsh", "bash", "sh", "zsh", "fish", "nu", "dash", "ksh", "tcsh", "wsl", "wslhost", "winpty-agent", "env", "start"]);
const HOSTS = new Set(["conhost", "openconsole"]);
// Agents by executable, and by the package a node agent runs from.
const AGENTS = new Set(["claude", "codex", "gemini", "opencode", "cursor-agent", "aider", "agy", "qwen", "amp", "droid", "copilot", "crush", "goose"]);
const AGENT_PACKAGES = /[\\/](@anthropic-ai[\\/]claude-code|@openai[\\/]codex|@google[\\/]gemini-cli|opencode-ai|@qwen-code[\\/]qwen-code|@sourcegraph[\\/]amp)[\\/]/i;
// Launchers: named after what they start, when they started something.
const LAUNCHERS = new Set(["npm", "npx", "pnpm", "pnpx", "yarn", "bunx", "uv", "uvx", "pipx", "cmd", "sh", "bash", "pwsh", "powershell", "nodemon", "concurrently", "turbo", "nx", "cross-env", "dotenv"]);
// Tools named by themselves alone: a render's thirty flags say less than "ffmpeg".
const PLAIN = new Set(["ffmpeg", "ffprobe", "ffplay", "magick", "convert", "blender", "gs", "gswin64c", "handbrakecli", "sox", "lame", "yt-dlp", "whisper", "7z", "rg", "ssh", "scp", "rsync", "curl", "wget", "adb", "emulator"]);
// Tools named with their subcommand: "npm run dev", "cargo build", "docker compose up".
const WITH_SUBCOMMAND = new Set(["npm", "pnpm", "yarn", "bun", "cargo", "go", "docker", "podman", "git", "gradle", "gradlew", "mvn", "dotnet", "pip", "pip3", "uv", "poetry", "pipenv", "deno", "expo", "flutter", "dart", "make", "terraform", "kubectl", "gh", "az", "aws", "gcloud", "firebase", "vercel", "supabase", "prisma", "drizzle-kit", "next", "nuxt", "vite", "astro", "remix", "wrangler", "eas", "jest", "vitest", "playwright"]);
// What a scan looks for outside the terminals: heavy work that listens on no port.
export const WORKER_NAMES = ["ffmpeg", "magick", "blender", "handbrakecli", "gswin64c", "sox", "yt-dlp", "whisper"];

const stem = name => (name ?? "").toLowerCase().replace(/\.exe$/, "");

// Windows command-line splitting (CommandLineToArgvW's rules for quotes and backslashes).
export function splitCommand(line) {
  const args = [];
  let word = "", started = false, quoted = false;
  for (let i = 0; i < (line ?? "").length; i++) {
    const c = line[i];
    if (c === "\\") {
      let slashes = 0;
      while (line[i] === "\\") { slashes++; i++; }
      if (line[i] === "\"") {
        word += "\\".repeat(Math.floor(slashes / 2));
        if (slashes % 2) word += "\"";
        else { quoted = !quoted; }
        started = true;
      } else {
        word += "\\".repeat(slashes);
        i--;
        started = true;
      }
    } else if (c === "\"") {
      quoted = !quoted;
      started = true;
    } else if (!quoted && (c === " " || c === "\t")) {
      if (started) args.push(word);
      word = "";
      started = false;
    } else {
      word += c;
      started = true;
    }
  }
  if (started) args.push(word);
  return args;
}

const flag = arg => arg.startsWith("-");
const word = arg => /^[A-Za-z][\w:.-]*$/.test(arg ?? "");
// Flags that take the next argument as their value, so it isn't the script or the subcommand.
const VALUED = new Set(["-r", "--require", "--import", "--loader", "-e", "--eval", "-p", "--package", "-c", "--cwd", "--prefix", "-C", "--filter", "-F", "--workspace", "-w", "--config", "-W", "-X", "--project"]);

function positionals(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (VALUED.has(args[i])) { i++; continue; }
    if (flag(args[i])) continue;
    out.push(args[i]);
  }
  return out;
}

function normalizePath(path) {
  const parts = [];
  for (const part of path.split(/[\\/]+/)) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return parts;
}

// "C:\...\node_modules\.bin\..\vite\bin\vite.js" -> "vite"; "@masterskills/cli" -> "masterskills".
function packageOf(path) {
  const parts = normalizePath(path);
  const at = parts.map(p => p.toLowerCase()).lastIndexOf("node_modules");
  if (at < 0 || at + 1 >= parts.length) return null;
  const first = parts[at + 1];
  if (first.startsWith("@") && parts[at + 2]) return first.slice(1) === "anthropic-ai" ? "claude" : `${first.slice(1)}`;
  return first;
}

const base = path => normalizePath(path).at(-1) ?? path;
const GENERIC_SCRIPT = /^(index|main|server|app|cli|run|start)\.(m?[jt]s|cjs|py)$/i;

function scriptName(path) {
  const parts = normalizePath(path);
  const file = parts.at(-1) ?? path;
  // "src/server.ts" says more than "server.ts"; a package's own file says what the package is.
  return GENERIC_SCRIPT.test(file) && parts.length > 1 ? `${parts.at(-2)}/${file}` : file;
}

function withSubcommand(tool, args, depth = 1) {
  const rest = positionals(args);
  const parts = [tool];
  for (const arg of rest) {
    if (parts.length > depth || !word(arg)) break;
    parts.push(arg);
    // "npm run dev", "docker compose up", "uv run app": one more after these.
    if (["run", "exec", "x", "compose", "dlx", "tool", "workspace"].includes(arg)) depth++;
  }
  return parts.join(" ");
}

// What a node (or bun, deno) process runs.
function nodeName(args) {
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    if (VALUED.has(args[i])) { i++; continue; }
    if (!flag(args[i])) { rest.push(...args.slice(i)); break; }
  }
  const script = rest[0];
  if (!script) return null;
  const file = base(script).toLowerCase();
  if (file === "npm-cli.js") return withSubcommand("npm", rest.slice(1));
  if (file === "npx-cli.js") return npxName(rest.slice(1));
  if (/^pnpm\.c?js$/.test(file)) return withSubcommand("pnpm", rest.slice(1));
  if (/^yarn\.c?js$/.test(file)) return withSubcommand("yarn", rest.slice(1));
  const pkg = packageOf(script);
  if (pkg) return WITH_SUBCOMMAND.has(pkg) || ["expo", "next", "vite", "astro", "nuxt", "remix"].includes(pkg) ? withSubcommand(pkg, rest.slice(1)) : pkg;
  return scriptName(script);
}

function npxName(args) {
  const rest = positionals(args);
  if (!rest.length) return "npx";
  const pkg = rest[0].replace(/(.)@[^/]*$/, "$1").replace(/^@[^/]+\//, "");
  return [pkg, ...rest.slice(1, 2).filter(word)].join(" ");
}

function pythonName(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-m" && args[i + 1]) return withSubcommand(args[i + 1], args.slice(i + 2));
    if (args[i] === "-c") return "python -c";
    if (flag(args[i])) continue;
    const script = args[i];
    // A console script (uv tools, venvs): its wrapper's name is the tool's.
    if (/[\\/](scripts|bin)[\\/][^\\/]+(\.exe)?$/i.test(script)) return stem(base(script));
    return scriptName(script);
  }
  return null;
}

function javaName(args) {
  const jar = args.indexOf("-jar");
  if (jar >= 0 && args[jar + 1]) return base(args[jar + 1]);
  const main = positionals(args.filter((a, i) => !(args[i - 1] === "-cp" || args[i - 1] === "-classpath")))[0];
  return main ? main.split(".").at(-1) : null;
}

function dotnetName(args) {
  const first = positionals(args)[0];
  if (first && /\.dll$/i.test(first)) return base(first).replace(/\.dll$/i, "");
  return withSubcommand("dotnet", args);
}

/** A short, telling name for a process: "vite", "npm run dev", "ffmpeg", "server.ts". */
export function friendlyName(proc) {
  const exe = stem(proc.name);
  const all = splitCommand(proc.command ?? "");
  const args = all.slice(1);
  let name = null;
  if (["node", "bun", "deno", "tsx", "ts-node"].includes(exe)) name = nodeName(args);
  else if (/^(python\d*(\.\d+)?|pythonw|py)$/.test(exe)) name = pythonName(args);
  else if (exe === "java" || exe === "javaw") name = javaName(args);
  else if (exe === "dotnet") name = dotnetName(args);
  else if (exe === "npx" || exe === "pnpx" || exe === "bunx") name = npxName(args);
  else if (exe === "uvx") name = npxName(args);
  else if (exe === "cmd") {
    const at = args.findIndex(a => /^\/[ck]$/i.test(a));
    const inner = at >= 0 ? args.slice(at + 1).join(" ").replace(/\^(.?)/g, "$1") : "";
    if (inner) name = friendlyName({ name: splitCommand(inner)[0] ?? "cmd", command: inner });
  } else if (PLAIN.has(exe)) name = exe;
  else if (WITH_SUBCOMMAND.has(exe)) name = withSubcommand(exe, args);
  return name || (proc.name ?? "").replace(/\.exe$/i, "") || "?";
}

function isAgent(proc) {
  return AGENTS.has(stem(proc.name)) || AGENT_PACKAGES.test(proc.command ?? "");
}

const isShell = proc => SHELLS.has(stem(proc.name));
const isHost = proc => HOSTS.has(stem(proc.name));
const key = proc => `${proc.pid}:${proc.started}`;

/** terminal address -> the space it belongs to: its label, else the tab showing it, else its parent's. */
export function spacesOfTerminals(all) {
  const byTab = new Map(spaces().flatMap(s => (s.tabs ?? []).map(tab => [tab.id, s.id])));
  const shown = new Map(panes().filter(p => p.terminal).map(p => [p.terminal, byTab.get(p.tab)]));
  const byAddress = new Map(all.map(t => [t.address, t]));
  const found = new Map();
  const spaceOf = (t, depth = 0) => {
    if (!t || depth > 8) return null;
    if (found.has(t.address)) return found.get(t.address);
    const space = t.labels?.["herdr.space"] || shown.get(t.address) || spaceOf(byAddress.get(t.parent), depth + 1);
    found.set(t.address, space ?? null);
    return space ?? null;
  };
  for (const t of all) spaceOf(t);
  return found;
}

/** Folders whose processes are told by where they work: projects', not the home folder or a drive. */
function projectFolders() {
  const own = (home() ?? "").replace(/[\\/]+$/, "").toLowerCase();
  return spaces().filter(s => !s.machine && s.folder).map(s => ({ space: s.id, folder: s.folder }))
    .filter(({ folder }) => {
      const plain = folder.replace(/[\\/]+$/, "").toLowerCase();
      return plain !== own && !/^[a-z]:$/.test(plain) && plain !== "";
    });
}

function readKnown() {
  try {
    const list = JSON.parse(localStorage.getItem(KNOWN_KEY) ?? "[]");
    return new Map((Array.isArray(list) ? list : []).filter(k => k && Number.isInteger(k.pid) && Number.isFinite(k.started) && typeof k.space === "string")
      .map(k => [`${k.pid}:${k.started}`, k]));
  } catch { return new Map(); }
}

/** Opens a local address in the browser. */
export function openPort(port) {
  const url = `http://localhost:${port}`;
  const platform = window()?.platform;
  if (platform === "windows") exec("rundll32", ["url.dll,FileProtocolHandler", url]);
  else exec(platform === "macos" ? "open" : "xdg-open", [url]);
}

export class RunScanner {
  constructor(cx, persist, onChange) {
    this.persist = persist;
    this.onChange = onChange;
    this.scanning = false;
    this.cpus = 1;
    this.samples = new Map(); // pid:started -> { cpuMs, at }
    this.known = persist ? readKnown() : new Map(); // pid:started -> { pid, started, space, terminal, name }
    this.agentCost = new Map(); // terminal address -> { ramBytes, cpuPercent }
    this.runs = []; // [{ key, pid, started, space, terminal, name, ports, ramBytes, cpuPercent, command, detached, root }]
    this.stopping = new Set(); // keys being stopped: hidden until the scan agrees
    this.lastKey = "";
    if (persist) {
      cx.timer.after(FIRST_SCAN_MS, cx => this.tick(cx));
      cx.timer.every(SCAN_MS, cx => this.tick(cx));
    }
  }

  tick(cx) {
    if (this.scanning || !window()?.visible) return;
    const local = settings()?.wsl ? new Set() : new Set(spaces().filter(s => !s.machine).map(s => s.id));
    const all = terminals();
    const live = all.filter(t => t.state === "live" && Number.isInteger(t.pid));
    const spaceOf = spacesOfTerminals(all);
    const owners = new Map(); // root pid -> its terminal
    for (const t of live) {
      const space = spaceOf.get(t.address);
      if (space && local.has(space)) owners.set(t.pid, { address: t.address, space, foreground: t.foreground?.pid ?? null });
    }
    const folders = projectFolders();
    if (!owners.size && !folders.length && !this.known.size) {
      if (this.runs.length || this.agentCost.size) { this.runs = []; this.agentCost = new Map(); cx.notify(); }
      return;
    }
    this.scanning = true;
    cx.spawn(async (cx) => {
      try {
        const found = await processScan({
          roots: [...owners.keys()],
          known: [...this.known.values()].map(({ pid, started }) => ({ pid, started })),
          folders: folders.map(f => f.folder),
          names: WORKER_NAMES,
        });
        this.apply(found, owners, folders);
      } catch {}
      this.scanning = false;
      const next = this.runs.map(r => [r.key, r.ports.join("+"), Math.round(r.ramBytes / 1048576), Math.round(r.cpuPercent ?? -1), r.detached].join(":")).join(",")
        + "|" + [...this.agentCost].map(([a, c]) => `${a}:${Math.round(c.ramBytes / 1048576)}:${Math.round(c.cpuPercent ?? -1)}`).join(",");
      if (next !== this.lastKey) { this.lastKey = next; cx.notify(); this.onChange?.(); }
    });
  }

  apply({ cpus, processes }, owners, folders) {
    this.cpus = Math.max(1, cpus || 1);
    const now = Date.now();
    const samples = new Map();
    const byPid = new Map();
    const children = new Map();
    for (const p of processes) {
      byPid.set(p.pid, p);
      const sample = this.samples.get(key(p));
      p.cpuPercent = sample && now > sample.at && p.cpuMs >= sample.cpuMs ? ((p.cpuMs - sample.cpuMs) / (now - sample.at)) * 100 / this.cpus : null;
      samples.set(key(p), { cpuMs: p.cpuMs, at: now });
    }
    this.samples = samples;
    for (const p of processes) {
      if (p.pid === p.root || !byPid.has(p.parent)) continue;
      if (!children.has(p.parent)) children.set(p.parent, []);
      children.get(p.parent).push(p);
    }
    const subtree = p => [p, ...(children.get(p.pid) ?? []).flatMap(subtree)];
    const cost = list => ({
      ramBytes: list.reduce((sum, p) => sum + (p.ramBytes || 0), 0),
      cpuPercent: list.some(p => p.cpuPercent != null) ? list.reduce((sum, p) => sum + (p.cpuPercent ?? 0), 0) : null,
    });

    const runs = [];
    const agentCost = new Map();
    const job = (root, place) => {
      const all = subtree(root);
      // Named after the process doing the work: the one that listens, else the one a launcher started.
      let doer = all.find(p => p.ports?.length);
      if (!doer) {
        doer = root;
        for (let next = doer; next; ) {
          const kids = (children.get(next.pid) ?? []).filter(k => !isHost(k));
          if (!LAUNCHERS.has(stem(next.name)) && !(isShell(next))) break;
          if (kids.length !== 1) break;
          next = kids[0];
          doer = next;
        }
      }
      const ports = [...new Set(all.flatMap(p => p.ports ?? []))].sort((a, b) => a - b);
      runs.push({
        key: key(root), pid: root.pid, started: root.started, root: root.root, ports, name: friendlyName(doer),
        command: doer === root ? root.command : [root.command, doer.command].filter(Boolean).join("\n→ "),
        ...cost(all), ...place,
      });
    };
    // Below a shell: each program it started is a job; nested shells are only containers.
    const underShell = (shell, place) => {
      for (const kid of children.get(shell.pid) ?? []) {
        if (isHost(kid)) continue;
        if (isShell(kid)) underShell(kid, place);
        else if (isAgent(kid)) continue;
        else job(kid, place);
      }
    };

    for (const [pid, owner] of owners) {
      const root = byPid.get(pid);
      if (!root) continue;
      const place = { space: owner.space, terminal: owner.address, detached: false };
      const agent = (owner.foreground && byPid.get(owner.foreground) && isAgent(byPid.get(owner.foreground)) ? byPid.get(owner.foreground) : null)
        ?? subtree(root).find(isAgent);
      if (agent) {
        // The agent with its plumbing: MCP servers and helpers it started with itself or calls directly.
        const plumbing = [agent];
        for (const kid of children.get(agent.pid) ?? []) {
          const toolShell = isShell(kid) && kid.started - agent.started > AGENT_STARTUP_MS && !/\bmcp\b/i.test(kid.command ?? "");
          if (toolShell) underShell(kid, place);
          else plumbing.push(...subtree(kid));
        }
        agentCost.set(owner.address, cost(plumbing));
      }
      if (isShell(root)) underShell(root, place);
      else if (root !== agent && !isAgent(root)) job(root, place);
    }

    // Found again after its terminal let go of it, or found working in a project's folder.
    for (const p of processes) {
      if (p.pid !== p.root || owners.has(p.pid)) continue;
      const remembered = this.known.get(key(p));
      const space = remembered?.space ?? (p.folder != null ? folders[p.folder]?.space : null);
      if (!space) continue;
      if (isShell(p)) underShell(p, { space, terminal: null, detached: true });
      else job(p, { space, terminal: null, detached: true });
    }

    // Remember the runs terminals hold, so they stay listed if the terminal goes first.
    const known = new Map();
    for (const r of runs) {
      if (r.terminal || this.known.has(r.key)) known.set(r.key, { pid: r.pid, started: r.started, space: r.space, name: r.name });
    }
    const changed = known.size !== this.known.size || [...known.keys()].some(k => !this.known.has(k));
    this.known = new Map([...known].slice(-KNOWN_MAX));
    if (this.persist && changed) localStorage.setItem(KNOWN_KEY, JSON.stringify([...this.known.values()]));

    for (const k of this.stopping) if (!runs.some(r => r.key === k)) this.stopping.delete(k);
    this.runs = runs.filter(r => (r.ports.length || now - r.started >= SETTLE_MS) && !this.stopping.has(r.key));
    this.agentCost = agentCost;
  }

  /** Ends a run and what runs under it. */
  stop(run, cx) {
    this.stopping.add(run.key);
    this.runs = this.runs.filter(r => r.key !== run.key);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await processStop(run.pid, run.started);
      } catch (error) {
        this.stopping.delete(run.key);
        notify({ title: `Could not stop ${run.name}`, body: String(error?.message ?? error), level: "error" });
      }
      cx.notify();
    });
  }
}

export function formatRam(bytes) {
  if (!bytes) return null;
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

export function formatCpu(percent) {
  if (percent == null) return null;
  if (percent < 0.1) return "0%";
  return percent >= 10 ? `${Math.round(percent)}%` : `${percent.toFixed(1)}%`;
}
