use breadcrumbs_lib::{db, git};

#[test]
fn discovers_repos_and_syncs_commits_from_configured_root() {
    let base =
        std::env::temp_dir().join(format!("breadcrumbs-test-discovery-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&base).unwrap();

    let repo = base.join("sample-repo");
    std::fs::create_dir_all(&repo).unwrap();
    run(&repo, &["init", "-q"]);
    std::fs::write(repo.join("README.md"), "fixture").unwrap();
    run(&repo, &["add", "."]);
    run(
        &repo,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@test",
            "commit",
            "-q",
            "-m",
            "initial fixture commit",
        ],
    );

    let conn = db::open_diary(&base.join("diary")).unwrap();
    let roots = git::save_workspace_roots(&conn, vec![base.to_string_lossy().to_string()]);
    assert_eq!(roots.len(), 1);

    let discovered = git::discover_repos(&conn).unwrap();
    assert_eq!(discovered, 1, "must register the fixture repository");

    let names: Vec<String> = {
        let mut stmt = conn
            .prepare("SELECT name FROM projects ORDER BY name")
            .unwrap();
        stmt.query_map([], |r| r.get(0))
            .unwrap()
            .filter_map(|r| r.ok())
            .collect()
    };
    assert_eq!(names, vec!["sample-repo"]);

    let discovered_again = git::discover_repos(&conn).unwrap();
    assert_eq!(discovered_again, 0, "discovery must be idempotent");

    let synced = git::sync_projects(&conn).unwrap();
    assert_eq!(synced, 1, "must import the fixture commit");

    let messages: Vec<String> = {
        let mut stmt = conn
            .prepare("SELECT message FROM commits ORDER BY committed_at_ms")
            .unwrap();
        stmt.query_map([], |r| r.get(0))
            .unwrap()
            .filter_map(|r| r.ok())
            .collect()
    };
    assert_eq!(messages, vec!["initial fixture commit"]);

    let _ = std::fs::remove_dir_all(&base);
}

fn run(repo: &std::path::Path, args: &[&str]) {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
}
