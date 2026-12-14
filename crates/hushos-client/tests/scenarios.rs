//! The shared scenarios (`fixtures/feed-scenarios.json`), which the web client
//! runs too. What they mean is written at the top of the file.

mod common;

use std::collections::{BTreeMap, BTreeSet};

use common::{read_first, App, Disk, Server};
use hushos_client::{Failure, FeedStep};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct File {
    #[serde(rename = "about")]
    _about: String,
    scenarios: Vec<Scenario>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Scenario {
    name: String,
    #[serde(rename = "why")]
    _why: String,
    page: usize,
    steps: Vec<Step>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Step {
    server: Option<Vec<String>>,
    restart: Option<String>,
    sync: Option<String>,
    fail_after: Option<usize>,
    during: Option<During>,
    live: Option<BTreeSet<String>>,
    starts_over: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct During {
    after: usize,
    #[serde(default)]
    server: Vec<String>,
    sync: Option<String>,
    #[serde(default)]
    clear: bool,
}

fn happen(server: &mut Server, line: &str) {
    let words: Vec<&str> = line.split(' ').collect();
    match words[..] {
        ["folder", id, parent] => server.add(id, Some(parent), true),
        ["file", id, parent] => server.add(id, Some(parent), false),
        ["trash", id] => server.trash(id),
        ["restore", id] => server.restore(id),
        ["rename", id] => server.rename(id, "renamed"),
        ["move", id, to] => server.relocate(id, to),
        ["purge", id] => server.purge(id),
        ["sweep"] => server.sweep(),
        ["expire"] => server.expire(),
        _ => panic!("nothing on the server does this: {line}"),
    }
}

fn run(scenario: Scenario) {
    let name = &scenario.name;
    let mut server = Server::new(scenario.page);
    server.add("root", None, true);
    let mut disk = Disk::default();
    let mut apps: BTreeMap<String, App> = BTreeMap::new();
    for (number, step) in scenario.steps.into_iter().enumerate() {
        let at = format!("{name}, step {}", number + 1);
        for line in step.server.iter().flatten() {
            happen(&mut server, line);
        }
        if let Some(device) = step.restart {
            apps.remove(&device);
        }
        let Some(device) = step.sync else {
            continue;
        };
        let mut app = apps.remove(&device).unwrap_or_else(App::new);
        let asked = server.asked.len();
        let mut theirs = 0;
        let mut pages = 0;
        let mut during = step.during;
        app.begin();
        loop {
            let asking = matches!(app.step, Some(FeedStep::Ask { .. }));
            if asking && during.as_ref().is_some_and(|during| during.after == pages) {
                let during = during.take().unwrap();
                for line in &during.server {
                    happen(&mut server, line);
                }
                if during.clear {
                    disk.clear();
                }
                if let Some(other) = during.sync {
                    let before = server.asked.len();
                    let other = apps.entry(other).or_insert_with(App::new);
                    assert!(other.sync(&mut server, &mut disk).reached_head, "{at}");
                    theirs = server.asked.len() - before;
                }
            }
            let fail = asking && step.fail_after == Some(pages);
            pages += usize::from(asking);
            if app.act(&mut server, &mut disk, fail.then_some(Failure::Unreachable)) {
                // The device's own rows first, and the server in the session after, as the app does.
                if !read_first(app.reports.last().unwrap()) {
                    break;
                }
                app.begin();
            }
        }
        assert!(during.is_none(), "{at}: the sync was over before that could happen");
        let report = app.reports.last().unwrap();
        assert_eq!(report.reached_head, step.fail_after.is_none(), "{at}");
        assert_eq!(app.heard, app.places(), "{at}: told something else than it holds");
        if let Some(live) = step.live {
            assert_eq!(app.live(), live, "{at}");
        }
        if let Some(starts_over) = step.starts_over {
            assert_eq!(theirs, 0, "{at}: can't tell whose requests these were");
            assert_eq!(server.asked[asked..].contains(&0), starts_over, "{at}");
        }
        apps.insert(device, app);
    }
}

#[test]
fn every_scenario_comes_out_as_stated() {
    let file: File = serde_json::from_str(include_str!("../fixtures/feed-scenarios.json")).unwrap();
    assert!(!file.scenarios.is_empty());
    for scenario in file.scenarios {
        run(scenario);
    }
}
