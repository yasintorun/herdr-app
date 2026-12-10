// Accounts popover: add/remove Claude accounts (a setup-token pasted in),
// assigned per group from the sidebar's group menu. The token itself lives
// in the OS keychain, never in a JSON file; accounts.json only holds the
// non-secret label/provider/id.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { closeOverlay, theme, props, appHome, home, readTextFile, writeTextFile, exec, accountSecretSet, accountSecretGet, accountSecretDelete, shared, setShared } from "herdr";

const FILE = () => `${appHome()}/accounts.json`;
export const secretKey = (id) => `claude:${id}`;
const makeId = () => `acc${Math.random().toString(36).slice(2, 10)}`;

// CLAUDE_CODE_OAUTH_TOKEN makes the claude CLI use this one token for the
// single command, instead of the machine's own stored login - documented at
// https://code.claude.com/docs/en/authentication.md. `claude auth status`
// has no usage-percent field (that's only in the interactive /usage), but it
// does give the email/plan for whichever account the token belongs to.
async function fetchAccountInfo(token) {
  try {
    const escaped = token.replace(/'/g, "''");
    const r = await exec("powershell.exe", ["-NoProfile", "-Command",
      `$env:CLAUDE_CODE_OAUTH_TOKEN = '${escaped}'; claude auth status --json`], { timeout: 20_000 });
    if (r.code !== 0) return null;
    const status = JSON.parse(r.stdout);
    if (!status?.loggedIn) return null;
    return { email: status.email ?? null, plan: status.planTier ?? status.subscriptionType ?? null };
  } catch { return null; }
}

export async function readAccounts() {
  const raw = await readTextFile(FILE());
  const data = raw === null ? {} : JSON.parse(raw);
  return Array.isArray(data.accounts) ? data.accounts : [];
}

// The Claude CLI's own interactive login - not one added here, shown
// read-only so "I'm already signed in" isn't invisible. See spaces.js's
// defaultClaudeAccount (duplicated here: mods only see their own folder).
async function readDefault() {
  try {
    const credRaw = await readTextFile(`${home().replace(/\\/g, "/")}/.claude/.credentials.json`);
    if (credRaw === null) return null;
    const oauth = JSON.parse(credRaw)?.claudeAiOauth;
    if (!oauth?.accessToken) return null;

    let email = null, plan = null, percent = null, severity = "normal";
    try {
      const metaRaw = await readTextFile(`${home().replace(/\\/g, "/")}/.claude.json`);
      const meta = metaRaw === null ? null : JSON.parse(metaRaw);
      email = meta?.oauthAccount?.emailAddress ?? null;
      plan = meta?.oauthAccount?.planDisplayName ?? null;
      const limits = meta?.cachedUsageUtilization?.utilization?.limits;
      const weekly = Array.isArray(limits) ? limits.find((l) => l.kind === "weekly_all") : null;
      if (typeof weekly?.percent === "number") { percent = weekly.percent; severity = weekly.severity ?? "normal"; }
    } catch {}

    if (!plan) {
      const tier = String(oauth.rateLimitTier || oauth.subscriptionType || "").replace(/^default_claude_/, "").replace(/_/g, " ").trim();
      plan = tier ? tier.replace(/\b\w/g, (c) => c.toUpperCase()) : null;
    }
    return { label: email ?? "This computer", plan, percent, severity };
  } catch { return null; }
}

async function writeAccounts(accounts) {
  await writeTextFile(FILE(), JSON.stringify({ accounts }, null, 2), null);
}

export default class Accounts extends View {
  init(_props, cx) {
    this.accounts = [];
    this.default = null;
    this.loading = true;
    this.adding = false;
    this.busy = false;
    this.error = "";
    this.label = InputState.new({ placeholder: "Work, personal, ..." });
    this.token = InputState.new({ placeholder: "Pasted from: claude setup-token" });
    this.token.set_masked(true);
    this.label.on("change", (_e, cx) => { this.error = ""; cx.notify(); });
    this.token.on("change", (_e, cx) => { this.error = ""; cx.notify(); });
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async (cx) => {
      const [def, extra] = await Promise.all([readDefault(), readAccounts()]);
      this.default = def;
      this.accounts = extra;
      this.loading = false;
      cx.notify();

      // Accounts added before email/plan fetching existed: backfill once.
      const missing = extra.filter((a) => a.email === undefined);
      if (!missing.length) return;
      const updated = [...extra];
      for (const a of missing) {
        try {
          const token = await accountSecretGet(secretKey(a.id));
          const info = token ? await fetchAccountInfo(token) : null;
          const i = updated.findIndex((u) => u.id === a.id);
          updated[i] = { ...updated[i], email: info?.email ?? null, plan: info?.plan ?? null };
        } catch {}
      }
      this.accounts = updated;
      await writeAccounts(updated);
      cx.notify();
    });
  }

  close() {
    closeOverlay(props().overlay);
  }

  startAdd(cx) {
    this.adding = true;
    this.error = "";
    this.label.set_value("");
    this.token.set_value("");
    cx.notify();
    cx.timer.after(50, () => this.label.focus());
  }

  cancelAdd(cx) {
    this.adding = false;
    this.error = "";
    cx.notify();
  }

  commitAdd(cx) {
    if (this.busy) return;
    const label = (this.label.value() ?? "").trim();
    const token = (this.token.value() ?? "").trim();
    if (!label) { this.error = "Give the account a name."; cx.notify(); return; }
    if (!token) { this.error = "Paste a token."; cx.notify(); return; }
    this.busy = true;
    this.error = "";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const id = makeId();
        await accountSecretSet(secretKey(id), token);
        const info = await fetchAccountInfo(token);
        const accounts = [...this.accounts, { id, provider: "claude", label, email: info?.email ?? null, plan: info?.plan ?? null }];
        await writeAccounts(accounts);
        this.accounts = accounts;
        this.adding = false;
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      this.busy = false;
      cx.notify();
    });
  }

  remove(id, cx) {
    cx.spawn(async (cx) => {
      try { await accountSecretDelete(secretKey(id)); } catch {}
      this.accounts = this.accounts.filter((a) => a.id !== id);
      await writeAccounts(this.accounts);
      const groups = { ...(shared("account.groups") ?? {}) };
      for (const [gid, aid] of Object.entries(groups)) if (aid === id) delete groups[gid];
      setShared("account.groups", groups);
      if (shared("account.global") === id) setShared("account.global", null);
      cx.notify();
    });
  }

  key(e, cx) {
    if (e.key !== "escape") return;
    if (this.adding) this.cancelAdd(cx);
    else this.close();
    cx.stop_propagation();
  }

  row(a, t) {
    return v_flex().id(`account-${a.id}`).gap(2).rounded(7).px(6).py(4)
      .hover((s) => s.bg(t.hover))
      .child(h_flex().gap(8).items_center()
        .child(svg("mods/workspace-chrome/terminal.svg").size(13).flex_none().text_color(t.dim))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(a.label))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(a.plan || "Claude"))
        .child(div().id(`account-remove-${a.id}`).flex_none().text_color(t.dim).cursor_pointer()
          .hover((s) => s.text_color(t.blocked)).on_click((_e, cx) => this.remove(a.id, cx))
          .child(svg("mods/workspace-chrome/x.svg").size(11))))
      .when(Boolean(a.email), (el) => el.child(div().pl(21).truncate().text_size(11).text_color(t.dim).child(a.email)));
  }

  defaultRow(t) {
    const d = this.default;
    return v_flex().id("account-default").gap(2).rounded(7).px(6).py(4)
      .child(h_flex().gap(8).items_center()
        .child(svg("mods/workspace-chrome/terminal.svg").size(13).flex_none().text_color(t.dim))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(d.label))
        .when(Boolean(d.plan), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(d.plan))))
      .when(d.percent != null, (el) => el.child(h_flex().gap(6).items_center().pl(21)
        .child(h_flex().flex_1().h(4).rounded_full().overflow_hidden().bg(t.hover)
          .child(div().h_full().rounded_full().bg(d.severity === "normal" ? t.accent : t.blocked).w(`${Math.max(0, Math.min(100, d.percent))}%`)))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(`${Math.round(d.percent)}%`))));
  }

  renderList(t) {
    return v_flex().gap(2)
      .when(this.loading, (el) => el.child(div().px(6).py(10).text_color(t.dim).text_size(12).child("…")))
      .when(!this.loading, (el) => el
        .when(Boolean(this.default), (el2) => el2.child(this.defaultRow(t)))
        .children(this.accounts.map((a) => this.row(a, t)))
        .when(this.accounts.length === 0 && !this.default, (el2) => el2.child(div().px(6).py(10).text_color(t.dim).text_size(12).child("No accounts yet.")))
        .child(h_flex().id("account-add").h(30).gap(6).items_center().rounded(7).px(6).mt(4)
          .text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => this.startAdd(cx))
          .child(svg("mods/workspace-chrome/plus.svg").size(11).flex_none())
          .child("Add Claude account")));
  }

  renderAdd(t) {
    return v_flex().gap(6)
      .child(div().text_size(11).text_color(t.dim).child("Name"))
      .child(Input.new(this.label).h(28).px(8).items_center().rounded(6).border(1).border_color(t.input).bg(t.background).text_color(t.foreground))
      .child(div().text_size(11).text_color(t.dim).mt(4).child("Token (claude setup-token)"))
      .child(Input.new(this.token).h(28).px(8).items_center().rounded(6).border(1).border_color(t.input).bg(t.background).text_color(t.foreground))
      .when(Boolean(this.error), (el) => el.child(div().text_color(t.blocked).text_size(11).child(this.error)))
      .child(h_flex().justify_end().gap(10).mt(6).text_size(11)
        .child(div().id("account-cancel").text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => this.cancelAdd(cx)).child("Cancel"))
        .child(div().id("account-save").text_color(t.accent).cursor_pointer().hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => this.commitAdd(cx)).child(this.busy ? "Adding…" : "Add")));
  }

  render() {
    const t = theme();
    return v_flex()
      .id("accounts")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .size_full()
      .p(10)
      .gap(8)
      .bg(t.popover)
      .text_size(13)
      .child(div().font_semibold().text_size(12).text_color(t.dim).child("Claude accounts"))
      .child(this.adding ? this.renderAdd(t) : this.renderList(t));
  }
}
