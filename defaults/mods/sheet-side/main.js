import { View, div, image } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import { agents, checking, keys, layout, openOverlay, props, run, spaces, theme, updates, window } from "herdr";
import { AgentList } from "./agents.js";
import { pausedCount } from "./pause.js";
import { RUN_SORTS, runSort } from "./runs.js";
import { AccountsFoot, AccountsPanel, SignInBar, describe, fullestLimit, globalAccount, limitBar, openAccounts, shortTitle } from "./accounts.js";
import { SidebarMenu, formatShortcut, icon } from "./menus.js";
import { SpaceList } from "./spaces.js";
import { SIDEBAR, DEFAULT_SIDEBAR_WIDTH, expanded, findNode, sidebarMode, rememberWidth, toggleSidebar } from "./sidebar.js";

export default class SheetSide extends View {
  init(_props, cx) {
    const options = props();
    if (options?.menu === "accounts") { this.menu = new AccountsPanel(options, cx); return; }
    if (options?.menu === "signin") { this.menu = new SignInBar(); return; }
    if (options?.menu) { this.menu = new SidebarMenu(options, cx); return; }
    this.part = options?.part ?? "spaces";
    const persist = !checking();
    if (this.part === "spaces") {
      this.spaces = new SpaceList(cx, persist);
      this.scroll = ScrollHandle.new();
    } else if (this.part === "agents") {
      this.agents = new AgentList(cx, persist);
    } else if (this.part === "foot") {
      this.accounts = new AccountsFoot(cx, persist);
    }
  }

  button(t, id, glyph, label, action) {
    return h_flex().id(id).size(26).flex_none().items_center().justify_center().rounded(7)
      .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().tooltip(label)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action).child(icon(glyph, 15));
  }

  search(t, mac, width) {
    const hint = formatShortcut(keys().find(k => k.section === "global" && k.action === "app.palette")?.keys, mac);
    return h_flex().id("sheet-search").h(28).flex_1().min_w(0).items_center().px(9).gap(8).rounded(7)
      .bg(t.hover).text_color(t.dim).hover(s => s.bg(t.selected).text_color(t.foreground)).cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(() => run("app.palette"))
      .child(image("frame/welcome/herdr.png").size(16).rounded(4).flex_none())
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).child("Search or run"))
      .when(Boolean(hint) && width >= 210, el => el.child(div().flex_none().text_size(11).child(hint)));
  }

  top(t, narrow, mac, width) {
    const label = narrow ? "Expand sidebar" : sidebarMode() === "hide" ? "Hide sidebar" : "Fold sidebar";
    const toggle = this.button(t, "sheet-sidebar-toggle", "sidebar", label,
      toggleSidebar);
    const hasLights = mac && !window()?.fullscreen;
    if (narrow) {
      // The bottom expand button stays clear of the native title bar at any zoom.
      const rail = h_flex().size_full().justify_center();
      return hasLights && window()?.titlebar === "none" ? rail : rail.pt(11).items_center().child(toggle);
    }

    // The window buttons take this row's left side, so the search field sits under them.
    // pt(11): the row's middle meets the tab labels' (46 - 35/2), one line across the top.
    if (hasLights) return h_flex().size_full().pt(11).pr(8).items_center().justify_end().child(toggle);
    return h_flex().size_full().pt(11).pl(10).pr(8).gap(3).items_center().child(this.search(t, mac, width)).child(toggle);
  }

  // "Runs 12": agents and what the projects run. Grouped by project, no "Needs you"
  // group says how many need you, so the heading does.
  agentsTitle(t) {
    const list = agents();
    const count = list.length + (this.agents?.scan.runs.length ?? 0) + pausedCount();
    const needs = list.filter(a => a.status === "blocked").length;
    return h_flex().gap(6).items_center().child("Runs")
      .when(count > 0, el => el.child(div().text_color(t.dim).opacity(0.8).child(String(count))))
      .when(needs > 0, el => el.child(div().text_color(t.blocked).child(`${needs} ${needs === 1 ? "needs" : "need"} you`)));
  }

  heading(t, title) {
    return h_flex().h(30).flex_none().px(8).items_center().justify_between()
      .text_size(11.5).font_medium().text_color(t.dim).child(title);
  }

  footer(t, narrow) {
    const { app, mode } = updates();
    const settings = this.button(t, "sheet-settings", "settings", "Settings", () => run("app.settings"))
      .relative().when(Boolean(app.ready || (app.available && !(mode === "auto" && app.downloading))), el => el.child(div().absolute().top(3).right(3).size(5).rounded_full().bg(t.accent)));
    // The global account: the one new terminals use, unless their project group has its own.
    const account = describe(globalAccount());
    const limit = fullestLimit(account.limits);
    const label = account.kind === "system" && !account.detail ? "Claude account" : shortTitle(account.title);
    const tooltip = [account.kind === "system" && !account.detail ? "Claude accounts" : account.title, account.plan,
      limit ? `${limit.label} ${Math.round(limit.percent)}% used` : null].filter(Boolean).join(" · ");
    if (narrow) return h_flex().size_full().items_center().justify_center().gap(2)
      .child(this.button(t, "sheet-accounts", "terminal", tooltip, openAccounts).w(22))
      .child(settings.w(22));

    // A hairline like the one over Agents: a long list ends here instead of running into the footer.
    return h_flex().size_full().px(8).items_center().justify_between().gap(6).border_t(1).border_color(t.border)
      .child(h_flex().id("sheet-accounts").flex_1().min_w(0).h(28).px(8).gap(8).items_center().rounded(7)
        .text_size(12.5).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().tooltip(tooltip).on_click(openAccounts)
        .child(icon("terminal", 15))
        .child(div().min_w(0).truncate().child(label))
        .when(Boolean(limit), el => el
          .child(limitBar(t, limit, 32))
          .child(div().flex_none().text_size(11).text_color(limit.severity === "normal" ? t.dim : t.blocked).child(`${Math.round(limit.percent)}%`))))
      .child(settings);
  }

  revealSpace() {
    if (this.spaces.activeAt >= 0) this.scroll.scroll_to_item(this.spaces.activeAt);
  }

  cancelSpaceDrag(cx) {
    if (this.spaces.pressed === null && this.spaces.groupPressed === null) return;
    this.spaces.pressed = this.spaces.over = this.spaces.overGroup = null;
    this.spaces.groupPressed = this.spaces.groupOver = null;
    cx.notify();
  }

  spaceList(t, narrow, mac, width) {
    const searchRow = mac && !narrow && !window()?.fullscreen;
    const allSpaces = spaces();
    const spaceRows = this.spaces.rows(t, narrow, allSpaces);
    const active = allSpaces.find(s => s.active)?.id;
    if (active !== this.revealed || this.spaces.activeAt !== this.revealedAt || this.narrow !== narrow) {
      this.revealed = active;
      this.revealedAt = this.spaces.activeAt;
      this.narrow = narrow;
      this.revealSpace();
    }
    return v_flex().size_full().min_h(0).text_size(13)
      .on_window_mouse_move((e, cx) => {
        if (e.pressed_button !== "left") this.cancelSpaceDrag(cx);
      })
      .when(searchRow, el => el.child(h_flex().flex_none().px(8).child(this.search(t, mac, width))))
      .child(this.heading(t, narrow ? "" : "Projects").mt(1).mx(narrow ? 0 : 8)
        .when(narrow, el => el.justify_center().px(0))
        .child(h_flex().flex_none().gap(2)
          .when(!narrow, el => el.child(this.button(t, "sheet-new-group", "folder-plus", "New group", (_e, cx) => this.spaces.beginNewGroup("", cx))))
          .child(this.button(t, "sheet-new-space", "plus", "New project", () => openOverlay({ mod: "sheet-side", kind: "popup", width: 200, height: 132, props: { menu: "create" } })))))
      .child(v_flex().id("sheet-spaces").flex_1().min_h(0).px(narrow ? 0 : 8)
        .overflow_y_scrollbar().mode("hover").track_scroll(this.scroll)
        .on_size_change((_size, cx) => {
          if (this.spaces.activeAt < 0) return;
          this.revealSpace();
          cx.notify();
        })
        .on_mouse_up("left", (_e, cx) => this.cancelSpaceDrag(cx))
        .children(spaceRows));
  }

  agentList(t, narrow) {
    const order = RUN_SORTS[runSort()];
    const sort = this.button(t, "sheet-agent-sort", order.icon, `Sort by ${order.label.toLowerCase()}`,
      () => openOverlay({ mod: "sheet-side", kind: "popup", width: 240, height: 232, props: { menu: "runsort" } }));
    return v_flex().size_full().min_h(0).text_size(13)
      .when(!narrow, el => el.child(this.heading(t, this.agentsTitle(t)).mx(8).mt(6).child(sort)))
      .when(!narrow && agents().length === 0 && !this.agents.scan.runs.length && !pausedCount(), el => el.child(div().px(16).text_size(12).line_height("18px").text_color(t.dim)
        .tooltip("Agents that report their status, and dev servers, renders and other commands your projects run, with what each uses. Agents inside tmux may not report it.")
        .child("Nothing running. Agents, servers and long commands show up here.")))
      .child(v_flex().id("sheet-agents").flex_1().min_h(0).px(narrow ? 0 : 8)
        .overflow_y_scrollbar().mode("hover").children(this.agents.rows(t, narrow)))
      .when(narrow, el => el.child(h_flex().h(28).flex_none().items_center().justify_center()
        .child(div().id("sheet-agents-expand").text_color(t.dim).hover(s => s.text_color(t.foreground)).tooltip("Expand sidebar")
          .on_click(toggleSidebar).child("»"))));
  }

  render() {
    const t = theme();
    if (this.menu) return this.menu.render(t);
    const root = layout();
    const node = findNode(root, SIDEBAR.id);
    const width = node?.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    const narrow = !expanded(width);
    if (this.part === "top") rememberWidth(root, node);
    switch (this.part) {
      case "top": return this.top(t, narrow, window()?.platform === "macos", width);
      case "foot": return this.footer(t, narrow);
      case "agents": return this.agents ? this.agentList(t, narrow) : div().size_full();
      default: return this.spaces ? this.spaceList(t, narrow, window()?.platform === "macos", width) : div().size_full();
    }
  }
}
