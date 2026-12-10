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
- **Claude accounts, global and per group**, in
  `defaults/mods/sheet-side/accounts.js` and `src/accounts.rs`. The
  sidebar's foot shows the account new terminals start under and its fullest
  limit. Its list switches the global account, adds one by signing in
  (`claude auth login` into the account's own folder,
  `<appHome>/claude-accounts/<id>`) or from a `claude setup-token` token (kept
  in the OS keychain), and shows each signed-in account's email, plan and
  5-hour/weekly limits as Anthropic reports them. A project group can have
  its own account (the group's menu; shown as a chip on its row), which wins
  over the global one for its projects and the groups below it. The app, not
  a mod, applies the choice when it starts a terminal (`start_launch`): the
  terminal gets `CLAUDE_SECURESTORAGE_CONFIG_DIR` (a signed-in account) or
  `CLAUDE_CODE_OAUTH_TOKEN` (a token) and a `herdr.account` label, so
  `herdr-core` is unchanged and no mod API grew an `env` argument. Known
  limits: a setup-token can't read its own email or usage (Anthropic answers
  403), terminals a program starts itself through `hc run` (sub-agents) use
  this computer's login, and a running terminal keeps the account it started
  with.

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

### 2. Accounts: what's left

Global and per-group Claude accounts are done (see above). Still open:

- **Per-project (session-level) override**: a project's own account, ahead
  of its group's. Same shape as `account.groups`, keyed by project.
- **Other agents' accounts** (Gemini, Codex): `src/accounts.rs` only knows
  how Claude Code is pointed at a login.
- **Sub-agents**: a terminal a program starts through `hc run` gets the
  core's environment, not its parent's account. Needs `herdr-core` to pass
  the parent's account on (or the app to start such terminals).

### Out of scope for now

- Remote-machine groups/accounts (works today to the extent `machines()`
  groups already appear in the sidebar; per-machine account defaults are
  not planned yet).
- Any change to `herdr-core`'s on-disk config format beyond the new
  optional `env` RPC arg.
