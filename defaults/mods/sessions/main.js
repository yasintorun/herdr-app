// A panel listing each recognized agent CLI's own earlier sessions for the
// focused pane's folder, grouped by agent and newest first. Clicking one
// resumes it in a new tab.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, panes, focused, exec, knownAgents, home, run, theme, settings, window, props } from "herdr";

function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on };
}
const key = () => JSON.stringify(location());
const MAX_PER_PROVIDER = 30;
const SCAN_LIMIT = 100; // files dated by their last message before the newest are kept

// Claude Code's own directory naming: every character that isn't a plain
// ASCII letter or digit becomes one literal "-" (confirmed against a real
// session's own recorded "cwd" field, not guessed).
const encodeCwd = (path) => path.replace(/[^a-zA-Z0-9]/g, "-");

// readTextFile caps at 1 MiB, well under a real project's bigger session
// files (seen past 15 MiB), so it can't read these whole. Only a bounded
// prefix is read for the title - a session's own ai-title (or its first
// message, as a fallback) appears in the first few exchanges.
//
// "when" is the session's last message, read from the file's end: Claude
// Code keeps appending bookkeeping to old sessions (owner, request route,
// permission mode, costs), so a file's last-write time can be today for a
// conversation last touched weeks ago. Only user and assistant entries count;
// a file with none in its last 4 MiB falls back to its write time. Write time
// is never earlier than the last message, so the SCAN_LIMIT newest files by
// write time hold every session newer than the oldest of them.
//
// One exec call lists, dates, keeps the MAX_PER_PROVIDER newest and reads
// each one's head, rather than one call per file.
async function claudeSessionsWindows(dir) {
  const script = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
& {
  param($p)
  if (-not (Test-Path -LiteralPath $p)) { '[]'; return }
  function Get-LastMessage($path, $fallback) {
    foreach ($size in 262144, 4194304) {
      $stream = [IO.File]::Open($path, 'Open', 'Read', 'ReadWrite')
      try {
        $count = [int][Math]::Min($size, $stream.Length)
        $whole = $count -eq $stream.Length
        $null = $stream.Seek(-$count, 'End')
        $buffer = New-Object byte[] $count
        $read = 0
        while ($read -lt $count) { $n = $stream.Read($buffer, $read, $count - $read); if ($n -le 0) { break }; $read += $n }
      } finally { $stream.Dispose() }
      $lines = [System.Text.Encoding]::UTF8.GetString($buffer, 0, $read).Split([char]10)
      $first = if ($whole) { 0 } else { 1 }
      for ($i = $lines.Length - 1; $i -ge $first; $i--) {
        $line = $lines[$i]
        if (-not ($line.Contains('"type":"user"') -or $line.Contains('"type":"assistant"'))) { continue }
        try { $entry = $line | ConvertFrom-Json -ErrorAction Stop } catch { continue }
        if (($entry.type -eq 'user' -or $entry.type -eq 'assistant') -and $entry.timestamp -and -not $entry.isMeta) {
          if ($entry.timestamp -is [DateTime]) { return $entry.timestamp.ToUniversalTime().ToString('o') }
          return [string]$entry.timestamp
        }
      }
      if ($whole) { break }
    }
    $fallback
  }
  $files = Get-ChildItem -LiteralPath $p -Filter *.jsonl -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First ${SCAN_LIMIT}
  $dated = foreach ($f in $files) { [PSCustomObject]@{ file = $f; when = (Get-LastMessage $f.FullName $f.LastWriteTimeUtc.ToString('o')) } }
  $newest = @($dated) | Sort-Object { [DateTime]::Parse($_.when, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind) } -Descending | Select-Object -First ${MAX_PER_PROVIDER}
  $results = foreach ($d in $newest) {
    $f = $d.file
    $title = $null
    foreach ($line in (Get-Content -LiteralPath $f.FullName -TotalCount 100 -Encoding UTF8 -ErrorAction SilentlyContinue)) {
      if (-not $line -or -not ($line.Contains('"type":"ai-title"') -or (-not $title -and $line.Contains('"type":"user"')))) { continue }
      try { $entry = $line | ConvertFrom-Json -ErrorAction Stop } catch { continue }
      if ($entry.type -eq 'ai-title' -and $entry.aiTitle) { $title = $entry.aiTitle }
      elseif (-not $title -and $entry.type -eq 'user' -and $entry.message.content) {
        $c = $entry.message.content
        if ($c -is [string]) { $title = $c }
        else { foreach ($b in $c) { if ($b.type -eq 'text' -and $b.text) { $title = $b.text; break } } }
      }
    }
    if ($title) { $title = ($title -replace '\\s+', ' ').Trim() }
    if (-not $title) { $title = 'Session' } elseif ($title.Length -gt 80) { $title = $title.Substring(0, 80) }
    [PSCustomObject]@{ id = $f.BaseName; title = $title; when = $d.when }
  }
  @($results) | ConvertTo-Json -Compress
} '${dir.replace(/['‘’‚‛]/g, "$&$&")}'`;
  const r = await exec("powershell", ["-NoProfile", "-Command", script]);
  if (r.code !== 0) return [];
  const result = JSON.parse(r.stdout || "[]");
  return Array.isArray(result) ? result : [result];
}

async function claudeSessionsPosix(dir) {
  const script = `cd "$1" 2>/dev/null || exit 0
for f in *.jsonl; do
  [ -e "$f" ] || continue
  m=$(stat -c %Y -- "$f" 2>/dev/null || stat -f %m -- "$f" 2>/dev/null)
  printf '%s\\t%s\\n' "$m" "$f"
done | sort -rn | head -n ${SCAN_LIMIT} | while IFS="$(printf '\\t')" read -r m f; do
  when=$(tail -c 4194304 -- "$f" | grep -E '"type":"(user|assistant)"' | grep -v '"isMeta":true' | tail -n 1 | grep -o '"uuid":"[^"]*","timestamp":"[^"]*"' | head -n 1 | sed -e 's/.*"timestamp":"//' -e 's/"$//')
  [ -n "$when" ] || when=$(date -u -d "@$m" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -r "$m" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null)
  printf '%s\\t%s\\n' "$when" "$f"
done | sort -r | head -n ${MAX_PER_PROVIDER} | while IFS="$(printf '\\t')" read -r when f; do
  title=$(head -n 100 -- "$f" | grep -o '"type":"ai-title"[^}]*"aiTitle":"[^"]*"' | tail -n 1 | sed -e 's/.*"aiTitle":"//' -e 's/"$//')
  id=$(basename -- "$f" .jsonl)
  printf '%s\\t%s\\t%s\\n' "$id" "\${title:-Session}" "$when"
done`;
  const r = await exec("sh", ["-c", script, "files", dir]).catch(() => null);
  if (!r || r.code !== 0) return [];
  return r.stdout.split("\n").filter(Boolean).map((line) => {
    const [id, title, when] = line.split("\t");
    return { id, title: title || "Session", when };
  });
}

// One .jsonl per session under a folder named after its cwd (see encodeCwd).
async function claudeSessions(cwd) {
  const dir = `${home().replace(/\\/g, "/")}/.claude/projects/${encodeCwd(cwd)}`;
  const sessions = window()?.platform === "windows" && !settings()?.wsl
    ? await claudeSessionsWindows(dir)
    : await claudeSessionsPosix(dir);
  return sessions.filter((s) => s.when).sort((a, b) => new Date(b.when) - new Date(a.when));
}

// Only Claude Code is wired up: Codex CLI's rollouts are zstd-compressed
// (no decoder exposed to mods yet) and Gemini CLI isn't installed on this
// machine to verify a format against, so neither is guessed at here.
const PROVIDERS = [
  { key: "claude", list: claudeSessions },
];

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// Written by hand: quickjs's toLocaleDateString ignores the options object
// (always MM/DD/YYYY), so it can't give a "Mon D" short date on its own.
function since(iso) {
  const date = new Date(iso);
  const min = Math.round((Date.now() - date.getTime()) / 60000);
  if (min < 1) return "now";
  if (min < 60) return `${min}m`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h`;
  const day = Math.round(hr / 24);
  if (day < 7) return `${day}d`;
  return `${MONTHS[date.getMonth()]} ${date.getDate()}`;
}

export default class Sessions extends View {
  init(_props, cx) {
    this.groups = [];
    this.loading = false;
    this.refresh(cx);
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  refresh(cx) {
    const { cwd, on } = location(), next = key();
    if (next === this.context?.key) return;
    const context = this.context = { key: next, on };
    this.groups = [];
    if (!cwd || on) { this.loading = false; return; }
    // refresh() runs inside render() itself the first time a folder is
    // seen: render() already picks up this.loading on its own, so this must
    // not cx.notify() (disallowed mid-render) - only the spawned task below,
    // finishing later from its own event, may call it.
    this.loading = true;
    cx.spawn(async (cx) => {
      const agents = await knownAgents().catch(() => []);
      const results = await Promise.all(PROVIDERS.map(async (p) => {
        const sessions = await p.list(cwd).catch(() => []);
        return { ...p, sessions, program: agents.find((a) => a.key === p.key) };
      }));
      if (!this.current(context)) return;
      this.groups = results.filter((g) => g.sessions.length);
      this.loading = false;
      cx.notify();
    });
  }

  resume(group, session) {
    const { cwd } = location();
    run("tab.new", { folder: cwd, argv: [...(group.program?.run ?? [group.key]), "--resume", session.id] });
  }

  group(g, t) {
    const program = g.program;
    return v_flex().id(`session-group-${g.key}`).flex_none().gap(2)
      .child(h_flex().h(22).gap(6).items_center().px(2)
        .when(Boolean(program?.icon), (el) => el.child(div().size(13).flex_none()
          .child(program.tint ? svg(program.icon).size(13).text_color(t.muted) : image(program.icon).size(13))))
        .child(div().text_size(11).font_medium().text_color(t.dim).child(program?.name ?? g.key)))
      .children(g.sessions.map((s) => h_flex().id(`session-${s.id}`).h(30).flex_none().px(8).gap(8).items_center().rounded(7).cursor_pointer()
        .hover((e) => e.bg(t.hover)).on_click(() => this.resume(g, s))
        .child(div().flex_1().min_w(0).truncate().tooltip(s.title).child(s.title))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(since(s.when)))));
  }

  render(cx) {
    if (key() !== this.context?.key) this.refresh(cx);
    const t = theme();
    const bare = props()?.bare === true;
    const total = this.groups.reduce((n, g) => n + g.sessions.length, 0);
    const remote = Boolean(this.context?.on);
    return v_flex().id("sessions").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, (el) => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center()
        .when(bare, (el) => el.text_size(12.5))
        .when(!bare, (el) => el.border_b(1).border_color(t.border))
        .child((bare ? div().font_medium() : div().font_semibold()).child("Sessions"))
        .when(total > 0, (el) => el.child(div().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(`${total}`))))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar().mode("hover").p(6).gap(10)
        .when(this.loading, (el) => el.child(div().p(8).text_color(t.dim).child("Loading sessions…")))
        .when(!this.loading && !this.groups.length, (el) => el.child(div().p(8).text_color(t.dim)
          .child(remote ? "Remote folders aren't supported yet" : "No earlier sessions for this folder")))
        .children(this.groups.map((g) => this.group(g, t))));
  }
}
