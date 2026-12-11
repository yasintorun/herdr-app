//! Which Claude account a new terminal runs under.
//!
//! The sidebar keeps the choice in shared state, as plain data: `account.global`
//! names the account every terminal uses, and `account.groups` gives a project
//! group its own, which wins for the projects in that group and in the groups
//! below it. This module turns the choice into the environment of a terminal
//! that is about to start. A terminal keeps the account it started with; its
//! `herdr.account` label says which. Only terminals the app starts get one: a
//! terminal a program starts through `hc run` gets the core's own environment.
//!
//! An account is one of two things. A login: the claude CLI signed in inside
//! the account's own folder (`<app home>/claude-accounts/<id>`), and a
//! terminal is pointed at that folder for its login only, so settings,
//! history and everything else stay the user's own. Or a long-lived token
//! (`claude setup-token`) in the OS keychain, handed over in the terminal's
//! environment: the core then remembers it with the terminal's other
//! environment overrides, to be able to restart the terminal. `SYSTEM` is
//! neither: this computer's own Claude login, which needs nothing set.

use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// The account id that means this computer's own Claude login.
pub const SYSTEM: &str = "system";
/// The terminal label naming the account it was started with.
pub const LABEL: &str = "herdr.account";
/// Claude Code reads and refreshes its login in this folder instead of its
/// config folder, and keeps everything else where it was. Not in its
/// documentation: the sidebar checks that the installed version honours it.
pub const LOGIN_FOLDER_VAR: &str = "CLAUDE_SECURESTORAGE_CONFIG_DIR";
/// Claude Code's documented variable for a `claude setup-token` token.
pub const TOKEN_VAR: &str = "CLAUDE_CODE_OAUTH_TOKEN";

/// The account choice as the sidebar stored it.
#[derive(Default, Clone, Debug)]
pub struct Choice {
    global: Option<String>,
    of_group: BTreeMap<String, String>,
    group_of_space: BTreeMap<String, String>,
    parent_of_group: BTreeMap<String, Option<String>>,
}

impl Choice {
    /// Reads the four shared values the choice is made of. Anything of an
    /// unexpected shape counts as not set.
    pub fn read(shared: impl Fn(&str) -> Option<Value>) -> Self {
        let strings = |key: &str| -> BTreeMap<String, String> {
            shared(key)
                .and_then(|v| v.as_object().cloned())
                .map(|o| o.into_iter().filter_map(|(k, v)| Some((k, v.as_str()?.to_owned()))).collect())
                .unwrap_or_default()
        };
        let parent_of_group = shared("project.group_tree")
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default()
            .iter()
            .filter_map(|g| Some((g.get("id")?.as_str()?.to_owned(), g.get("parent").and_then(Value::as_str).map(str::to_owned))))
            .collect();
        Self {
            global: shared("account.global").and_then(|v| v.as_str().map(str::to_owned)),
            of_group: strings("account.groups"),
            group_of_space: strings("project.groups"),
            parent_of_group,
        }
    }

    /// The account a terminal started in `space` runs under: its group's, else
    /// the nearest group above that has one, else the global one. `None`:
    /// this computer's own login.
    pub fn account_for(&self, space: &str) -> Option<&str> {
        fn own(account: &String) -> Option<&str> {
            (account != SYSTEM).then_some(account.as_str())
        }
        let mut group = self.group_of_space.get(space);
        // A tree edited by hand may loop: no walk is longer than the tree.
        for _ in 0..=self.parent_of_group.len() {
            let Some(id) = group else { break };
            // A project left pointing at a deleted group is in no group, as the sidebar shows it.
            let Some(parent) = self.parent_of_group.get(id) else { break };
            if let Some(account) = self.of_group.get(id) {
                return own(account);
            }
            group = parent.as_ref();
        }
        self.global.as_ref().and_then(own)
    }

    /// The account one launch asked for (`account` on pane.split or tab.new: an id, or
    /// "system" for this computer's login), else the project's as [`Choice::account_for`] has it.
    pub fn account_with(&self, asked: Option<&str>, space: &str) -> Option<String> {
        match asked {
            Some(SYSTEM) => None,
            Some(id) => Some(id.to_owned()),
            None => self.account_for(space).map(str::to_owned),
        }
    }
}

/// What an account adds to a terminal that starts under it.
#[derive(Default, Debug, PartialEq, Eq)]
pub struct Launch {
    pub env: BTreeMap<String, String>,
    /// The account's id, when it was applied.
    pub account: Option<String>,
    /// Why the chosen account could not be applied. The terminal still
    /// starts, under this computer's own login.
    pub problem: Option<String>,
}

/// Where an account's own login lives.
pub fn folder(app_home: &Path, account: &str) -> PathBuf {
    app_home.join("claude-accounts").join(account)
}

/// An id is a folder name and a keychain key, and comes from a file any mod
/// can write: letters, digits, `-` and `_` only.
fn valid(account: &str) -> bool {
    !account.is_empty() && account.len() <= 64 && account.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// The environment for a terminal started under `account` (`None`: nothing).
/// `here`: the terminal runs on this computer, outside WSL. An account's
/// folder and keychain entry exist nowhere else, so a terminal anywhere else
/// gets nothing and runs under whatever login that machine has.
/// `secret` reads the keychain.
pub fn launch(app_home: &Path, account: Option<&str>, here: bool, secret: impl Fn(&str) -> Result<Option<String>, String>) -> Launch {
    let Some(account) = account.filter(|_| here) else { return Launch::default() };
    let failed = |problem: String| Launch { problem: Some(problem), ..Launch::default() };
    if !valid(account) {
        return failed(format!("`{account}` is not an account id"));
    }
    let applied = |var: &str, value: String| Launch { env: BTreeMap::from([(var.to_owned(), value)]), account: Some(account.to_owned()), problem: None };
    let folder = folder(app_home, account);
    // Where the claude CLI keeps a login in files. On macOS it is in the
    // Keychain, under a name made from the folder, and the folder holds only
    // the account's `.claude.json`.
    if folder.join(".credentials.json").is_file() || (cfg!(target_os = "macos") && folder.join(".claude.json").is_file()) {
        return applied(LOGIN_FOLDER_VAR, folder.to_string_lossy().into_owned());
    }
    match secret(&format!("claude:{account}")) {
        Ok(Some(token)) if !token.trim().is_empty() => applied(TOKEN_VAR, token.trim().to_owned()),
        Ok(_) => failed(format!("account {account} has no stored login or token")),
        Err(error) => failed(format!("cannot read account {account}'s token: {error}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn choice(values: Value) -> Choice {
        Choice::read(|key| values.get(key).cloned())
    }

    #[test]
    fn an_account_asked_for_one_launch_wins_over_the_projects() {
        let c = choice(json!({"account.global": "accwork"}));
        assert_eq!(c.account_with(None, "sp1").as_deref(), Some("accwork"));
        assert_eq!(c.account_with(Some("accother"), "sp1").as_deref(), Some("accother"));
        // This computer's own login, even though the project has another.
        assert_eq!(c.account_with(Some("system"), "sp1"), None);
    }

    #[test]
    fn nothing_set_means_this_computers_login() {
        assert_eq!(choice(json!({})).account_for("sp1"), None);
        assert_eq!(choice(json!({"account.global": "system"})).account_for("sp1"), None);
        assert_eq!(choice(json!({"account.global": null})).account_for("sp1"), None);
    }

    #[test]
    fn the_global_account_applies_to_every_project_without_a_group_account() {
        let c = choice(json!({
            "account.global": "accwork",
            "project.group_tree": [{"id": "g1", "name": "Me", "parent": null}],
            "project.groups": {"sp1": "g1"},
        }));
        assert_eq!(c.account_for("sp1"), Some("accwork"));
        assert_eq!(c.account_for("sp-ungrouped"), Some("accwork"));
    }

    #[test]
    fn a_groups_account_wins_and_reaches_the_groups_below_it() {
        let c = choice(json!({
            "account.global": "accwork",
            "account.groups": {"g1": "accme", "g3": "system"},
            "project.group_tree": [
                {"id": "g1", "name": "Me", "parent": null},
                {"id": "g2", "name": "Apps", "parent": "g1"},
                {"id": "g3", "name": "Open source", "parent": "g2"},
                {"id": "g4", "name": "Impark", "parent": null},
            ],
            "project.groups": {"sp1": "g1", "sp2": "g2", "sp3": "g3", "sp4": "g4"},
        }));
        assert_eq!(c.account_for("sp1"), Some("accme"));
        assert_eq!(c.account_for("sp2"), Some("accme"), "inherited from the group above");
        assert_eq!(c.account_for("sp3"), None, "a group set to this computer's login stops there, even under another account");
        assert_eq!(c.account_for("sp4"), Some("accwork"), "no group account: the global one");
    }

    #[test]
    fn a_deleted_group_and_a_looping_tree_fall_back_to_the_global_account() {
        let c = choice(json!({
            "account.global": "accwork",
            "account.groups": {"gone": "accme"},
            "project.group_tree": [{"id": "a", "name": "A", "parent": "b"}, {"id": "b", "name": "B", "parent": "a"}],
            "project.groups": {"sp1": "gone", "sp2": "a"},
        }));
        assert_eq!(c.account_for("sp1"), Some("accwork"));
        assert_eq!(c.account_for("sp2"), Some("accwork"));
    }

    #[test]
    fn values_of_the_wrong_shape_count_as_not_set() {
        let c = choice(json!({
            "account.global": 7,
            "account.groups": ["g1"],
            "project.group_tree": {"id": "g1"},
            "project.groups": {"sp1": 3},
        }));
        assert_eq!(c.account_for("sp1"), None);
    }

    fn home(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("herdr-accounts-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn no_account_adds_nothing() {
        let home = home("none");
        assert_eq!(launch(&home, None, true, |_| panic!("the keychain is not read")), Launch::default());
    }

    #[test]
    fn an_account_with_its_own_login_points_the_terminal_at_its_folder() {
        let home = home("login");
        let dir = folder(&home, "acc1");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(".credentials.json"), "{}").unwrap();
        let started = launch(&home, Some("acc1"), true, |_| panic!("a login needs no keychain"));
        assert_eq!(started.account.as_deref(), Some("acc1"));
        assert_eq!(started.problem, None);
        assert_eq!(started.env, BTreeMap::from([(LOGIN_FOLDER_VAR.to_owned(), dir.to_string_lossy().into_owned())]));
    }

    #[test]
    fn a_token_account_hands_its_token_over() {
        let home = home("token");
        let started = launch(&home, Some("acc2"), true, |key| {
            assert_eq!(key, "claude:acc2");
            Ok(Some("  sk-ant-oat01-test\n".into()))
        });
        assert_eq!(started.account.as_deref(), Some("acc2"));
        assert_eq!(started.env, BTreeMap::from([(TOKEN_VAR.to_owned(), "sk-ant-oat01-test".to_owned())]));
    }

    #[test]
    fn an_account_that_cannot_be_applied_says_why_and_adds_nothing() {
        let home = home("problems");
        let missing = launch(&home, Some("acc3"), true, |_| Ok(None));
        assert_eq!((missing.env.len(), missing.account.as_deref()), (0, None));
        assert!(missing.problem.as_deref().unwrap().contains("no stored login"), "{missing:?}");

        let locked = launch(&home, Some("acc3"), true, |_| Err("the keychain is locked".into()));
        assert!(locked.problem.as_deref().unwrap().contains("the keychain is locked"), "{locked:?}");
        assert!(locked.env.is_empty());
    }

    #[test]
    fn a_terminal_on_another_machine_gets_nothing() {
        let home = home("elsewhere");
        let dir = folder(&home, "acc1");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(".credentials.json"), "{}").unwrap();
        assert_eq!(launch(&home, Some("acc1"), false, |_| panic!("nothing is read for another machine")), Launch::default());
    }

    #[test]
    fn an_id_that_is_not_a_plain_name_never_becomes_a_path() {
        let home = home("ids");
        for id in ["../other", "a/b", "a\\b", "", "acc 1", "acc.1"] {
            let started = launch(&home, Some(id), true, |_| panic!("nothing is read for a bad id"));
            assert!(started.env.is_empty() && started.account.is_none(), "{id:?}");
            assert!(started.problem.is_some(), "{id:?}");
        }
    }
}
