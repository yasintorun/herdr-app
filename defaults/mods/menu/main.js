// Context menus (Herdr's items). Opened as a popup with
// props { tab: "pane" | "tab" | "space" | "global", target }.
// ↑/↓ move, Enter runs, Esc closes. An item is [label, command, args];
// a command "worktree" opens the worktree dialog instead.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { run, props, closeOverlay, openOverlay, theme, keys, window, terminals, spaces, panes, exec, shared, setShared } from "herdr";

// Same keys the sidebar (defaults/mods/spaces/main.js) uses for its nested
// project groups: a tiny shared tree, no core/protocol involvement.
const GROUPS_KEY = "project.groups";
const TREE_KEY = "project.group_tree";
function groupPath(tree, id) {
  const names = [];
  let cur = tree.find((g) => g.id === id);
  while (cur) { names.unshift(cur.name); cur = tree.find((g) => g.id === cur.parent); }
  return names.join(" / ");
}

// "Continue as <account>": a Claude session in a pane starts again, the same conversation,
// under another account (the sidebar's foot does it: this popup closes at once). One item
// per account but the one it runs under, each with its fullest limit.
function claudePane(tab, pane) {
  const all = terminals();
  const claude = (p) => {
    const t = p.terminal && all.find((k) => k.address === p.terminal);
    return t && /^claude(\.exe)?$/i.test(t.foreground?.name ?? "") ? { pane: p.pane, account: t.labels?.["herdr.account"] || "system" } : null;
  };
  const list = panes().filter((p) => (pane ? p.pane === pane : p.tab === tab));
  return claude(list.find((p) => p.focused) ?? {}) ?? list.map(claude).find(Boolean) ?? null;
}

function continueItems(found) {
  if (!found) return [];
  const info = shared("account.info") ?? {};
  const fullest = (id) => {
    const limits = (info[id]?.limits ?? []).filter((l) => l.resetsAt === null || l.resetsAt > Date.now());
    const top = limits.reduce((top, l) => (top === null || l.percent > top.percent ? l : top), null);
    return top ? `${Math.round(top.percent)}%` : "";
  };
  const list = (Array.isArray(shared("account.list")) ? shared("account.list") : []).filter((a) => a && typeof a.id === "string");
  const accounts = [
    { id: "system", title: info.system?.email ?? "this computer's login" },
    ...list.map((a) => ({ id: a.id, title: a.label || info[a.id]?.email || a.email || "Claude account" })),
  ];
  return accounts.filter((a) => a.id !== found.account)
    .map((a) => [`Continue as ${a.title}`, "account.continue", { pane: found.pane, account: a.id }, fullest(a.id)]);
}

// Where a space is now: its first terminal's live folder, else where it was made.
function place(s) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return panes().find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}

// A space's checkout: "main" (a repo's own), "linked" (a worktree), or null.
async function checkout(folder, on) {
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder, on });
  const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: folder, on });
  if (top.code !== 0 || common.code !== 0) return null;
  return common.stdout.trim() === `${top.stdout.trim()}/.git` ? "main" : "linked";
}

function items(p, git) {
  p = p ?? {};
  const tg = p.target ?? {};
  switch (p.tab) {
    case "pane": {
      // A kept sub-agent can go back under its parent, still running.
      const all = terminals();
      const term = all.find((t) => t.address === tg.terminal);
      const parent = term?.parent && all.find((t) => t.address === term.parent);
      // Once they go to the program, Shift+right-click still opens this menu.
      const toProgram = term?.labels?.["herdr.right-click"] === "program";
      // A terminal shown outside a tab (a layout terminal block, a window) has
      // no pane to split, zoom or close: its pane is the block's id.
      const inTab = panes().some((pane) => pane.pane === tg.pane);
      return [
        ...(inTab
          ? [
              ["Rename", "pane.rename", { pane: tg.pane }],
              ["Split right", "pane.split", { direction: "right", pane: tg.pane }],
              ["Split down", "pane.split", { direction: "down", pane: tg.pane }],
              ["Zoom", "pane.zoom", { pane: tg.pane }],
            ]
          : []),
        ...(term
          ? [
              toProgram
                ? ["Use Herdr right-click menu", "terminal.right_click", { terminal: term.address, to: "menu" }]
                : ["Send right-clicks to pane", "terminal.right_click", { terminal: term.address, to: "program" }],
            ]
          : []),
        ...(parent ? [[`Send back to ${parent.name || parent.address}`, "terminal.park", { terminal: term.address }]] : []),
        ...(inTab ? continueItems(claudePane(null, tg.pane)) : []),
        ...(inTab ? [["Close pane", "pane.close", { pane: tg.pane }]] : []),
      ];
    }
    case "tab":
      return [
        ["Rename", "tab.rename", { id: tg.id }],
        ["New tab", "tab.new", { space: tg.space }],
        ...continueItems(claudePane(tg.id, null)),
        ["Close", "tab.close", { id: tg.id }],
      ];
    case "space": {
      const tree = shared(TREE_KEY) ?? [];
      const inGroup = (shared(GROUPS_KEY) ?? {})[tg.id];
      return [
        ["Rename", "space.rename", { id: tg.id }],
        ...(git ? [["New worktree", "worktree", { space: tg.id, action: "new" }], ["Open worktree", "worktree", { space: tg.id, action: "open" }]] : []),
        ...(git === "linked" ? [["Remove worktree", "worktree", { space: tg.id, action: "remove" }]] : []),
        ...tree.map((g) => [`Move to ${groupPath(tree, g.id)}`, "group.move", { id: tg.id, group: g.id }]),
        ...(inGroup ? [["Remove from group", "group.move", { id: tg.id, group: null }]] : []),
        ["Delete project…", "space.close", { id: tg.id }],
      ];
    }
    case "group":
      return [["Delete group", "group.delete", { id: tg.id }]];
    default:
      return [
        ["New project", "space.new", {}],
        ["Keybinds", "app.help", {}],
        ["Theme: graphite", "app.theme", { name: "graphite" }],
        ["Theme: ink", "app.theme", { name: "ink" }],
        ["Theme: moss", "app.theme", { name: "moss" }],
        ["Theme: atom one dark", "app.theme", { name: "atom-one-dark" }],
      ];
  }
}

function menuIcon(command, args) {
  const name = command === "account.continue" ? "layers" : command.endsWith(".close") ? "x" : command.endsWith(".rename") ? "square-pen" : command.endsWith(".new") ? "plus" : command === "worktree" ? "git-branch" : command === "app.help" ? "terminal" : command === "app.theme" ? "settings" : command === "pane.split" ? (args?.direction === "down" ? "panel-bottom" : "panel-right") : command === "pane.zoom" ? "square" : "terminal";
  return `mods/workspace-chrome/${name}.svg`;
}

function formatShortcut(keys, mac) {
  const labels = mac
    ? { control: "⌃", alt: "⌥", shift: "⇧", platform: "⌘", function: "Fn" }
    : { control: "Ctrl", alt: "Alt", shift: "⇧", platform: "Super", function: "Fn" };
  const modifier = new Map([
    ["ctrl", "control"], ["alt", "alt"], ["shift", "shift"], ["fn", "function"],
    ["cmd", "platform"], ["super", "platform"], ["win", "platform"],
    ["secondary", mac ? "platform" : "control"],
  ]);
  const keyLabels = new Map([...Object.entries(labels), ["escape", "Esc"], ["pageup", "Page Up"], ["pagedown", "Page Down"]]);
  const lowerAscii = text => text.replace(/[A-Z]/g, letter => letter.toLowerCase());

  return (keys ?? "").split(/\p{White_Space}+/u).filter(Boolean).map(stroke => {
    const parts = stroke.split("-");
    const held = new Set();
    let key;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const lower = lowerAscii(part);
      const mod = modifier.get(lower);
      if (mod) {
        held.add(mod);
      } else if (i === parts.length - 1) {
        if (/^[A-Z]$/.test(part)) held.add("shift");
        key = lower;
      } else if (parts[i + 1] === "" && stroke.endsWith("-")) {
        key = "-";
        break;
      } else if (parts[i + 1].length > 1 && parts[i + 1].startsWith(">")) {
        key = part;
        i++;
      } else {
        return stroke;
      }
    }
    // A modifier-only stroke presses the first held key in GPUI's priority order.
    if (key === undefined) {
      key = ["shift", "control", "alt", "platform", "function"].find(mod => held.has(mod));
      if (key === undefined) return stroke;
      held.delete(key);
    }
    const first = [...key][0] ?? "";
    const label = keyLabels.get(key) ?? first.toUpperCase() + key.slice(first.length);
    return [...Object.keys(labels).filter(mod => held.has(mod)).map(mod => labels[mod]), label].join(mac ? "" : " ");
  }).join(", ");
}

// The key bound to a command, for the hint on the right.
function shortcut(name, args) {
  // `pane.split:right` binds pane.split with { direction: "right" }.
  const value = args && Object.values(args)[0];
  const k = keys().find((b) => b.section === "global" && (b.action === name || b.action === `${name}:${value}`));
  return formatShortcut(k?.keys, window()?.platform === "macos");
}

export default class Menu extends View {
  init(_props, cx) {
    this.at = 0;
    this.git = null;
    this.handle = cx.focus_handle();
    this.handle.focus();
    const p = props();
    const space = p?.tab === "space" && spaces().find((s) => s.id === p.target?.id);
    const folder = space && place(space);
    if (folder)
      cx.spawn(async (cx) => {
        this.git = await checkout(folder, space.machine).catch(() => null);
        cx.notify();
      });
  }

  choose(i, cx) {
    const it = items(props(), this.git)[i];
    if (!it) return;
    closeOverlay(props()?.overlay);
    if (it[1] === "worktree") openOverlay({ mod: "worktree", kind: "dialog", ...(it[2].action === "open" ? { width: 560, height: 480 } : { width: 440, height: 260 }), props: it[2] });
    else if (it[1] === "group.move") {
      const groups = { ...(shared(GROUPS_KEY) ?? {}) };
      if (it[2].group) groups[it[2].id] = it[2].group;
      else delete groups[it[2].id];
      setShared(GROUPS_KEY, groups);
    } else if (it[1] === "group.delete") {
      const tree = shared(TREE_KEY) ?? [];
      const dead = it[2].id;
      const parent = tree.find((g) => g.id === dead)?.parent ?? null;
      setShared(TREE_KEY, tree.filter((g) => g.id !== dead).map((g) => (g.parent === dead ? { ...g, parent } : g)));
      const groups = { ...(shared(GROUPS_KEY) ?? {}) };
      for (const [id, gid] of Object.entries(groups)) if (gid === dead) delete groups[id];
      setShared(GROUPS_KEY, groups);
    } else if (it[1] === "account.continue") {
      setShared("account.todo", { ...(shared("account.todo") ?? {}), continue: it[2] });
    } else run(it[1], it[2]);
  }

  render(cx) {
    const t = theme();
    const list = items(props(), this.git);
    return v_flex()
      .id("menu")
      .track_focus(this.handle)
      .w_full()
      .min_h(0)
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.at = (this.at + 1) % list.length;
        else if (e.key === "up") this.at = (this.at + list.length - 1) % list.length;
        else if (e.key === "enter") this.choose(this.at, cx);
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.notify();
      })
      .children(
        list.map((it, i) =>
          v_flex()
            .when(i > 0 && (it[1].endsWith(".close") || it[1] === "app.help" || (it[1] === "app.theme" && list[i - 1][1] !== "app.theme") || (it[1] === "account.continue" && list[i - 1][1] !== "account.continue")), el => el.child(div().mx(7).my(4).h(1).bg(t.border)))
            .child(h_flex()
            .id(`mi-${i}`)
            .h(31)
            .px(8)
            .gap(9)
            .rounded(7)
            .items_center()
            .justify_between()
            .text_color(t.foreground)
            .when(i === this.at, (el) => el.bg(t.selected))
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.choose(i, cx))
            .child(svg(menuIcon(it[1], it[2])).size(14).flex_none().text_color(t.muted))
            .child(div().flex_1().min_w(0).truncate().child(it[0]))
            .child(div().text_size(11).text_color(t.dim).child(it[3] ?? shortcut(it[1], it[2])))),
        ),
      );
  }
}
