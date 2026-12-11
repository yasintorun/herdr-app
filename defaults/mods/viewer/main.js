// A text file in a tab: Markdown rendered (its source a click away), other text
// read-only with highlighting, and a way out to the program the system opens it with.
// props { file }: its full path on this computer.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, TextView } from "gpui-base";
import { exec, props, readTextFile, settings, theme, window } from "herdr";

const LANG = { markdown: "md", mdx: "md", jsonc: "json", yml: "yaml", toml: "yaml" };
const PROSE = new Set(["md", "markdown", "mdx", "txt", "text", "log"]);
const MARKDOWN = new Set(["md", "markdown", "mdx"]);
const MAX_RENDERED = 300_000; // longer Markdown shows as source: rendering it costs more

function openWithSystem(path) {
  const platform = window()?.platform;
  if (platform === "windows") return exec("rundll32.exe", ["url.dll,FileProtocolHandler", path]);
  return exec(platform === "macos" ? "open" : "xdg-open", [path]);
}

function button(id, label, tip, onClick, t) {
  return div().id(id).flex_none().px(8).h(22).rounded(6).flex().items_center()
    .text_size(11.5).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
    .tooltip(tip).on_click(onClick).child(label);
}

export default class Viewer extends View {
  init(_props, cx) {
    this.load(cx);
  }

  load(cx) {
    const file = props()?.file ?? null;
    this.file = file;
    this.code?.release();
    this.code = null;
    this.text = null;
    this.source = false;
    this.error = file ? null : "No file to show";
    if (!file) return;
    const ext = /\.([^./\\]+)$/.exec(file)?.[1]?.toLowerCase() ?? "txt";
    this.markdown = MARKDOWN.has(ext);
    cx.spawn(async (cx) => {
      try {
        const text = await readTextFile(file);
        if (this.file !== file) return;
        if (text === null) this.error = "This file is no longer there";
        else if (text.includes("\0")) this.error = "A binary file: open it with the system app";
        else {
          const t = theme();
          this.text = text;
          this.code = EditorState.new({
            language: LANG[ext] ?? ext, readonly: true, value: text, soft_wrap: PROSE.has(ext),
            syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 },
          });
          if (text.length > MAX_RENDERED) this.markdown = false;
        }
      } catch {
        if (this.file === file) this.error = "Too large to show here (over 1 MiB), or unreadable: open it with the system app";
      }
      cx.notify();
    });
  }

  render(cx) {
    if ((props()?.file ?? null) !== this.file) this.load(cx);
    const t = theme();
    const font = settings();
    const rendered = this.markdown && !this.source && this.text !== null;
    const body = rendered
      ? div().id("viewer-scroll").flex_1().min_h(0).overflow_y_scroll().px(24).py(16)
        .child(TextView.markdown("viewer-markdown", this.text).selectable(true))
      : this.code
        ? Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0)
        : div().flex_1().p(16).text_color(t.dim).child(this.error ?? "Loading…");
    return v_flex().id("viewer").size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13)
      .child(h_flex().h(32).flex_none().px(12).gap(4).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(this.file ?? ""))
        .when(this.markdown && this.text !== null, (el) => el.child(button("viewer-source", this.source ? "Rendered" : "Source",
          this.source ? "Show the Markdown rendered" : "Show the Markdown source", (_e, cx) => { this.source = !this.source; cx.notify(); }, t)))
        .when(Boolean(this.file), (el) => el.child(button("viewer-open", "Open with system app",
          "Open it with the program your system uses for it", () => { openWithSystem(this.file); }, t))))
      .child(body);
  }
}
