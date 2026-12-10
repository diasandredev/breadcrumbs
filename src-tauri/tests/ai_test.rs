use breadcrumbs_lib::ai::{self, AiSettings};

#[test]
fn opencode_root_normalization() {
    assert_eq!(
        ai::normalize_opencode_root(
            "opencode_go",
            "https://opencode.ai/inference/go/openai/v1/chat/completions"
        ),
        "https://opencode.ai/inference/go"
    );
    assert_eq!(
        ai::normalize_opencode_root("opencode_go", "https://opencode.ai/inference/go/v1/models"),
        "https://opencode.ai/inference/go"
    );
    assert_eq!(
        ai::normalize_opencode_root("opencode_console", ""),
        "https://opencode.ai/inference"
    );
}

#[test]
fn ollama_list_and_enhance() {
    let mut cfg = AiSettings {
        enabled: true,
        provider: "ollama".into(),
        url: "http://localhost:11434".into(),
        ..AiSettings::default()
    };

    let Ok(models) = ai::list_models(&cfg) else {
        eprintln!("Ollama not running locally; skipping integration smoke test");
        return;
    };
    println!("models: {models:?}");

    let model = "llama3.2:latest";
    if !models.iter().any(|m| m.starts_with("llama3.2")) {
        eprintln!("llama3.2 not installed; skipping enhance call");
        return;
    }
    cfg.model = model.into();

    let out = ai::enhance_report(
        &cfg,
        "# Daily Report — Test\n\n## breadcrumbs\n_1 session, 0 commits, 5 tokens_\n\n- Fixed login bug (12m)\n",
        "# Structured Evidence\n\n## Sessions (1)\n### 1. breadcrumbs — Fixed login bug\n- Agent: OpenCode\n- Status: shipped\n",
        "standup",
        "Keep it under 80 words and mention the login fix.",
    )
    .expect("enhance");
    println!("---ENHANCED---\n{out}\n---");
    assert!(!out.is_empty());
}
