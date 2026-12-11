import { div, image, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { agents, terminals, panes, focused, spaces, hc, run, setAgentOrder, layoutOptions, window } from "herdr";
import { RunScanner, formatCpu, formatRam, openPort, runSort, spacesOfTerminals } from "./runs.js";
import { PAUSED_LABEL, Pauser } from "./pause.js";

const rank = { blocked: 4, done: 3, working: 2, idle: 1 };
const STATUS_WORDS = { blocked: "Needs you", done: "Done", working: "Working", idle: "Idle" };
const urgency = status => rank[status] ?? 0;

// Keep the same title rules as the shipped Agents list.
const clean = s => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

function labelsFor(list) {
  const leads = new Map();
  for (const pane of panes()) {
    if (!pane.terminal) continue;
    const lead = leads.get(pane.tab);
    if (!lead || (!lead.program?.agent && (pane.program?.agent || (!lead.focused && pane.focused)))) leads.set(pane.tab, pane);
  }
  const tabs = new Map(spaces().flatMap(s => s.tabs).map(tab => [tab.id, tab]));
  const counts = new Map();
  for (const a of list) counts.set(a.tab, (counts.get(a.tab) ?? 0) + 1);
  const labels = new Map();
  const seen = new Map();
  for (const a of list) {
    const tab = tabs.get(a.tab);
    const many = counts.get(a.tab) > 1;
    const lead = many ? a : leads.get(a.tab);
    const program = lead?.program?.name;
    const live = clean(lead?.title);
    const path = /^[~/]|^[A-Za-z]:\\/.test((lead?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
    const telling = live && live !== (lead?.terminal ?? lead?.address) && live !== program && !path && !live.includes("@") && live.toLowerCase() !== lead?.program?.key;
    const label = tab ? ((tab.name === program || !tab.named || many) && telling ? live : tab.name) : a.title || a.program?.name || "";
    const detail = /^\d+$/.test(label) ? null : label;
    const key = JSON.stringify([a.space_name, detail]);
    seen.set(key, (seen.get(key) ?? 0) + 1);
    labels.set(a.address, { label, detail, key });
  }
  for (const entry of labels.values()) {
    if (entry.detail === null && seen.get(entry.key) > 1) entry.detail = entry.label;
  }
  return labels;
}

export function age(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function appIcon(program, size, t) {
  if (!program?.icon) return null;
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(t.foreground)
    : image(program.icon).size(size).flex_none();
}

function mark(t, status, compact = false) {
  if (status === "blocked") return h_flex().h(18).px(compact ? 4 : 6).flex_none().items_center().justify_center().rounded(5)
    .bg(t.blocked + "26").text_color(t.blocked).text_size(10.5).font_semibold().child(compact ? "!" : "Needs you");
  const slot = h_flex().w(14).flex_none().items_center().justify_center();
  if (status === "working") return slot.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900));
  const dot = div().size(7).rounded_full();
  if (status === "idle") return slot.child(dot.border(1.5).border_color(t.idle ?? t.dim));
  return status === "done" ? slot.child(dot.bg(t.done)) : slot;
}

// Agent address -> helpers folded (true) or shown (false), as the person last chose. Read fresh
// each time: several copies of this mod share the store, and none may write over another's click.
function helperChoices() {
  try {
    const value = JSON.parse(localStorage.getItem("helpers.folded") ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}
const saveHelperChoices = choices => localStorage.setItem("helpers.folded", JSON.stringify(choices));

export class AgentList {
  constructor(cx, persist) {
    this.persist = persist;
    this.idleOpen = localStorage.getItem("idle.open") === "true";
    this.folded = new Set();
    this.pendingPins = new Map();
    this.writingPins = new Set();
    this.restoringPins = new Set();
    try { this.changed = JSON.parse(localStorage.getItem("agents.changed") ?? "{}"); }
    catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};
    this.confirming = null; // the run whose stop waits for a second click
    this.hoveredRun = null;
    // What each project runs, rescanned every few seconds while the window shows.
    this.scan = new RunScanner(cx, persist);
    // Idle Claude sessions paused to give their memory back, and brought back when touched.
    this.pauser = new Pauser(cx, persist);

    if (persist) cx.timer.every(30000, cx => { if (window()?.visible && agents().length) cx.notify(); });
  }

  // RAM and CPU, right-aligned in fixed columns so rows line up.
  metrics(t, ramBytes, cpuPercent) {
    return h_flex().flex_none().items_center().text_size(11).text_color(t.dim)
      .child(div().w(46).text_right().child(formatRam(ramBytes) ?? ""))
      .child(div().w(38).text_right().child(formatCpu(cpuPercent) ?? ""));
  }

  // A Claude session paused while idle: a click brings the same conversation back.
  pausedRow(t, k) {
    return h_flex().id(`paused-${k.address}`).h(26).pl(10).pr(8).gap(7).rounded(7).flex_none().items_center()
      .text_size(12).text_color(t.muted).hover(s => s.bg(t.hover)).cursor_pointer()
      .tooltip("Paused to save memory while idle. Click to continue the same conversation.")
      .on_click((_e, cx) => {
        run("pane.focus", { terminal: k.address });
        this.pauser.resume(k.address, cx);
      })
      .child(svg("mods/workspace-chrome/pause.svg").size(12).flex_none().text_color(t.dim))
      .child(div().flex_1().min_w(0).truncate().child(k.name || "Claude"))
      .child(div().flex_none().text_size(11).text_color(t.dim).child("Paused"))
      .child(div().w(16).flex_none());
  }

  runRow(t, job) {
    const confirming = this.confirming === job.key;
    const hovered = this.hoveredRun === job.key;
    const stop = (_e, cx) => {
      cx.stop_propagation();
      if (!confirming) {
        this.confirming = job.key;
        cx.timer.after(4000, cx => { if (this.confirming === job.key) { this.confirming = null; cx.notify(); } });
      } else {
        this.confirming = null;
        this.scan.stop(job, cx);
      }
      cx.notify();
    };
    const command = (job.command ?? job.name).length > 400 ? `${(job.command ?? job.name).slice(0, 400)}…` : (job.command ?? job.name);
    const tip = [command, `pid ${job.pid}`, job.detached ? "Not in a Herdr terminal (its tab closed, or it started elsewhere in this project)" : null].filter(Boolean).join("\n");
    return h_flex().id(`run-${job.key}`).h(26).pl(10).pr(8).gap(7).rounded(7).flex_none().items_center()
      .text_size(12).hover(s => s.bg(t.hover)).tooltip(tip)
      .when(Boolean(job.terminal), el => el.cursor_pointer().on_click(() => run("pane.focus", { terminal: job.terminal })))
      .on_hover((over, cx) => {
        if (over) this.hoveredRun = job.key;
        else if (this.hoveredRun === job.key) this.hoveredRun = null;
        cx.notify();
      })
      .child(svg(`mods/workspace-chrome/${job.ports.length ? "server" : "terminal"}.svg`).size(12).flex_none().text_color(t.dim))
      .child(h_flex().flex_1().min_w(0).gap(5).items_center()
        .child(div().min_w(0).truncate().text_color(job.detached ? t.muted : t.foreground).child(job.name))
        .children(job.ports.slice(0, 3).map(port => div().id(`run-port-${job.key}-${port}`).flex_none().px(4).rounded(4)
          .text_size(10.5).text_color(t.dim).bg(t.hover).cursor_pointer().hover(s => s.text_color(t.foreground))
          .tooltip(`Open http://localhost:${port}`)
          .on_click((_e, cx) => { cx.stop_propagation(); openPort(port); })
          .child(`:${port}`))))
      .child(this.metrics(t, job.ramBytes, job.cpuPercent))
      .child(confirming
        ? div().id(`run-stop-${job.key}`).flex_none().h(18).px(6).rounded(5).text_size(10.5).font_semibold()
          .bg(t.blocked + "26").text_color(t.blocked).cursor_pointer().tooltip("Click again to end it and what it started")
          .on_click(stop).child("Stop")
        : h_flex().id(`run-stop-${job.key}`).w(16).h(18).flex_none().items_center().justify_center().rounded(4)
          .when(hovered, el => el.text_color(t.dim).cursor_pointer().hover(s => s.bg(t.hover).text_color(t.blocked))
            .tooltip(`Stop ${job.name}`).on_click(stop).child(svg("mods/workspace-chrome/x.svg").size(12))));
  }

  restorePins(all) {
    const stored = localStorage.getItem("agents.pendingPins");
    if (!stored) return;
    let pins;
    try { pins = JSON.parse(stored); } catch { return; }
    if (!Array.isArray(pins) || !pins.length) return;

    const live = new Map(all.filter(terminal => terminal.state === "live").map(terminal => [terminal.address, terminal]));
    // The core's label is the confirmation, even if the write was sent earlier.
    const pending = pins.filter(address => {
      if (typeof address !== "string" || !address) return false;
      const terminal = live.get(address);
      if (!terminal || terminal.labels?.["herdr.pinned"]) {
        this.restoringPins.delete(address);
        return !terminal;
      }
      if (!this.restoringPins.has(address)) {
        this.restoringPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length !== pins.length) localStorage.setItem("agents.pendingPins", JSON.stringify(pending));
  }

  togglePin(agent, cx) {
    const request = this.pendingPins.get(agent.address);
    this.writePin(agent.address, !(request?.visible ? request.pinned : agent.pinned), cx);
  }

  writePin(address, pinned, cx) {
    const request = { pinned, accepted: false, visible: true };
    this.pendingPins.set(address, request);
    this.hovered = null;
    cx.notify();
    // The feedback can expire while an older request still holds up this one.
    cx.timer.after(4000, cx => {
      if (this.pendingPins.get(address) !== request) return;
      request.visible = false;
      if (request.accepted) this.pendingPins.delete(address);
      cx.notify();
    });

    // Use the same core label as terminal.pin, with a result we can check.
    // Serialize clicks on one row so a slow pin cannot overwrite a newer unpin.
    if (this.writingPins.has(address)) return;
    this.writingPins.add(address);
    cx.spawn(async cx => {
      try {
        for (let next = this.pendingPins.get(address); next; next = this.pendingPins.get(address)) {
          let accepted = false;
          try {
            const result = await hc(["label", address, `herdr.pinned=${next.pinned ? "1" : ""}`]);
            accepted = result.code === 0;
          } catch {}
          if (this.pendingPins.get(address) !== next) continue;
          if (accepted && next.visible) next.accepted = true;
          else this.pendingPins.delete(address);
          cx.notify();
          break;
        }
      } finally {
        this.writingPins.delete(address);
      }
    });
  }

  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const status = a.status === "done" ? "idle" : a.status;
      const previous = this.changed[a.address];
      if ((previous?.s ?? previous?.status) === status) continue;
      this.changed[a.address] = { s: status, at: now };
      dirty = true;
    }
    if (!dirty) return;
    const addresses = new Set(list.map(a => a.address));
    for (const [address, entry] of Object.entries(this.changed)) {
      if (!addresses.has(address) && now - entry.at > 30 * 86400000) {
        delete this.changed[address];
      }
    }
    // A fold outlives its agent only as long as the agent's age record does.
    if (this.persist) {
      const choices = helperChoices();
      const stale = Object.keys(choices).filter(a => !addresses.has(a) && !(a in this.changed));
      if (stale.length) { for (const a of stale) delete choices[a]; saveHelperChoices(choices); }
    }
    if (this.persist) localStorage.setItem("agents.changed", JSON.stringify(this.changed));
  }

  row(t, a, { label, detail }, members, now, byPriority, folded, forced, cost) {
    const toggle = (_e, cx) => {
      cx.stop_propagation();
      saveHelperChoices({ ...helperChoices(), [a.address]: !folded });
      cx.notify();
    };
    const duration = age(now - this.changed[a.address].at);
    const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
    const pic = appIcon(a.program, 15, t);
    const full = byPriority || a.pinned;
    const title = full ? a.space_name || label : detail ?? (/^\d+$/.test(label) ? a.program?.name || label : label);
    const helperStatus = members.reduce((top, kid) => urgency(kid.status) > urgency(top) ? kid.status : top, null);
    return h_flex().id(`agent-${a.address}`).h(30).px(8).gap(7).rounded(7).flex_none().items_center()
      .when(a.focused, el => el.bg(t.selected))
      .hover(s => s.bg(t.hover)).cursor_pointer()
      .tooltip([[a.space_name, detail, machine].filter(Boolean).join(" · "), `${STATUS_WORDS[a.status] ?? "Idle"} for ${duration}`].join("\n"))
      .on_hover((over, cx) => {
        if (over) this.hovered = a.address;
        else if (this.hovered === a.address) this.hovered = null;
        cx.notify();
      })
      .on_click(() => run("pane.focus", { pane: a.pane }))
      .when(Boolean(pic), el => el.child(div().id(`agent-icon-${a.address}`).flex_none().child(pic)
        .when(members.length > 0 && !forced, icon => icon.on_click(toggle))))
      .child(h_flex().flex_1().min_w(0).items_center().gap(5)
        .child(div().min_w(0).max_w(full && detail ? 112 : 200).truncate().text_color(a.status === "idle" && !a.focused ? t.muted : t.foreground).child(title))
        .when(full && Boolean(detail), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`· ${detail}`))))
      .when(Boolean(machine), el => el.child(div().text_size(10).text_color(t.dim).child(machine)))
      .when(members.length > 0, el => el.child(h_flex().id(`helper-fold-${a.address}`).gap(2).flex_none().items_center()
        .text_size(11.5).text_color(folded ? t[helperStatus] ?? t.dim : t.dim)
        .when(!forced, btn => btn.h(18).px(3).rounded(4).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(toggle).tooltip(folded ? "Show helpers" : "Hide helpers"))
        .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11))
        .when(folded, btn => btn.child(String(members.length)))))
      .when(this.hovered === a.address, el => el.child(
        div().id(`pin-${a.address}`).p(2).rounded(4).flex_none().text_color(t.dim).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip(a.pinned ? "Unpin" : "Pin to the top")
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.togglePin(a, cx);
          })
          .child(svg(`mods/workspace-chrome/${a.pinned ? "pin-off" : "pin"}.svg`).size(13))))
      .when(Boolean(cost), el => el.child(this.metrics(t, cost.ramBytes, cost.cpuPercent)))
      .when(!cost && this.hovered !== a.address, el => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child(duration)))
      .child(h_flex().min_w(16).flex_none().justify_center().child(mark(t, a.status, byPriority && !a.pinned)));
  }

  subRow(t, parent, { terminal: k, status, lines }, shown, listed, byPriority) {
    const pic = appIcon(k.program, 14, t);
    return h_flex().id(`helper-${parent}-${k.address}`).h(26).pl(28).pr(8).rounded(7).flex_none().items_center()
      .when(k.address === shown, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
      .on_click(() => run(listed.has(k.address) ? "pane.focus" : "terminal.peek", { terminal: k.address }))
      .children(lines.map(line => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(line), el => el.border_l(1.5).border_color(t.input))
        .when(line === "└" || line === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().min_w(0).truncate().text_color(k.address === shown ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(mark(t, status, byPriority));
  }

  rows(t, rail) {
    const all = terminals();
    if (this.persist) this.restorePins(all);
    // Claude started hidden to read a token's limits is no agent of the person's.
    const probes = new Set(all.filter(k => k.labels?.["herdr.probe"]).map(k => k.address));
    const list = agents().filter(agent => !probes.has(agent.address)).map(agent => {
      const request = this.pendingPins.get(agent.address);
      if (!request?.visible) return agent;
      if (request.accepted && agent.pinned === request.pinned) {
        this.pendingPins.delete(agent.address);
        return agent;
      }
      return { ...agent, pinned: request.pinned };
    });
    const listed = new Map(list.map(a => [a.address, a.status]));
    const families = new Map();
    for (const k of all) {
      if (!k.parent || k.state !== "live") continue;
      if (!families.has(k.parent)) families.set(k.parent, []);
      families.get(k.parent).push(k);
    }
    const tree = (parent, lead = []) => {
      const members = families.get(parent) ?? [];
      return members.flatMap((k, i) => {
        const last = i === members.length - 1;
        const status = listed.get(k.address) ?? (k.status === "error" ? "blocked" : k.status === "done" ? "idle" : k.status);
        return [{ terminal: k, status, lines: [...lead, last ? "└" : "├"] }, ...tree(k.address, [...lead, last ? "" : "│"])];
      });
    };
    const helpers = new Map(list.map(a => [a.address, tree(a.address)]));
    const nested = new Set([...helpers.values()].flatMap(ks => ks.map(k => k.terminal.address)));
    const status = a => [a.status, ...helpers.get(a.address).map(k => k.status === "done" ? "idle" : k.status)]
      .reduce((top, next) => urgency(next) > urgency(top) ? next : top, null);
    const now = Date.now();
    this.track(list, now);
    const top = list.filter(a => rail || a.pinned || !nested.has(a.address)).map(a => ({ agent: a, state: status(a) }));
    // The rail shows agents only, most urgent first.
    if (rail) {
      top.sort((a, b) => urgency(b.state) - urgency(a.state)
        || this.changed[b.agent.address].at - this.changed[a.agent.address].at
        || b.agent.seq - a.agent.seq);
      const ordered = [...top.filter(item => item.agent.pinned), ...top.filter(item => !item.agent.pinned)];
      setAgentOrder(ordered.map(({ agent }) => agent.address));
      // A fixed cell centered in the rail: the rail is wider where window buttons sit above it.
      return ordered.map(({ agent: a }, i) => h_flex().flex_none().justify_center().child(h_flex().id(`agent-${a.address}`).w(36).h(26).px(1).gap(3)
        .rounded(6).flex_none().items_center().when(a.focused, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
        .tooltip(`${a.space_name} · ${a.tab_name}`).on_click(() => run("pane.focus", { pane: a.pane }))
        .child(h_flex().flex_1().min_w(0).justify_end().child(appIcon(a.program, 15, t) ?? div().text_color(a.focused ? t.foreground : t.muted).child(String(i + 1))))
        .child(mark(t, a.status, true))));
    }

    // Runs: each project with its agents and what runs in it, ordered by memory, CPU or name.
    const sort = runSort();
    const titles = labelsFor(top.map(({ agent }) => agent));
    // A paused session has ended its program: it costs nothing until it comes back.
    const costOf = item => item.run ?? (item.agent ? this.scan.agentCost.get(item.agent.address) : null) ?? null;
    const nameOf = item => item.run ? item.run.name : item.paused ? item.paused.name || "Claude" : titles.get(item.agent.address)?.label ?? "";
    const metric = item => sort === "cpu" ? costOf(item)?.cpuPercent ?? 0 : costOf(item)?.ramBytes ?? 0;
    const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
    const compare = (a, b) => sort === "name" ? byName(nameOf(a), nameOf(b)) : metric(b) - metric(a) || byName(nameOf(a), nameOf(b));
    const pinned = top.filter(item => item.agent.pinned).sort(compare);
    const names = new Map(spaces().map(s => [s.id, s.name]));
    const projects = new Map();
    const project = id => {
      if (!projects.has(id)) projects.set(id, { id, label: names.get(id) ?? "Elsewhere", items: [] });
      return projects.get(id);
    };
    for (const item of top) if (!item.agent.pinned) project(item.agent.space).items.push(item);
    for (const job of this.scan.runs) if (names.has(job.space)) project(job.space).items.push({ run: job });
    const spaceOf = spacesOfTerminals(all);
    for (const k of all) {
      const space = k.labels?.[PAUSED_LABEL] && k.state === "live" ? spaceOf.get(k.address) : null;
      if (space && names.has(space)) project(space).items.push({ paused: k });
    }
    const total = items => items.reduce((sum, item) => ({
      ramBytes: sum.ramBytes + (costOf(item)?.ramBytes ?? 0),
      cpuPercent: costOf(item)?.cpuPercent == null ? sum.cpuPercent : (sum.cpuPercent ?? 0) + costOf(item).cpuPercent,
    }), { ramBytes: 0, cpuPercent: null });
    const groups = [...projects.values()];
    for (const group of groups) {
      group.items.sort(compare);
      group.cost = total(group.items);
    }
    groups.sort((a, b) => sort === "name" ? byName(a.label, b.label)
      : (sort === "cpu" ? (b.cost.cpuPercent ?? 0) - (a.cost.cpuPercent ?? 0) : b.cost.ramBytes - a.cost.ramBytes) || byName(a.label, b.label));
    if (pinned.length) groups.unshift({ id: "pinned", label: "Pinned", items: pinned, cost: total(pinned) });
    setAgentOrder(groups.flatMap(group => group.items.filter(item => item.agent).map(item => item.agent.address)));

    const shown = focused()?.agent;
    const choices = helperChoices();
    return groups.flatMap(({ id, label, items, cost }) => {
      const open = !this.folded.has(id);
      const urgent = items.reduce((top, item) => item.agent && urgency(item.agent.status) > urgency(top) ? item.agent.status : top, null);
      const header = h_flex().id(`run-project-${id}`).mt(4).h(26).px(8).gap(7).flex_none().items_center().text_size(11.5)
        .text_color(t.dim).rounded(7).hover(s => s.bg(t.hover)).cursor_pointer()
        .on_click((_e, cx) => {
          if (open) this.folded.add(id);
          else this.folded.delete(id);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
        .child(div().flex_1().min_w(0).truncate().font_medium().text_color(t.muted).child(label))
        .when(!open, el => el.child(div().flex_none().child(String(items.length))))
        .when(!open && urgent && urgent !== "idle", el => el.child(mark(t, urgent, true)))
        .child(this.metrics(t, cost.ramBytes, cost.cpuPercent))
        .child(div().w(16).flex_none());
      if (!open) return [header];
      return [header, ...items.flatMap(item => {
        if (item.run) return [this.runRow(t, item.run)];
        if (item.paused) return [this.pausedRow(t, item.paused)];
        const a = item.agent;
        const kids = helpers.get(a.address);
        const forced = kids.some(k => k.status === "blocked");
        // Until the person chooses, the layout's option decides; a helper that needs you always shows.
        const folded = (choices[a.address] ?? layoutOptions().helpers === "folded") && !forced;
        return [this.row(t, a, titles.get(a.address), kids, now, id === "pinned", folded, forced, costOf(item) ?? { ramBytes: 0, cpuPercent: null }),
          ...(folded ? [] : kids.map(k => this.subRow(t, a.address, k, shown, listed, false)))];
      })];
    });
  }
}
