// Accounts popover: add/remove Claude accounts (a setup-token pasted in),
// assigned per group from the sidebar's group menu. The token itself lives
// in the OS keychain, never in a JSON file; accounts.json only holds the
// non-secret label/provider/id.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { closeOverlay, theme, props, appHome, home, readTextFile, writeTextFile, accountSecretSet, accountSecretDelete, shared, setShared } from "herdr";

const FILE = () => `${appHome()}/accounts.json`;
export const secretKey = (id) => `claude:${id}`;
const makeId = () => `acc${Math.random().toString(36).slice(2, 10)}`;

export async function readAccounts() {
  const raw = await readTextFile(FILE());
  const data = raw === null ? {} : JSON.parse(raw);
  return Array.isArray(data.accounts) ? data.accounts : [];
}

// The Claude CLI's own interactive login (~/.claude/.credentials.json), not
// one added here - shown read-only so "I'm already signed in" isn't invisible.
async function readDefault() {
  try {
    const raw = await readTextFile(`${home().replace(/\\/g, "/")}/.claude/.credentials.json`);
    if (raw === null) return null;
    const oauth = JSON.parse(raw)?.claudeAiOauth;
    if (!oauth?.accessToken) return null;
    const tier = String(oauth.rateLimitTier || oauth.subscriptionType || "").replace(/^default_claude_/, "").replace(/_/g, " ").trim();
    return { label: "This computer", tier: tier ? tier.replace(/\b\w/g, (c) => c.toUpperCase()) : null };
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
        const accounts = [...this.accounts, { id, provider: "claude", label }];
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
    return h_flex().id(`account-${a.id}`).h(32).gap(8).items_center().rounded(7).px(6)
      .hover((s) => s.bg(t.hover))
      .child(svg("mods/workspace-chrome/terminal.svg").size(13).flex_none().text_color(t.dim))
      .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(a.label))
      .child(div().flex_none().text_size(11).text_color(t.dim).child("Claude"))
      .child(div().id(`account-remove-${a.id}`).flex_none().text_color(t.dim).cursor_pointer()
        .hover((s) => s.text_color(t.blocked)).on_click((_e, cx) => this.remove(a.id, cx))
        .child(svg("mods/workspace-chrome/x.svg").size(11)));
  }

  defaultRow(t) {
    return h_flex().id("account-default").h(32).gap(8).items_center().rounded(7).px(6)
      .child(svg("mods/workspace-chrome/terminal.svg").size(13).flex_none().text_color(t.dim))
      .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(this.default.label))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(this.default.tier ?? "Claude"));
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
