use breadcrumbs_lib::{agy, claude, db, opencode, pi, reports};

#[test]
fn sync_all_four_harnesses_and_idempotency() {
    let dir = std::env::temp_dir().join("breadcrumbs-test-four-harnesses");
    let _ = std::fs::remove_dir_all(&dir);
    let conn = db::open_diary(&dir).expect("open diary");

    if let Ok(oc) = opencode::sync(&conn) {
        println!("OpenCode sync: {oc:?}");
    }
    let cl = claude::sync(&conn).expect("claude sync");
    println!("Claude Code sync: {cl:?}");

    let p = pi::sync(&conn).expect("pi sync");
    println!("Pi Harness sync: {p:?}");

    let a = agy::sync(&conn).expect("agy sync");
    println!("AGY sync: {a:?}");

    // Ensure zero phantom 0-message / 0-token sessions exist
    let empty_noise: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sessions WHERE message_count = 0 AND tokens_input = 0 AND tokens_output = 0",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        empty_noise, 0,
        "must never import 0-byte or 0-message phantom sessions"
    );

    let mut stmt = conn
        .prepare("SELECT COALESCE(agent, 'opencode'), COUNT(*) FROM sessions GROUP BY agent ORDER BY 2 DESC")
        .unwrap();
    let breakdown: Vec<(String, i64)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .filter_map(|r| r.ok())
        .collect();
    println!("Sessions by harness: {breakdown:?}");

    // Second run must be idempotent (0 new sessions)
    let _ = opencode::sync(&conn);
    assert_eq!(claude::sync(&conn).unwrap().new_sessions, 0);
    assert_eq!(pi::sync(&conn).unwrap().new_sessions, 0);
    assert_eq!(agy::sync(&conn).unwrap().new_sessions, 0);

    // Standup report with Done & Pending todos
    conn.execute(
        "INSERT INTO todos(id, day, project_name, title, status, priority, created_at_ms)
         VALUES ('t1', '2026-12-08', 'breadcrumbs', 'Integrate Pi and AGY harnesses', 'done', 'high', 1000),
                ('t2', '2026-12-08', 'breadcrumbs', 'Publish Windows installer', 'pending', 'high', 2000)",
        [],
    )
    .unwrap();

    let standup = reports::build_with_format(
        &conn,
        0,
        chrono::Utc::now().timestamp_millis() + 86_400_000,
        "Standup Smoke",
        "standup",
    )
    .unwrap();
    assert!(standup.contains("Integrate Pi and AGY harnesses"));
    assert!(standup.contains("Publish Windows installer"));
}
