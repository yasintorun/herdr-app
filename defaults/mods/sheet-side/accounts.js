// Claude accounts: which one new terminals run under (one for everything, or
// one per project group), who each account is and how much of its limits is
// used, and adding or removing accounts.
//
// Two kinds can be added:
//  - "login": the claude CLI signs in inside the account's own folder
//    (<app home>/claude-accounts/<id>). A full login, so Anthropic answers who
//    it is and how much of its limits is used.
//  - "token": a `claude setup-token` token, kept in the OS keychain. It can run
//    Claude and nothing else: asked who it belongs to or how much is used,
//    Anthropic answers 403 (the token lacks `user:profile`). Such an account
//    shows what was typed in for it, and no usage.
// SYSTEM is neither: this computer's own Claude login.
//
// Everything is plain shared state, so every copy of the mod draws from it
// without loading anything, and the app applies it when a terminal starts
// (src/accounts.rs reads the same keys). Nothing here touches a running
// terminal: it keeps the account it started with (its `herdr.account` label).
//
// The list is a popup, and a popup's tasks stop with it when it closes. So
// what must finish (asking Anthropic, signing in) is done by the sidebar's
// foot, which is always there: the list leaves it a note (TODO_KEY).

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import {
  accountSecretDelete, accountSecretGet, accountSecretSet, agents, appHome, checking, closeOverlay, exec, hc, home, notify, openOverlay,
  panes, props, readTextFile, run, runAsAccount, setShared, shared, spaces, terminals, window,
} from "herdr";
import { exists, mkdir, readdir, rmdir, unlink } from "fs/promises";

export const SYSTEM = "system";
const LIST_KEY = "account.list"; // [{ id, kind: "login" | "token", label, email }]: no secrets
const GLOBAL_KEY = "account.global"; // the account for every terminal; unset: SYSTEM
const GROUPS_KEY = "account.groups"; // { [group id]: account id or SYSTEM }
const INFO_KEY = "account.info"; // { [account id]: what Anthropic last said about it }
const SIGNIN_KEY = "account.signin"; // the sign-in in flight: { id, terminal, overlay }
const TODO_KEY = "account.todo"; // what the list asks of the foot: { signin: { email }, refresh: { at, maxAge }, continue: { pane, account }, check: { id } }
const FOLDERS_KEY = "account.login_folders"; // { version, ok, at }: see checkLoginFolders
const TREE_KEY = "project.group_tree";

const API = "https://api.anthropic.com";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const REFRESH_MS = 10 * MINUTE; // how old a reading may get while the window is shown
const OPEN_REFRESH_MS = MINUTE; // and when the accounts list is opened
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

const slash = (path) => path.replace(/\\/g, "/");
const foldersRoot = () => `${slash(appHome())}/claude-accounts`;
const accountFolder = (id) => `${foldersRoot()}/${id}`;
const makeId = () => `acc${Math.random().toString(36).slice(2, 10)}`;
const secretKey = (id) => `claude:${id}`;
const quote = (text) => `'${String(text).replace(/'/g, "''")}'`; // a PowerShell string

// ---- The list and the choice ----

export function accountList() {
  const list = shared(LIST_KEY);
  return (Array.isArray(list) ? list : [])
    .filter((a) => a && typeof a.id === "string" && ID.test(a.id))
    .map((a) => ({
      id: a.id,
      kind: a.kind === "login" ? "login" : "token",
      label: String(a.label || a.email || "Claude account"),
      email: typeof a.email === "string" && a.email ? a.email : null,
    }));
}

// The list used to live in accounts.json, written by a mod of its own: brought
// over once. A file that can't be read is left where it is.
async function importOldList() {
  if (Array.isArray(shared(LIST_KEY))) return;
  const file = `${slash(appHome())}/accounts.json`;
  let old = [];
  try {
    const raw = await readTextFile(file);
    const list = raw === null ? [] : JSON.parse(raw)?.accounts;
    old = (Array.isArray(list) ? list : []).filter((a) => a && typeof a.id === "string" && ID.test(a.id))
      .map((a) => ({ id: a.id, kind: "token", label: String(a.label || a.id), email: typeof a.email === "string" && a.email ? a.email : null }));
  } catch { return; }
  setShared(LIST_KEY, old);
  try { await unlink(file); } catch {}
}

export const globalAccount = () => {
  const id = shared(GLOBAL_KEY);
  return typeof id === "string" && id ? id : SYSTEM;
};
const groupAccounts = () => shared(GROUPS_KEY) ?? {};
export const groupAccount = (group) => groupAccounts()[group] ?? null;

// `id`: an account, SYSTEM, or null for "the global account" (whatever applies above this group).
export function setGroupAccount(group, id) {
  const groups = { ...groupAccounts() };
  if (id === null) delete groups[group];
  else groups[group] = id;
  setShared(GROUPS_KEY, groups);
}

function groupPath(tree, id) {
  const names = [];
  for (let cur = tree.find((g) => g.id === id), steps = 0; cur && steps <= tree.length; cur = tree.find((g) => g.id === cur.parent), steps++) names.unshift(cur.name);
  return names.join(" / ");
}

// The groups that name `account` as their own, by path ("Me / Apps").
function groupsUsing(account) {
  const tree = shared(TREE_KEY) ?? [];
  return Object.entries(groupAccounts()).filter(([group, id]) => id === account && tree.some((g) => g.id === group)).map(([group]) => groupPath(tree, group));
}

// How many Claude agents run under each account now: { [account id]: count }.
function claudeAgentsByAccount() {
  const account = new Map(terminals().map((t) => [t.address, t.labels?.["herdr.account"] || SYSTEM]));
  const counts = {};
  const probes = new Set(terminals().filter((t) => t.labels?.[PROBE_LABEL]).map((t) => t.address));
  for (const a of agents()) {
    if (a.program?.key !== "claude" || probes.has(a.address)) continue;
    const id = account.get(a.address) ?? SYSTEM;
    counts[id] = (counts[id] ?? 0) + 1;
  }
  return counts;
}

// ---- What Anthropic says about a login ----

async function readJson(path) {
  try {
    const raw = await readTextFile(path);
    return raw === null ? null : JSON.parse(raw);
  } catch { return null; }
}

async function readLogin(folder) {
  const login = (await readJson(`${folder}/.credentials.json`))?.claudeAiOauth;
  if (!login?.accessToken) return null;
  return {
    token: login.accessToken, expiresAt: Number(login.expiresAt) || 0, endsAt: Number(login.refreshTokenExpiresAt) || null,
    uuid: login.accountUuid ?? null, tier: login.rateLimitTier ?? login.subscriptionType ?? null,
  };
}

// Who a Claude config file says is signed in. Claude Code corrects it whenever
// it runs, so with more than one account in use it names the last one run:
// used only where the login itself can't be read.
async function identityOnDisk(configFile) {
  const who = (await readJson(configFile))?.oauthAccount;
  if (!who) return null;
  return { uuid: who.accountUuid ?? null, email: who.emailAddress ?? null, name: who.displayName ?? null, plan: who.planDisplayName ?? null };
}

async function ask(path, token) {
  const response = await fetch(API + path, { headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" } });
  let body = null;
  try { body = await response.json(); } catch {}
  return { status: response.status, body };
}

const clamp = (n) => Math.max(0, Math.min(100, n));
const tidyTier = (tier) => String(tier ?? "").replace(/^default_claude_/, "").replace(/_/g, " ").trim().replace(/\b\w/g, (c) => c.toUpperCase()) || null;
const severityOf = (percent, stated) => ((stated && stated !== "normal") || percent >= 80 ? "high" : "normal");

// The usage answer as the bars to draw: the 5-hour session, the week, and any
// model's own weekly cap.
export function readLimits(usage) {
  if (!usage || typeof usage !== "object") return [];
  const all = Array.isArray(usage.limits) ? usage.limits : [];
  const stated = (kind) => all.find((l) => l?.kind === kind)?.severity;
  const time = (value) => { const at = Date.parse(value ?? ""); return Number.isFinite(at) ? at : null; };
  const used = (w) => (typeof w?.utilization === "number" ? w.utilization : null);
  const limits = [];
  const add = (key, label, percent, severity, resets) => limits.push({ key, label, percent: clamp(percent), severity: severityOf(percent, severity), resetsAt: time(resets) });
  const session = used(usage.five_hour);
  const week = used(usage.seven_day);
  // No 5-hour window is open until something is sent: none of it is used.
  if (session !== null) add("session", "5h", session, stated("session"), usage.five_hour.resets_at);
  else if (week !== null) add("session", "5h", 0, null, null);
  if (week !== null) add("week", "Week", week, stated("weekly_all"), usage.seven_day.resets_at);
  for (const l of all) {
    const model = typeof l?.scope === "string" ? l.scope : l?.scope?.model?.display_name;
    if (l?.kind === "weekly_scoped" && model && typeof l.percent === "number") add(`week:${model}`, String(model), l.percent, l.severity, l.resets_at);
  }
  return limits;
}

// ---- A token's limits, as Claude Code's own /status shows them ----

// Anthropic tells a setup-token its limits only through Claude Code. So the foot
// starts Claude hidden (no pane) under the token, opens /status on its Usage tab,
// reads the screen and ends it: one claude process for some seconds, no message
// sent. Lean: no MCP servers, hooks or plugins. In a folder Claude already
// trusts, since a new one would ask, and that is the person's to answer.
const TOKEN_REFRESH_MS = 30 * MINUTE; // while the window is shown
const TOKEN_OPEN_REFRESH_MS = 10 * MINUTE; // and when the accounts list is opened
const PROBE_ARGV = ["claude", "--setting-sources", "project", "--strict-mcp-config"];
const PROBE_LABEL = "herdr.probe";
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// "Resets Dec 12, 2am (Europe/Istanbul)" or "Resets 4:30pm (…)": the next such moment, local time.
export function resetTime(line, now = new Date()) {
  const m = /^Resets\s+(?:([A-Za-z]{3})[a-z]*\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i.exec(line ?? "");
  if (!m) return null;
  const hour = (Number(m[3]) % 12) + (m[5].toLowerCase() === "pm" ? 12 : 0);
  const month = m[1] ? MONTHS.indexOf(m[1].toLowerCase()) : now.getMonth();
  if (month < 0) return null;
  const at = new Date(now.getFullYear(), month, m[2] ? Number(m[2]) : now.getDate(), hour, Number(m[4] ?? 0));
  // A date long gone is next year's; a time already past today is tomorrow's.
  if (m[1] && at.getTime() < now.getTime() - DAY) at.setFullYear(at.getFullYear() + 1);
  else if (!m[1] && at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
  return at.getTime();
}

// The Usage tab as limits: each is a name, a bar ending in "N% used", then "Resets …".
export function statusLimits(screen, now = new Date()) {
  const lines = String(screen ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const limits = [];
  lines.forEach((line, i) => {
    const used = /(\d+(?:\.\d+)?)%\s+used/.exec(line);
    if (!used) return;
    const name = line.slice(0, used.index).replace(/[\u2580-\u259f\s]+$/u, "").trim() || lines[i - 1] || "";
    const model = /^Current week \((.+)\)$/i.exec(name)?.[1];
    const [key, label] = /^Current session/i.test(name) ? ["session", "5h"]
      : model && !/^all models$/i.test(model) ? [`week:${model}`, model]
      : /^Current week/i.test(name) ? ["week", "Week"] : [name, name];
    const percent = Number(used[1]);
    const resets = /^Resets\b/i.test(lines[i + 1] ?? "") ? resetTime(lines[i + 1], now) : null;
    limits.push({ key, label, percent: clamp(percent), severity: severityOf(percent, null), resetsAt: resets });
  });
  return limits;
}

// A folder Claude already trusts under this computer's settings: this window's projects first.
async function trustedFolder() {
  const projects = (await readJson(`${slash(home())}/.claude.json`))?.projects ?? {};
  const norm = (path) => slash(path).replace(/\/+$/, "").toLowerCase();
  // Claude keys a folder as it writes it now, "C:/x/y": a key with backslashes is from an older
  // Claude and no longer matches, so opening Claude there would ask again.
  const trusted = new Map(Object.entries(projects).filter(([path, v]) => v?.hasTrustDialogAccepted && !path.includes("\\")).map(([path]) => [norm(path), path]));
  const mine = spaces().filter((s) => !s.machine && s.folder).map((s) => trusted.get(norm(s.folder))).filter(Boolean);
  for (const path of [...mine, ...trusted.values()]) {
    try { if (await exists(path)) return path; } catch {}
  }
  return null;
}

const screenOf = async (terminal) => { try { return (await hc(["read", terminal])).stdout ?? ""; } catch { return ""; } };

// Polls the hidden screen until `done` says what it shows, or `ms` pass.
async function waitForScreen(cx, terminal, ms, done) {
  for (const until = Date.now() + ms; Date.now() < until; ) {
    await cx.sleep(700);
    const screen = await screenOf(terminal);
    const seen = done(screen);
    if (seen) return { seen, screen };
  }
  return { seen: null, screen: await screenOf(terminal) };
}

const REJECTED = /authentication rejected|\b401\b|invalid (api key|bearer|token)|token (has )?(expired|been revoked)|please run \/login/i;

async function checkToken(id, before, cx) {
  const kept = { limits: before?.limits ?? [], at: before?.at ?? null };
  const cwd = await trustedFolder();
  if (!cwd) return { ...kept, state: "error", message: "Open Claude once in a project and trust it: the check runs there" };
  let terminal;
  try {
    terminal = await runAsAccount(id, PROBE_ARGV, { cwd, labels: { [PROBE_LABEL]: "1" } });
  } catch (error) {
    return { ...kept, state: "error", message: String(error?.message ?? error) };
  }
  try {
    const ready = await waitForScreen(cx, terminal, 30_000, (screen) =>
      (/trust this folder/i.test(screen) && "trust") || (REJECTED.test(screen) && "rejected") || (/^\s*❯/m.test(screen) && "ready"));
    if (ready.seen === "trust") return { ...kept, state: "error", message: "Claude asked to trust the folder it was opened in" };
    if (!ready.seen) return { ...kept, state: "error", message: "Claude didn't start in time" };
    await hc(["send", terminal, "/status"]);
    await cx.sleep(1200);
    // /status opens on its Status tab; Usage is two to the right.
    await hc(["keys", terminal, "right"]);
    await cx.sleep(300);
    await hc(["keys", terminal, "right"]);
    const usage = await waitForScreen(cx, terminal, 20_000, (screen) =>
      (/%\s+used/.test(screen) && "limits") || (/No usage limits to show/i.test(screen) && "none"));
    const tabs = usage.screen.search(/Settings\s+Status/);
    const limits = usage.seen === "limits" ? statusLimits(tabs < 0 ? usage.screen : usage.screen.slice(tabs)) : [];
    if (limits.length) return { state: "ok", at: Date.now(), limits };
    if (ready.seen === "rejected" || REJECTED.test(usage.screen)) return { ...kept, state: "rejected" };
    if (usage.seen === "none") return { ...kept, state: "no-usage" };
    return { ...kept, state: "error", message: "Claude's /status showed no limits" };
  } finally {
    try { await hc(["kill", terminal]); } catch {}
    try { await hc(["rm", terminal]); } catch {}
  }
}

// Who a login is and how much of its limits is used. `before`: the last
// reading, kept where a new one can't be had. Nothing here renews a login:
// Claude Code does, whenever it runs under that account.
async function inspect(target, before) {
  const login = await readLogin(target.folder);
  if (!login) {
    // Signed in, with the login kept out of a file (the macOS Keychain): who it is, no usage.
    const who = await identityOnDisk(target.config);
    return who ? { ...who, state: "unreadable", limits: [] } : { state: "signed-out", limits: [] };
  }
  const same = before?.uuid && before.uuid === login.uuid ? before : null;
  // An account's folder was written by its sign-in alone, so its config file
  // names the right account. This computer's names whichever account ran last.
  const own = same || target.id === SYSTEM ? null : await identityOnDisk(target.config);
  const kept = {
    uuid: login.uuid ?? own?.uuid ?? null, email: same?.email ?? own?.email ?? null, name: same?.name ?? own?.name ?? null,
    plan: same?.plan ?? own?.plan ?? tidyTier(login.tier),
    profileAt: same?.profileAt ?? null, limits: same?.limits ?? [], at: same?.at ?? null, endsAt: login.endsAt,
  };
  if (login.endsAt && login.endsAt < Date.now()) return { ...kept, state: "ended" };
  if (login.expiresAt && login.expiresAt < Date.now() + 30_000) return { ...kept, state: "stale" };
  let usage;
  try { usage = await ask("/api/oauth/usage", login.token); } catch { return { ...kept, state: "error", message: "Anthropic can't be reached" }; }
  if (usage.status === 401) return { ...kept, state: "stale" };
  if (usage.status === 403) return { ...kept, state: "no-usage" };
  if (usage.status !== 200) return { ...kept, state: "error", message: `Anthropic answered ${usage.status}` };
  let who = kept;
  if (!kept.email || !kept.profileAt || Date.now() - kept.profileAt > DAY) {
    let profile = null;
    try { profile = await ask("/api/oauth/profile", login.token); } catch {}
    if (profile?.status === 200) {
      who = {
        ...kept, uuid: profile.body?.account?.uuid ?? login.uuid, email: profile.body?.account?.email ?? null,
        name: profile.body?.account?.display_name ?? null, plan: profile.body?.organization?.plan_display_name ?? kept.plan, profileAt: Date.now(),
      };
    }
  }
  return { ...who, state: "ok", at: Date.now(), limits: readLimits(usage.body) };
}

const accountInfo = () => shared(INFO_KEY) ?? {};
const targetOf = (id) => (id === SYSTEM
  ? { id, folder: `${slash(home())}/.claude`, config: `${slash(home())}/.claude.json` }
  : { id, folder: accountFolder(id), config: `${accountFolder(id)}/.claude.json` });

// One of each at a time. Only the foot runs them, so none is left set by a task that was stopped.
let refreshing = false;
let settling = false;
let checkingFolders = false;
const starting = new Set(); // sign-ins whose folder exists before anything refers to it

// Leaves the foot a note. It looks twice a second.
function askFoot(what) {
  setShared(TODO_KEY, { ...(shared(TODO_KEY) ?? {}), ...what });
}

// Asks about this computer's login and every signed-in account whose reading
// is older than `maxAge`. One request each (two the first time and once a
// day), none for token accounts, and never from render.
async function refreshInfo(maxAge, cx, only = null) {
  if (refreshing) return;
  refreshing = true;
  try {
    for (const id of only ? [] : [SYSTEM, ...accountList().filter((a) => a.kind === "login").map((a) => a.id)]) {
      const before = accountInfo()[id];
      if (before?.checkedAt && Date.now() - before.checkedAt < maxAge) continue;
      let after;
      try { after = await inspect(targetOf(id), before); } catch (error) { after = { ...before, state: "error", message: String(error?.message ?? error) }; }
      setShared(INFO_KEY, { ...accountInfo(), [id]: { ...after, checkedAt: Date.now() } });
    }
    const tokenAge = only ? 0 : maxAge <= OPEN_REFRESH_MS ? TOKEN_OPEN_REFRESH_MS : TOKEN_REFRESH_MS;
    for (const id of accountList().filter((a) => a.kind === "token" && (!only || a.id === only)).map((a) => a.id)) {
      const before = accountInfo()[id];
      if (before?.checkedAt && Date.now() - before.checkedAt < tokenAge) continue;
      setShared(INFO_KEY, { ...accountInfo(), [id]: { ...before, state: "checking" } });
      let after;
      try { after = await checkToken(id, before, cx); } catch (error) { after = { ...before, state: "error", message: String(error?.message ?? error) }; }
      setShared(INFO_KEY, { ...accountInfo(), [id]: { ...after, checkedAt: Date.now() } });
    }
    const logins = new Set(accountList().map((a) => a.id));
    const info = accountInfo();
    if (Object.keys(info).some((id) => id !== SYSTEM && !logins.has(id))) setShared(INFO_KEY, Object.fromEntries(Object.entries(info).filter(([id]) => id === SYSTEM || logins.has(id))));
  } finally {
    refreshing = false;
  }
}

// ---- Everything known about one account, ready to draw ----

export function describe(id, accounts = accountList(), info = accountInfo()) {
  const mine = info[id] ?? {};
  // A reading outlives its windows: one that has reset since says nothing about now.
  const limits = (mine.limits ?? []).filter((l) => l.resetsAt === null || l.resetsAt > Date.now());
  const read = { plan: mine.plan ?? null, limits, state: mine.state ?? null, at: mine.at ?? null, endsAt: mine.endsAt ?? null, message: mine.message ?? null };
  if (id === SYSTEM) return { id, kind: "system", title: mine.email ?? "This computer", detail: mine.email ? "This computer" : null, ...read };
  const account = accounts.find((a) => a.id === id);
  if (!account) return { id, kind: "missing", title: "Removed account", detail: null, plan: null, limits: [], state: null, at: null, endsAt: null, message: null };
  if (account.kind === "token") return { id, kind: "token", title: account.label, detail: account.email, ...read, plan: "Token", endsAt: null };
  const email = mine.email ?? account.email;
  const named = Boolean(email) && account.label !== email;
  return { id, kind: "login", title: named ? account.label : email ?? account.label, detail: named ? email : null, ...read };
}

// The limit closest to full: the one that decides whether to switch accounts.
export const fullestLimit = (limits) => limits.reduce((top, l) => (top === null || l.percent > top.percent ? l : top), null);
// An email's own part, for the narrow places a full one doesn't fit.
export const shortTitle = (title) => (EMAIL.test(title) ? title.slice(0, title.indexOf("@")) : title);

const limitColor = (t, limit) => (limit.severity === "normal" ? t.accent : t.blocked);

export function limitBar(t, limit, width) {
  return h_flex().w(width).h(4).flex_none().rounded_full().overflow_hidden().bg(t.border)
    .child(div().h_full().rounded_full().bg(limitColor(t, limit)).w(`${limit.percent}%`));
}

function spanText(ms) {
  const minutes = Math.max(1, Math.round(ms / MINUTE));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

// Claude Code ends a sign-in some days after it was made, and may end it a
// few days before the date the login carries: early enough to sign in again.
const endsSoon = (d) => Boolean(d.endsAt) && d.endsAt - Date.now() < 5 * DAY;

// Why an account shows no usage, or usage that isn't of now, in a few words.
function usageNote(d) {
  const last = d.at ? `Usage from ${spanText(Date.now() - d.at)} ago` : null;
  if (d.kind === "token") {
    switch (d.state) {
      case "ok": return d.limits.length ? null : "Claude's /status shows no limits for it";
      case "rejected": return "Anthropic rejects this token: it may be revoked or mistyped";
      case "no-usage": return "Claude's /status shows no limits for it";
      case "error": return [d.at ? `Limits from ${spanText(Date.now() - d.at)} ago` : null, d.message].filter(Boolean).join(" · ") || null;
      default: return "Checking with Claude…";
    }
  }
  switch (d.kind === "missing" ? "missing" : d.state) {
    case "missing": return "Pick another account for what uses this one";
    case "signed-out": return d.kind === "system" ? "Claude isn't signed in on this computer" : "Signed out";
    case "ended": return "This sign-in has ended";
    case "stale": return last ? `${last}: updates when Claude next runs with it` : "Usage shows once Claude runs with this account";
    case "no-usage": return "This login can't read its usage";
    case "unreadable": return "Usage can't be read: the login is in the keychain";
    case "error": return [last, d.message].filter(Boolean).join(" · ") || null;
    case "ok": return endsSoon(d) ? `This sign-in ends within ${spanText(d.endsAt - Date.now())}` : null;
    default: return "Checking…";
  }
}

// ---- Does the installed Claude Code keep a login in a folder of its own? ----

function claude(args, env) {
  if (window()?.platform === "windows") {
    const set = Object.entries(env).map(([name, value]) => `$env:${name} = ${quote(value)}; `).join("");
    return exec("powershell.exe", ["-NoProfile", "-Command", `${set}claude ${args.join(" ")}`], { timeout: 30_000 });
  }
  return exec("env", [...Object.entries(env).map(([name, value]) => `${name}=${value}`), "claude", ...args], { timeout: 30_000 });
}

// A signed-in account works by pointing Claude Code at the account's folder
// for its login only (CLAUDE_SECURESTORAGE_CONFIG_DIR). That variable isn't in
// Claude Code's documentation, so the installed version is asked, once a day
// and after an update: pointed at an empty folder it must report no login
// (or, on a computer without a login of its own, an account's folder must
// give it one). Otherwise such accounts would run as this computer without
// anyone noticing, and the list says so instead.
async function checkLoginFolders() {
  if (checkingFolders) return;
  const known = shared(FOLDERS_KEY);
  if (known?.at && Date.now() - known.at < DAY) return;
  checkingFolders = true;
  try {
    const version = (await claude(["--version"], {})).stdout.trim();
    if (!version) return;
    if (known?.version === version) { setShared(FOLDERS_KEY, { ...known, at: Date.now() }); return; }
    const signedIn = async (env) => { try { return JSON.parse((await claude(["auth", "status", "--json"], env)).stdout)?.loggedIn === true; } catch { return null; } };
    let ok = null;
    if (await signedIn({}) === true) {
      const probe = `${foldersRoot()}/.probe`;
      await mkdir(probe, { recursive: true });
      const empty = await signedIn({ CLAUDE_SECURESTORAGE_CONFIG_DIR: probe });
      if (empty !== null) ok = empty === false;
    } else {
      for (const a of accountList()) {
        if (a.kind !== "login" || !(await exists(`${accountFolder(a.id)}/.credentials.json`))) continue;
        const own = await signedIn({ CLAUDE_SECURESTORAGE_CONFIG_DIR: accountFolder(a.id) });
        if (own !== null) ok = own === true;
        break;
      }
    }
    if (ok !== null) setShared(FOLDERS_KEY, { version, ok, at: Date.now() });
  } catch {} finally {
    checkingFolders = false;
  }
}

// ---- Adding and removing ----

// An account's folder holds only what the claude CLI wrote into it. A link in
// it is removed as a link, never followed: readdir reports it as no directory.
async function removeTree(path) {
  if (!(await exists(path))) return;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = `${path}/${entry.name}`;
    if (entry.isDirectory()) await removeTree(child);
    else await unlink(child);
  }
  await rmdir(path);
}

// Listed first: a token never sits in the keychain with nothing naming it.
async function addToken(label, email, token) {
  const id = makeId();
  setShared(LIST_KEY, [...accountList(), { id, kind: "token", label, email: email || null }]);
  try {
    await accountSecretSet(secretKey(id), token);
  } catch (error) {
    setShared(LIST_KEY, accountList().filter((a) => a.id !== id));
    throw error;
  }
}

function renameAccount(id, label, email) {
  setShared(LIST_KEY, accountList().map((a) => (a.id === id ? { ...a, label, email: a.kind === "token" ? email || null : a.email } : a)));
}

// Everything that named `from` now names `to` (null: nothing, so the global account, or this computer).
function repoint(from, to) {
  if (shared(GLOBAL_KEY) === from) setShared(GLOBAL_KEY, to);
  const groups = groupAccounts();
  if (Object.values(groups).includes(from)) {
    setShared(GROUPS_KEY, Object.fromEntries(Object.entries(groups).flatMap(([group, id]) => (id !== from ? [[group, id]] : to ? [[group, to]] : []))));
  }
}

// What holds the login goes first: an account that can't be fully removed stays listed, to try again.
async function removeAccount(account) {
  if (account.kind === "token") await accountSecretDelete(secretKey(account.id));
  else await removeTree(accountFolder(account.id));
  setShared(LIST_KEY, accountList().filter((a) => a.id !== account.id));
  repoint(account.id, null);
  const info = accountInfo();
  if (info[account.id]) setShared(INFO_KEY, Object.fromEntries(Object.entries(info).filter(([id]) => id !== account.id)));
}

// ---- Signing in ----

async function endSignIn(pending) {
  try { await hc(["kill", pending.terminal]); } catch {}
  try { await hc(["rm", pending.terminal]); } catch {}
  try { closeOverlay(pending.overlay); } catch {}
  if (shared(SIGNIN_KEY)?.id === pending.id) setShared(SIGNIN_KEY, null);
}

// Runs the CLI's own sign-in (it opens the browser) with the new account's
// folder as its whole config folder, in a terminal the person can watch and
// answer. That folder then holds the login, and nothing of theirs was
// touched. settleSignIn makes it an account once the terminal ends.
async function beginSignIn(email) {
  if (settling) throw new Error("The last sign-in is still being finished. Try again in a moment.");
  const earlier = shared(SIGNIN_KEY);
  if (earlier) {
    await endSignIn(earlier);
    try { await removeTree(accountFolder(earlier.id)); } catch {}
  }
  const id = makeId();
  const folder = accountFolder(id);
  starting.add(id);
  await mkdir(folder, { recursive: true });
  const line = `claude auth login --claudeai${email ? ` --email ${quote(email)}` : ""}`;
  const argv = window()?.platform === "windows"
    ? ["powershell.exe", "-NoProfile", "-Command", `$env:CLAUDE_CONFIG_DIR = ${quote(folder)}; ${line}`]
    : ["env", `CLAUDE_CONFIG_DIR=${folder}`, "sh", "-c", line];
  let terminal = null;
  let problem = "";
  try {
    const started = await hc(["run", "--json", "--bg", "--no-parent", "--no-notify", "--label", `herdr.signin=${id}`, "--cwd", folder, "--", ...argv]);
    problem = started.stderr.trim();
    terminal = JSON.parse(started.stdout)?.address ?? null;
  } catch (error) { problem ||= String(error?.message ?? error); }
  if (!terminal) {
    try { await removeTree(folder); } catch {}
    starting.delete(id);
    throw new Error(problem || "Could not start the sign-in.");
  }
  const overlay = openOverlay({
    kind: "window", key: "claude-signin", width: 720, height: 420,
    layout: { type: "column", children: [
      { type: "block", size: { px: 34 }, content: { mod: "sheet-side", props: { menu: "signin" } } },
      { type: "block", content: { terminal } },
    ] },
  });
  setShared(SIGNIN_KEY, { id, terminal, overlay });
  starting.delete(id);
}

// Once the sign-in's terminal has ended, its folder either holds a login,
// which becomes an account, or the sign-in was given up and the folder goes.
// Called from the foot's timer: a mod isn't handed a task when a terminal ends.
async function settleSignIn() {
  const pending = shared(SIGNIN_KEY);
  if (!pending || settling) return;
  if (terminals().some((t) => t.address === pending.terminal && t.state === "live")) return;
  settling = true;
  try {
    const target = targetOf(pending.id);
    const found = await inspect(target, null);
    if (found.state === "signed-out") {
      // What the CLI said last, unless that is only its own waiting text.
      const waiting = /^(Opening browser|If the browser|https?:\/\/|Paste code here)/i;
      let said = "";
      try { said = (await hc(["read", pending.terminal, "--lines", "12"])).stdout.split("\n").map((l) => l.trim()).filter((l) => l && !waiting.test(l)).pop() ?? ""; } catch {}
      try { await removeTree(target.folder); } catch {}
      if (!pending.cancelled) notify({ title: "Claude sign-in did not finish", body: said.slice(0, 200) || "No account was added.", level: "warning" });
      return;
    }
    const sameAs = (other) => Boolean(found.uuid && other?.uuid === found.uuid);
    const system = accountInfo()[SYSTEM];
    if (sameAs(system) && system.state !== "signed-out") {
      try { await removeTree(target.folder); } catch {}
      notify({
        title: "That is this computer's own account",
        body: `${found.email ?? "It"} is what Claude already uses here. To add another one, give its email when signing in, or sign out of claude.ai in the browser first.`,
        level: "warning", timeout: 12_000,
      });
      return;
    }
    // Signed in again to an account that was already added: the new login takes the old one's place.
    const accounts = accountList();
    const email = found.email?.toLowerCase();
    const earlier = accounts.find((a) => a.kind === "login" && (sameAs(accountInfo()[a.id]) || (email && a.email?.toLowerCase() === email)));
    const label = earlier?.label ?? found.email ?? "Claude account";
    setShared(LIST_KEY, [...accounts.filter((a) => a.id !== earlier?.id), { id: pending.id, kind: "login", label, email: found.email ?? earlier?.email ?? null }]);
    setShared(INFO_KEY, { ...Object.fromEntries(Object.entries(accountInfo()).filter(([id]) => id !== earlier?.id)), [pending.id]: { ...found, checkedAt: Date.now() } });
    if (earlier) {
      repoint(earlier.id, pending.id);
      try { await removeTree(accountFolder(earlier.id)); } catch {}
    }
    notify({ title: earlier ? "Signed in again" : "Claude account added", body: found.email ?? label, level: "success" });
    await checkLoginFolders();
  } catch (error) {
    notify({ title: "Could not add the Claude account", body: String(error?.message ?? error), level: "error" });
  } finally {
    await endSignIn(pending);
    settling = false;
  }
}

function cancelSignIn() {
  const pending = shared(SIGNIN_KEY);
  if (!pending) return;
  setShared(SIGNIN_KEY, { ...pending, cancelled: true });
  run("terminal.kill", { terminal: pending.terminal });
}

// Folders no account refers to: a sign-in the app lost track of, or a removed
// account that a terminal still running under it wrote to again.
async function sweepFolders() {
  if (!Array.isArray(shared(LIST_KEY))) return;
  try {
    const keep = new Set([...accountList().map((a) => a.id), shared(SIGNIN_KEY)?.id, ...starting]);
    for (const entry of await readdir(foldersRoot(), { withFileTypes: true })) {
      if (entry.isDirectory() && ID.test(entry.name) && !keep.has(entry.name)) await removeTree(`${foldersRoot()}/${entry.name}`);
    }
  } catch {}
}

// The strip above the sign-in terminal: says what to do, and gives it up.
export class SignInBar {
  render(t) {
    return h_flex().size_full().px(12).gap(10).items_center().bg(t.chrome).border_b(1).border_color(t.border).text_size(12.5)
      .child(svg("mods/workspace-chrome/terminal.svg").size(14).flex_none().text_color(t.dim))
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child("Sign in to Claude in the browser, with the account to add"))
      .child(h_flex().id("signin-cancel").flex_none().px(8).h(22).items_center().rounded(6).text_color(t.dim).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(() => cancelSignIn())
        .child("Cancel"));
  }
}

// ---- The accounts list (a popup over the sidebar's foot) ----

const PANEL_WIDTH = 352;
// A row's lines, each as tall as drawn: the popup's height is fixed when it opens.
const ROW = { pad: 14, title: 20, line: 16, limit: 18, actions: 22, gap: 2 };

// What a row says under its account's limits: why there is no usage, and what uses the account.
function rowNotes(d, running) {
  const groups = groupsUsing(d.id);
  return {
    note: usageNote(d),
    used: [groups.length ? `Group: ${groups.join(", ")}` : null, running ? `${running} ${running === 1 ? "agent" : "agents"} running` : null].filter(Boolean).join(" · "),
  };
}

function rowHeight(d, running) {
  const { note, used } = rowNotes(d, running);
  // A login that hasn't been read yet gets its three limits in a moment.
  const limits = d.limits.length || (d.kind !== "missing" && !d.state ? (d.kind === "token" ? 1 : 3) : 0);
  const lines = [d.detail, note, used].filter(Boolean).length;
  const actions = d.kind === "system" ? 0 : 1;
  return ROW.pad + ROW.title + lines * ROW.line + limits * ROW.limit + actions * ROW.actions + (lines + limits + actions) * ROW.gap;
}

export function openAccounts() {
  const running = claudeAgentsByAccount();
  const rows = [SYSTEM, ...accountList().map((a) => a.id)].reduce((sum, id) => sum + rowHeight(describe(id), running[id] ?? 0) + ROW.gap, 0);
  // Around the rows: the heading, the two ways to add an account, and what selecting one means.
  openOverlay({ mod: "sheet-side", kind: "popup", width: PANEL_WIDTH, height: Math.max(260, Math.min(580, 166 + rows)), props: { menu: "accounts" } });
}

export class AccountsPanel {
  // `options.mode`: open straight on a way to add an account ("signin" | "token").
  constructor(options, cx) {
    this.mode = options?.mode === "signin" || options?.mode === "token" ? options.mode : "list"; // or "edit"
    this.editing = null;
    this.confirming = null; // the account whose removal waits for a second click
    this.unusable = new Set(); // token accounts whose token is gone from the keychain
    this.busy = false;
    this.error = "";
    this.scroll = ScrollHandle.new();
    this.name = InputState.new({ placeholder: "Work, personal, …" });
    this.email = InputState.new({ placeholder: "name@example.com" });
    this.token = InputState.new({ placeholder: "Pasted from: claude setup-token" });
    this.token.set_masked(true);
    for (const input of [this.name, this.email, this.token]) {
      input.on("change", (_e, cx) => { if (this.error) { this.error = ""; cx.notify(); } });
      input.on("submit", (_e, cx) => this.submit(cx));
    }
    this.focus = cx.focus_handle();
    if (this.mode === "list") this.focus.focus();
    else cx.timer.after(50, () => (this.mode === "signin" ? this.email : this.name).focus());
    askFoot({ refresh: { at: Date.now(), maxAge: OPEN_REFRESH_MS } });
    cx.spawn(async (cx) => {
      for (const a of accountList()) {
        if (a.kind !== "token") continue;
        try { if (!(await accountSecretGet(secretKey(a.id)))) this.unusable.add(a.id); } catch {}
      }
      if (this.unusable.size) cx.notify();
    });
  }

  close() {
    closeOverlay(props().overlay);
  }

  // Refresh was pressed and this computer's reading isn't in yet.
  checking() {
    return Boolean(this.asked) && Date.now() - this.asked < 20_000 && !(accountInfo()[SYSTEM]?.checkedAt >= this.asked);
  }

  open(mode, cx, account = null) {
    this.mode = mode;
    this.editing = account;
    this.error = "";
    this.confirming = null;
    this.name.set_value(account?.label ?? "");
    this.email.set_value(account?.email ?? "");
    this.token.set_value("");
    cx.notify();
    if (mode !== "list") cx.timer.after(50, () => (mode === "signin" ? this.email : this.name).focus());
    else this.focus.focus();
  }

  submit(cx) {
    if (this.busy) return;
    const mode = this.mode;
    const editing = this.editing;
    const label = (this.name.value() ?? "").trim();
    const email = (this.email.value() ?? "").trim();
    const token = (this.token.value() ?? "").replace(/\s+/g, "");
    const refuse = (why) => { this.error = why; cx.notify(); };
    if (mode !== "signin" && !label) return refuse("Give the account a name.");
    if (email && !EMAIL.test(email)) return refuse("That doesn't look like an email address.");
    if (mode === "token" && !token.startsWith("sk-ant-oat")) return refuse("Paste what `claude setup-token` printed: it starts with sk-ant-oat.");
    // The sign-in outlives this popup: the foot starts it and shows its terminal.
    if (mode === "signin") { askFoot({ signin: { email } }); this.close(); return; }
    if (mode === "edit") { renameAccount(editing.id, label, email); this.open("list", cx); return; }
    this.busy = true;
    this.error = "";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await addToken(label, email, token);
        this.busy = false;
        this.open("list", cx);
      } catch (error) {
        this.busy = false;
        this.error = String(error?.message ?? error);
        cx.notify();
      }
    });
  }

  remove(account, cx) {
    if (this.confirming !== account.id) { this.confirming = account.id; cx.notify(); return; }
    this.confirming = null;
    cx.spawn(async (cx) => {
      try { await removeAccount(account); } catch (error) { this.error = `Could not remove ${account.label}: ${String(error?.message ?? error)}`; }
      cx.notify();
    });
  }

  key(e, cx) {
    if (e.key !== "escape") return;
    if (this.mode !== "list") this.open("list", cx);
    else if (this.confirming) { this.confirming = null; cx.notify(); }
    else this.close();
    cx.stop_propagation();
  }

  action(t, id, label, onClick, color) {
    return h_flex().id(id).flex_none().px(6).h(20).items_center().rounded(5).text_size(11).text_color(color ?? t.dim).cursor_pointer()
      .hover((s) => s.bg(t.selected).text_color(color ?? t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(label);
  }

  row(t, d, account, running) {
    const chosen = globalAccount() === d.id;
    const unusable = this.unusable.has(d.id);
    const notes = rowNotes(d, running);
    const note = unusable ? "Its token is gone from the keychain: remove it and add it again" : notes.note;
    const used = notes.used;
    const again = d.kind === "login" && (d.state === "signed-out" || d.state === "ended" || endsSoon(d));
    const line = (text, color) => h_flex().h(ROW.line).flex_none().pl(22).items_center().text_size(11).text_color(color ?? t.dim)
      .child(div().min_w(0).truncate().child(text));
    return v_flex().id(`account-${d.id}`).flex_none().gap(ROW.gap).px(8).py(ROW.pad / 2).rounded(8).cursor_pointer()
      .when(chosen, (el) => el.bg(t.selected)).hover((s) => s.bg(chosen ? t.selected : t.hover))
      .on_click(() => setShared(GLOBAL_KEY, d.id === SYSTEM ? null : d.id))
      .child(h_flex().h(ROW.title).flex_none().gap(8).items_center()
        .child(h_flex().size(14).flex_none().items_center().justify_center().rounded_full().border(1).border_color(chosen ? t.accent : t.dim)
          .when(chosen, (el) => el.child(div().size(6).rounded_full().bg(t.accent))))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(d.title))
        .when(Boolean(d.plan), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(d.plan))))
      .when(Boolean(d.detail), (el) => el.child(line(d.detail)))
      .children(d.limits.map((l) => h_flex().h(ROW.limit).flex_none().pl(22).gap(7).items_center().text_size(11).text_color(t.dim)
        .child(div().w(44).flex_none().truncate().child(l.label))
        .child(limitBar(t, l, 104))
        .child(div().w(30).flex_none().text_color(l.severity === "normal" ? t.muted : t.blocked).child(`${Math.round(l.percent)}%`))
        .child(div().flex_1().min_w(0).truncate().child(l.resetsAt ? `resets in ${spanText(l.resetsAt - Date.now())}` : ""))))
      .when(Boolean(note), (el) => el.child(line(note, unusable || d.state === "ended" || d.state === "signed-out" || d.state === "rejected" ? t.blocked : t.dim)))
      .when(Boolean(used), (el) => el.child(line(used)))
      .when(Boolean(account), (el) => el.child(h_flex().h(ROW.actions).flex_none().pl(16).gap(2).items_center()
        .when(again, (row) => row.child(this.action(t, `account-again-${d.id}`, "Sign in again", (cx) => this.open("signin", cx, { email: d.detail ?? (EMAIL.test(d.title) ? d.title : "") }))))
        .when(d.kind === "token" && this.confirming !== d.id && d.state !== "checking", (row) => row.child(this.action(t, `account-check-${d.id}`, "Check", () => askFoot({ check: { id: d.id } }))))
        .when(this.confirming !== d.id, (row) => row
          .child(this.action(t, `account-edit-${d.id}`, "Rename", (cx) => this.open("edit", cx, account)))
          .child(this.action(t, `account-remove-${d.id}`, "Remove", (cx) => this.remove(account, cx))))
        .when(this.confirming === d.id, (row) => row
          .child(this.action(t, `account-confirm-${d.id}`, running ? `Remove, with ${running} running under it?` : "Remove this account?", (cx) => this.remove(account, cx), t.blocked))
          .child(this.action(t, `account-keep-${d.id}`, "Keep", (cx) => { this.confirming = null; cx.notify(); })))));
  }

  list(t) {
    const accounts = accountList();
    const info = accountInfo();
    const running = claudeAgentsByAccount();
    const folders = shared(FOLDERS_KEY);
    const link = (id, label, onClick) => h_flex().id(id).h(28).flex_none().gap(8).items_center().rounded(7).px(8)
      .text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => onClick(cx))
      .child(svg("mods/workspace-chrome/plus.svg").size(11).flex_none())
      .child(label);
    return v_flex().flex_1().min_h(0).gap(2)
      .child(v_flex().id("accounts-rows").flex_1().min_h(0).gap(ROW.gap).overflow_y_scrollbar().mode("hover").track_scroll(this.scroll)
        .child(this.row(t, describe(SYSTEM, accounts, info), null, running[SYSTEM] ?? 0))
        .children(accounts.map((a) => this.row(t, describe(a.id, accounts, info), a, running[a.id] ?? 0))))
      .when(folders?.ok === false && accounts.some((a) => a.kind === "login"), (el) => el.child(div().flex_none().mx(8).my(2).p(7).rounded(6).bg(t.hover).text_size(11).line_height("15px").text_color(t.blocked)
        .child(`Claude Code ${folders.version} doesn't keep a login in a folder of its own: signed-in accounts run as this computer for now. Token accounts still apply.`)))
      .when(Boolean(this.error), (el) => el.child(div().flex_none().px(8).text_size(11).line_height("15px").text_color(t.blocked).child(this.error)))
      .child(div().flex_none().mx(8).my(3).h(1).bg(t.border))
      .child(link("account-signin", "Sign in to another account", (cx) => this.open("signin", cx)))
      .child(link("account-token", "Add a setup-token", (cx) => this.open("token", cx)))
      .child(div().flex_none().px(8).pt(3).pb(2).text_size(11).line_height("15px").text_color(t.dim)
        .child("New terminals use the selected account, unless their project group has its own. Running terminals keep theirs."));
  }

  field(t, label, input) {
    return v_flex().gap(4)
      .child(div().text_size(11).text_color(t.dim).child(label))
      .child(Input.new(input).h(28).px(8).items_center().rounded(6).border(1).border_color(t.input).bg(t.background).text_color(t.foreground));
  }

  form(t) {
    const signin = this.mode === "signin";
    const token = this.mode === "token";
    const login = this.mode === "edit" && this.editing?.kind === "login";
    const hint = signin
      ? "Claude's own sign-in opens in the browser. Give the email to sign in as someone other than the account the browser is already in."
      : token
        ? "A setup-token runs Claude, but Anthropic doesn't let it read the account's email or usage. To see those, sign in instead."
        : null;
    const button = (id, label, onClick, strong) => h_flex().id(id).px(10).h(24).items_center().rounded(6).cursor_pointer()
      .text_color(strong ? t.foreground : t.dim).when(strong, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => onClick(cx)).child(label);
    return v_flex().flex_1().min_h(0).px(8).gap(8)
      .child(div().text_size(12.5).text_color(t.foreground).child(signin ? "Sign in to another account" : token ? "Add a setup-token" : "Rename account"))
      .when(!signin, (el) => el.child(this.field(t, "Name", this.name)))
      .when(!login, (el) => el.child(this.field(t, signin ? "Email (optional)" : "Email (optional, only shown)", this.email)))
      .when(token, (el) => el.child(this.field(t, "Token", this.token)))
      .when(Boolean(hint), (el) => el.child(div().text_size(11).line_height("15px").text_color(t.dim).child(hint)))
      .when(Boolean(this.error), (el) => el.child(div().text_size(11).line_height("15px").text_color(t.blocked).child(this.error)))
      .child(h_flex().justify_end().gap(6).text_size(12)
        .child(button("account-cancel", "Cancel", (cx) => this.open("list", cx), false))
        .child(button("account-go", this.busy ? "…" : signin ? "Open sign-in" : token ? "Add" : "Save", (cx) => this.submit(cx), true)));
  }

  render(t) {
    return v_flex().id("accounts-panel").track_focus(this.focus).on_key_down((e, cx) => this.key(e, cx))
      .size_full().p(6).gap(6).bg(t.popover).text_size(12.8)
      .child(h_flex().flex_none().h(24).px(8).items_center().justify_between()
        .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Claude accounts"))
        .when(this.mode === "list", (el) => el.child(this.action(t, "accounts-refresh", this.checking() ? "Checking…" : "Refresh", (cx) => {
          this.asked = Date.now();
          askFoot({ refresh: { at: this.asked, maxAge: 0 } });
          cx.notify();
          cx.timer.after(20_100, (cx) => cx.notify()); // no answer: the label goes back by itself
        }))))
      .child(this.mode === "list" ? this.list(t) : this.form(t));
  }
}

// ---- The always-there part: the sidebar's foot ----

// Does what must finish whether or not the list is open: keeps the readings
// fresh while the window is shown, and starts and finishes a sign-in. One
// timer, whose tick reads two shared values unless something is due.
// ---- Going on with a Claude session under another account ----

// Flags a Claude session was started with that a restart keeps; the session it
// named (--resume, --continue, --session-id), print mode and its first message
// are left behind.
const KEPT_FLAGS = new Set(["--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--verbose", "--ide", "--chrome", "--no-chrome", "--strict-mcp-config"]);
const KEPT_VALUES = new Set(["--model", "--permission-mode", "--plugin-dir", "--add-dir", "--mcp-config", "--settings", "--setting-sources", "--allowedTools", "--allowed-tools", "--disallowedTools", "--disallowed-tools", "--append-system-prompt", "--fallback-model", "--agent", "--effort"]);

export function keptFlags(argv) {
  const at = argv.findIndex((a) => /(^|[\\/])claude(\.exe)?$/i.test(a) || /claude-code/i.test(a));
  const args = argv.slice(at + 1);
  const kept = [];
  for (let i = 0; i < args.length; i++) {
    const [name, value] = args[i].split(/=(.*)/s);
    if (KEPT_FLAGS.has(name)) kept.push(args[i]);
    else if (KEPT_VALUES.has(name)) {
      if (value !== undefined) kept.push(args[i]);
      else if (i + 1 < args.length) kept.push(args[i], args[++i]);
    }
  }
  return kept;
}

// The Claude session running in a pane: its process (the terminal's program in front) and the
// session id Claude Code keeps for that process in ~/.claude/sessions/<pid>.json.
export function claudeInPane(pane) {
  const info = panes().find((p) => p.pane === pane);
  const terminal = info?.terminal && terminals().find((t) => t.address === info.terminal);
  const program = terminal?.foreground;
  if (!program?.pid || !/^claude(\.exe)?$/i.test(program.name ?? "")) return null;
  return { pane, tab: info.tab, terminal, program, account: terminal.labels?.["herdr.account"] || SYSTEM };
}

// The conversation a running Claude process has open, from the file Claude Code keeps for it:
// in the account's own folder when it started with a login account, else in ~/.claude.
// Null until the conversation is saved (its first message): there is nothing to resume yet.
export async function claudeSessionId(terminal, pid) {
  const account = terminal?.labels?.["herdr.account"];
  const folders = [...(account && account !== SYSTEM ? [accountFolder(account)] : []), `${slash(home())}/.claude`];
  for (const folder of folders) {
    const session = await readJson(`${folder}/sessions/${pid}.json`);
    const id = session?.sessionId;
    if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) continue;
    // Claude Code names a project's folder after its path, every other character a dash.
    const project = String(session.cwd ?? "").replace(/[^A-Za-z0-9]/g, "-");
    try { return project && await exists(`${folder}/projects/${project}/${id}.jsonl`) ? id : null; } catch { return null; }
  }
  return null;
}

async function continueAs({ pane, account }, foot) {
  const found = claudeInPane(pane);
  if (!found) throw new Error("No Claude session runs in that pane any more.");
  const id = await claudeSessionId(found.terminal, found.program.pid);
  if (!id) throw new Error("Claude hasn't saved this session yet: send it a message first.");
  const agent = ["claude", ...keptFlags(found.program.argv ?? []), "--resume", id];
  foot.continuing = { pane, tab: found.tab, before: new Set(panes().map((p) => p.pane)), until: Date.now() + 8000, account };
  // Beside the old pane first, so the tab never empties; the old one closes once the new one shows.
  run("pane.split", { pane, direction: "right", agent, account: account ?? SYSTEM });
}

// Each tick while a restart is under way: close the old pane once the new one is there.
function settleContinue(foot) {
  const job = foot.continuing;
  if (!job) return;
  const fresh = panes().find((p) => p.tab === job.tab && !job.before.has(p.pane));
  if (fresh) {
    foot.continuing = null;
    run("pane.close", { pane: job.pane });
    run("pane.focus", { pane: fresh.pane });
    notify({ title: `Continuing as ${describe(job.account ?? SYSTEM).title}`, body: "The same conversation, under this account: send a message to go on.", level: "info", timeout: 5000 });
  } else if (Date.now() > job.until) {
    foot.continuing = null;
    notify({ title: "Could not continue under the other account", body: "The new pane didn't open; the session goes on where it was.", level: "error" });
  }
}

export class AccountsFoot {
  constructor(cx, persist) {
    // `herdr-app check` runs init for real: it must not import, delete or ask anything.
    if (!persist || checking()) return;
    this.nextRefresh = 0;
    this.continuing = null; // a session being restarted under another account
    this.checks = new Set(); // token accounts to check now, when no refresh runs
    cx.spawn(async () => {
      await importOldList();
      await sweepFolders();
    });
    // window() is null while the mod is constructed: the tick asks.
    cx.timer.every(500, (cx) => {
      if (!window()?.visible) return;
      const todo = shared(TODO_KEY);
      if (todo) setShared(TODO_KEY, null);
      if (todo?.signin) cx.spawn(async () => {
        try { await beginSignIn(todo.signin.email || ""); } catch (error) {
          notify({ title: "Could not start the Claude sign-in", body: String(error?.message ?? error), level: "error" });
        }
      });
      if (todo?.continue && !this.continuing) cx.spawn(async () => {
        try { await continueAs(todo.continue, this); } catch (error) {
          notify({ title: "Could not continue under the other account", body: String(error?.message ?? error), level: "error" });
        }
      });
      settleContinue(this);
      if (shared(SIGNIN_KEY) && !settling) cx.spawn(async () => { await settleSignIn(); });
      if (todo?.check?.id) this.checks.add(todo.check.id);
      if (this.checks.size && !refreshing) {
        const [id] = this.checks;
        this.checks.delete(id);
        cx.spawn(async (cx) => { await refreshInfo(0, cx, id); });
      }
      if (!todo?.refresh && Date.now() < this.nextRefresh) return;
      this.nextRefresh = Date.now() + MINUTE;
      cx.spawn(async (cx) => {
        await refreshInfo(todo?.refresh ? Number(todo.refresh.maxAge) || 0 : REFRESH_MS, cx);
        if (accountList().some((a) => a.kind === "login")) await checkLoginFolders();
      });
    });
  }
}

// ---- For the group rows and the group menu ----

// A group's own account, as a short label: null when it follows the global one.
export function groupAccountChip(group) {
  const id = groupAccount(group);
  if (!id) return null;
  const d = describe(id);
  const limit = fullestLimit(d.limits);
  const title = id === SYSTEM ? "This computer" : d.title;
  return {
    label: d.kind === "missing" ? "?" : shortTitle(title),
    tooltip: d.kind === "missing" ? "This group's Claude account was removed" : `This group's Claude account: ${title}${limit ? ` · ${limit.label} ${Math.round(limit.percent)}%` : ""}`,
    warn: d.kind === "missing" || limit?.severity === "high",
  };
}

// Every account a group can be given, for its menu.
export function assignableAccounts() {
  return [{ id: SYSTEM, title: "This computer's login", icon: "monitor" }, ...accountList().map((a) => ({ id: a.id, title: describe(a.id).title, icon: "terminal" }))];
}
