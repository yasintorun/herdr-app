// New project dialog: { action: "create" | "clone" }. Creates an empty
// folder, or clones a git URL into one, under ~/Projects (or
// settings.json's projects.directory), then opens it as a new project.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { run, props, closeOverlay, theme, exec, home, appHome, readTextFile } from "herdr";

// The mod owns this preference; mirrors worktree's worktrees.directory.
async function root() {
  const raw = await readTextFile(`${appHome()}/settings.json`);
  const directory = (raw === null ? {} : JSON.parse(raw))?.projects?.directory ?? "~/Projects";
  if (typeof directory !== "string" || !directory.trim()) throw new Error("projects.directory must be a non-empty path.");
  let path = directory.replace(/\\/g, "/");
  const userHome = home().replace(/\\/g, "/");
  if (path === "~" || path.startsWith("~/")) path = userHome.replace(/\/$/, "") + path.slice(1);
  if (!path.startsWith("/") && !/^[A-Za-z]:\//.test(path)) throw new Error("projects.directory must be an absolute path or start with ~/.");
  return path.replace(/\/+$/, "");
}

const slug = (name) => {
  const normalized = name.normalize("NFC");
  return normalized.replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "") || "project";
};

// A repo's name from a clone URL: the last path segment, ".git" dropped.
const nameFromUrl = (url) => {
  const clean = url.trim().replace(/\/+$/, "").replace(/\.git$/, "");
  return clean.split(/[/:]/).pop() || "project";
};

async function ensureDir(path) {
  let r = await exec("mkdir", ["-p", path]);
  if (r.code === 0) return "";
  r = await exec("powershell.exe", ["-NoProfile", "-Command", `New-Item -ItemType Directory -Force -Path '${path.replace(/'/g, "''")}'`]);
  return r.code === 0 ? "" : (r.stderr || r.stdout || "Could not create the folder.").trim();
}

export default class NewProject extends View {
  init(_props, cx) {
    this.clone = props()?.action === "clone";
    this.input = InputState.new({ placeholder: this.clone ? "https://github.com/user/repo.git" : "Project name" });
    this.input.on("change", (_e, cx) => { this.error = ""; cx.notify(); });
    this.input.on("submit", (_e, cx) => this.go(cx));
    this.inputFocused = true;
    this.input.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.input.focus();
    cx.timer.after(50, () => this.input.focus());
    this.busy = false;
    this.error = "";
  }

  close() {
    closeOverlay(props().overlay);
  }

  go(cx) {
    if (this.busy) return;
    cx.spawn(async (cx) => this.work(cx));
  }

  async work(cx) {
    if (this.busy) return;
    this.busy = true;
    this.error = "";
    cx.notify();
    try { this.error = this.clone ? await this.doClone() : await this.doCreate(); }
    catch (error) { this.error = String(error); }
    this.busy = false;
    if (!this.error) this.close();
    cx.notify();
  }

  async doCreate() {
    const text = (this.input.value() ?? "").trim();
    if (!text) return "Type a project name.";
    const path = `${await root()}/${slug(text)}`;
    const err = await ensureDir(path);
    if (err) return err;
    run("space.new", { folder: path, name: text });
    return "";
  }

  async doClone() {
    const url = (this.input.value() ?? "").trim();
    if (!url) return "Type a repository URL.";
    const base = await root();
    const err = await ensureDir(base);
    if (err) return err;
    const path = `${base}/${slug(nameFromUrl(url))}`;
    const r = await exec("git", ["clone", url, path], { timeout: 600_000 });
    if (r.code !== 0) return (r.stderr || r.stdout || "git clone failed.").trim();
    run("space.new", { folder: path });
    return "";
  }

  key(e, cx) {
    if (e.key === "escape") { this.close(); cx.stop_propagation(); }
  }

  render() {
    const t = theme();
    const title = this.clone ? "Clone from URL" : "Create new project";
    const detail = this.clone
      ? "Clones into a new folder under ~/Projects and opens it."
      : "Creates an empty folder under ~/Projects and opens it.";
    return v_flex()
      .id("new-project")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .size_full()
      .p(16)
      .gap(10)
      .bg(t.popover)
      .text_size(13)
      .child(div().font_semibold().text_color(t.foreground).child(title))
      .child(div().text_color(t.muted).child(detail))
      .child(Input.new(this.input).h(32).px(10).items_center().rounded(6).border(1)
        .border_color(this.inputFocused ? t.accent : t.input).bg(t.background).text_color(t.foreground))
      .when(Boolean(this.error), (el) => el.child(div().text_color(t.blocked).child(this.error)))
      .child(div().flex_1())
      .child(h_flex().justify_end().text_size(11).text_color(t.dim).gap(6)
        .when(this.busy, (el) => el.child(div().frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 90)))
        .child(this.busy ? "working…" : `↵ ${this.clone ? "clone" : "create"} · esc cancel`));
  }
}
