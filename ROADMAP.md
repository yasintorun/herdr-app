# herdim-app roadmap (personal fork of herdr-app)

This fork pairs with [github.com/yasintorun/herdr-core](https://github.com/yasintorun/herdr-core)
(the terminal runtime) and the older [github.com/yasintorun/herdr](https://github.com/yasintorun/herdr)
TUI fork ("herdim"), which has its own, now-superseded roadmap for the same
idea (nested groups + account switching) written before this app/core
architecture was discovered. That TUI-side plan is not reused here: this is
the real daily-driver app, and the work below starts fresh against it.

## Why

Managing many projects/sessions at once, wanting a project-style sidebar
instead of a flat list, and wanting different Claude/Gemini/Codex accounts
per group of projects (Impark work vs personal apps vs socials vs external
test repos) without manual per-project setup.

## Done

- **"Spaces" -> "Projects"**: every user-facing label across the sidebar
  (`defaults/mods/spaces/main.js`, `mod.json`), the sheet layout's copy
  (`defaults/mods/sheet-side/{main,spaces}.js`), the command palette group
  and command titles (`defaults/frame/palette/main.js`), the go-to picker
  (`defaults/mods/picker/main.js`), the worktree dialog
  (`defaults/mods/worktree/main.js`), the right-click/new menus
  (`defaults/mods/menu/main.js`, `defaults/mods/new-menu/main.js`), and the
  Herdr 98 layout (`defaults/mods/win98/*.js`). Internal protocol/command
  names (`space.new`, `SpaceInfo`, `space.colors`, etc.) are left alone on
  purpose, same reasoning as the herdim TUI rename: user-facing copy only,
  never the wire vocabulary.
- Forked + built `herdr-app` and `herdr-core` from source on Windows
  (needed Zig 0.16.0, LLVM/libclang for `ghostty-sys`'s bindgen build step).
  Verified the forked app runs as a real desktop window, isolated from the
  machine's installed herdr-app/herdr-core via `HC_SESSION=herdim` (core)
  and `HERDR_APP_HOME=~/.config/herdim-app` (app), touching neither the
  installed app's `~/.config/herdr-app` nor its default core session.
- **Nested project groups** (shared-state tree + a header fold/create/move/
  delete UI), ported into **`defaults/mods/sheet-side/{spaces,main,menus}.js`**
  — the mod the default `main` layout's sidebar actually renders (confirmed
  via `defaults/layouts/main.json`'s `"mod": "sheet-side"`). The sidebar's
  code exists in two parallel implementations: `defaults/mods/spaces/main.js`
  (a separate, mostly-unused `View`, only reachable through some legacy
  Rust-side default layouts in `src/layout.rs`/`src/layout_sync.rs`) and
  `defaults/mods/sheet-side/spaces.js`'s `SpaceList` (a plain class driven by
  `sheet-side/main.js`, used by the actual `main.json` layout). The groups
  feature was first built and verified only in `spaces/main.js` and never
  showed up on screen — several rebuilds were wrongly blamed on a stale
  build/embed cache before this was found. Ported the same logic (shared
  `project.groups`/`project.group_tree` keys, `withGroups()`, inline
  `InputState` naming row, fold state) into `sheet-side/spaces.js`, added the
  header button in `sheet-side/main.js`, and added matching "Move to
  group"/"Remove from group"/"Delete group" entries to `sheet-side/menus.js`'s
  `SidebarMenu` (its own menu system, separate from the generic `menu` mod
  used by `spaces/main.js`'s right-click). Kept both implementations in sync
  so the groups feature also works if a layout ever switches back to
  `spaces/main.js`.

## Planned

### 1. Nested project groups (mod-layer only, no Rust changes needed)

The sidebar (`defaults/mods/spaces/main.js`) already groups rows by
*machine* with per-machine fold/unfold state kept in `localStorage`
(`machines.folded`) and renders a header row per group (see `grouped()`).
Arbitrary user-named nested groups (`Impark`, `Me > Apps`, `Me > Socials`,
`External`) can reuse the same pattern instead of requiring any core/app
protocol change:

- Store a `projectId -> groupPath` map via `shared("project.groups")` (the
  same `shared()`/`setShared()` mechanism `space.colors` already uses — it
  syncs across windows on one core, which is what we want for one person's
  several terminals on one machine).
- Store the group tree itself (names, nesting, order) similarly, e.g.
  `shared("project.group_tree")`.
- Extend `grouped()` to build a tree of headers from `group_tree` instead
  of (or nested inside) the existing machine grouping, folding/unfolding
  the same way `machines.folded` does today.
- Add "Move to group…" / "New group…" to the right-click menu
  (`defaults/mods/menu/main.js`, the `"space"` case) and to
  `defaults/mods/picker/main.js` for quick assignment.
- An unassigned project defaults to no group (flat, top-level), so this is
  fully backward compatible and zero-setup for a single-group user.

### 2. Per-group default account + session-level override

Unlike grouping, this **does** need a small native change: the mod API
(`herdr.d.ts` / `run()`) has no way today to set environment variables for
a new terminal — `space.new`, `tab.new` and `terminal.open` only take
`argv`/`folder`/`machine`/etc. (checked `defaults/herdr.d.ts`). The spawn
path already threads an env map per terminal
(`herdr-core/crates/herdr-core/src/holder_proto.rs: HolderSpec.env`,
built in `exec.rs` and used by `holder.rs: spawn_pty`), it's just not
exposed to callers beyond the core's own `program_env()`/labels.

Planned change (in `herdr-core`, surfaced through `herdr-shell`'s bridge
into this app's mod API):

1. Add an optional `env: BTreeMap<String, String>` to the RPC args for
   `space.new` / `tab.new` / `terminal.open` (wherever a new terminal is
   actually spawned), merged on top of `program_env()` before `spawn_pty`.
2. Expose it in `herdr.d.ts`'s `run()` docs and accept it from mod JS.
3. In the `spaces` mod, store **global** (`shared("account.global")`),
   **per-group** (`shared("account.groups")`, keyed by group path, falling
   back to global when unset) and **per-session** (kept in that project's
   own local state, falling back to its group, then global) account
   profiles — each profile is just a small env override map (e.g.
   `CLAUDE_CONFIG_DIR`, `ANTHROPIC_API_KEY`, or whatever a given CLI agent
   reads for account selection).
4. Resolve the effective env at the moment a new terminal is created in a
   project (session > group > global, first one set wins) and pass it via
   the new `env` arg.
5. Zero-setup stays intact: nothing is set anywhere -> no env override is
   added -> today's single-account behavior, unchanged.

This phase touches `herdr-core` (schema + spawn path) and `herdr-app`
(mod UI: where to edit a group's/session's account, a settings panel or a
menu entry) together, so it's scoped as its own step after nested groups
land and are confirmed working.

### Out of scope for now

- Remote-machine groups/accounts (works today to the extent `machines()`
  groups already appear in the sidebar; per-machine account defaults are
  not planned yet).
- Any change to `herdr-core`'s on-disk config format beyond the new
  optional `env` RPC arg.
