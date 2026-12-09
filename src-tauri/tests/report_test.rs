use breadcrumbs_lib::{db, opencode, reports};

#[test]
fn daily_report_smoke() {
    let dir = std::env::temp_dir().join("breadcrumbs-test-diary-report");
    let _ = std::fs::remove_dir_all(&dir);
    let conn = db::open_diary(&dir).unwrap();
    let _ = opencode::sync(&conn);

    let now_ms = chrono::Utc::now().timestamp_millis();
    let pid = db::upsert_project(&conn, "C:\\fixture\\breadcrumbs", "breadcrumbs", now_ms).unwrap();
    conn.execute(
        "INSERT OR REPLACE INTO sessions(
            id, project_id, title, agent, model_provider, model_id,
            tokens_input, tokens_output, tokens_reasoning, cost,
            additions, deletions, files_changed, message_count,
            started_at_ms, ended_at_ms, synced_at_ms
        ) VALUES ('ses_smoke_1', ?1, 'Add Windows support', 'opencode', 'opencode-go', 'glm-5.4', 1200, 400, 0, 0.0, 42, 7, 3, 6, ?2, ?3, ?3)",
        rusqlite::params![pid, now_ms - 600_000, now_ms],
    )
    .unwrap();

    let (title, from, to) = {
        let now = chrono::Local::now();
        let start = now
            .date_naive()
            .and_hms_opt(0, 0, 0)
            .unwrap()
            .and_local_timezone(now.timezone())
            .single()
            .unwrap();
        (
            format!("Daily Report — {}", now.format("%A, %b %d %Y")),
            start.timestamp_millis(),
            chrono::Utc::now().timestamp_millis(),
        )
    };

    let md = reports::build(&conn, from, to, &title).unwrap();
    println!("---REPORT---\n{md}---END---");
    assert!(md.contains("Daily Report"));
    assert!(md.contains("breadcrumbs"));
}

#[test]
fn ai_evidence_contains_structured_facts() {
    let dir = std::env::temp_dir().join("breadcrumbs-test-diary-evidence");
    let _ = std::fs::remove_dir_all(&dir);
    let conn = db::open_diary(&dir).unwrap();

    let now = chrono::Utc::now().timestamp_millis();
    let today = chrono::Local::now().format("%Y-%m-%d").to_string();
    let pid = db::upsert_project(&conn, "C:\\fixture\\evidence", "evidence-project", now).unwrap();

    conn.execute(
        "INSERT INTO sessions(
            id, project_id, title, agent, model_provider, model_id,
            tokens_input, tokens_output, tokens_reasoning, cost,
            additions, deletions, files_changed, message_count,
            started_at_ms, ended_at_ms, synced_at_ms
        ) VALUES ('ses_evidence_1', ?1, 'Ship evidence context', 'claude-code',
                  'anthropic', 'claude-sonnet', 1200, 400, 50, 0.12,
                  42, 7, 3, 6, ?2, ?3, ?3)",
        rusqlite::params![pid, now - 600_000, now],
    )
    .unwrap();

    conn.execute(
        "INSERT INTO commits(hash, project_id, message, author, committed_at_ms)
         VALUES ('abc123456789', ?1, 'Ship evidence context', 'Fixture', ?2)",
        rusqlite::params![pid, now],
    )
    .unwrap();

    conn.execute(
        "INSERT INTO todos(id, day, project_name, title, status, priority, created_at_ms)
         VALUES ('todo_evidence_1', ?1, 'evidence-project', 'Publish the release', 'pending', 'high', ?2)",
        rusqlite::params![today, now],
    )
    .unwrap();

    let evidence = reports::build_ai_evidence(&conn, now - 3_600_000, now + 1_000).unwrap();
    println!("---EVIDENCE---\n{evidence}---END---");

    assert!(evidence.contains("# Structured Evidence"));
    assert!(evidence.contains("Ship evidence context"));
    assert!(evidence.contains("abc1234"));
    assert!(evidence.contains("Publish the release"));
    assert!(evidence.contains("1.2k input / 400 output / 50 cache"));
    assert!(evidence.contains("+42 / -7 lines across 3 files"));

    let _ = std::fs::remove_dir_all(&dir);
}
