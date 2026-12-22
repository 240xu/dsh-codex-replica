#!/usr/bin/env python3
"""Extract pinned GPT-6 model profile and prompt assets from an upstream Codex
checkout (rust-v0.179.0), and write assets/gpt-6/provenance.json plus
assets/synthetic/provenance.json.

This complements scripts/sync-codex-assets.py (which pins the gpt-5.5 profile)
by recording every model profile field and per-model prompt/tool template the
Responses Lite branch relies on. Pass --source to point at another checkout;
the default is /home/dsh/codex/codex-rs/models-manager/models.json.
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
UPSTREAM_TAG = "rust-v0.179.0"
UPSTREAM_COMMIT = "def35dcf1e9d26e96d542cbe87d9db15d088cb6b"
DEFAULT_SOURCE = pathlib.Path("/home/dsh/codex/codex-rs/models-manager/models.json")
GOLDEN = ROOT / "docs/evidence/codex-golden-gpt63-astra-requests.jsonl"
MODEL_FIELDS = [
    "useResponsesLite",
    "supportsImageDetailOriginal",
    "inputModalities",
    "toolMode",
    "multiAgentVersion",
    "multiAgentReasoningEffort",
    "multiAgentToolsInCodeMode",
    "experimentalSupportedTools",
    "includeSkillsUsageInstructions",
    "includePluginUsageInstructions",
    "includeAppsUsageInstructions",
    "supportsReasoningSummaryParameter",
    "defaultReasoningLevel",
    "defaultReasoningSummary",
    "defaultVerbosity",
    "applyPatchToolType",
    "webSearchToolType",
    "truncationPolicy",
    "contextWindow",
    "maxContextWindow",
    "autoCompactTokenLimit",
    "effectiveContextWindowPercent",
    "compHash",
    "visibility",
    "supportsSearchTool",
    "deferredMessageUserTools",
    "deferEnvironmentContext",
    "supportsExperimentalContext",
    "nodeReplAutoReviewRequired",
    "nodeReplDisabled",
    "supportsReasoningEffortUpdates",
    "supportedReasoningLevels",
    "supportedReasoningEfforts",
    "displayName",
    "description",
    "priority",
    "showInPicker",
    "defaultServiceTier",
    "serviceTiers",
    "modelSpecialty",
    "codeModeAllToolsSchema",
    "compressSkillPaths",
    "pathlessHostSkills",
    "persistentInstructions",
    "persistentTurnBudget",
    "multiAgentRole",
    "multiAgentMode",
]

DEFAULT_TEXT_CONSTANTS = {
    "role_root": "DEFAULT_MULTI_AGENT_V2_ROOT_AGENT_USAGE_HINT_TEXT",
    "role_subagent": "DEFAULT_MULTI_AGENT_V2_SUBAGENT_USAGE_HINT_TEXT",
    "mode_explicit": "EXPLICIT_REQUEST_ONLY_MULTI_AGENT_MODE_TEXT",
    "mode_proactive": "PROACTIVE_MULTI_AGENT_MODE_TEXT",
}


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: pathlib.Path) -> str:
    return sha256_bytes(path.read_bytes())


def parse_rust_string(text: str, const_name: str) -> str | None:
    raw_match = re.search(
        r"const " + re.escape(const_name) + r': &str = r#"(.*?)"#;',
        text,
        re.S,
    )
    if raw_match is not None:
        return raw_match.group(1)
    plain_match = re.search(
        r"const " + re.escape(const_name) + r': &str = "((?:[^"\\]|\\.)*)";',
        text,
        re.S,
    )
    if plain_match is not None:
        return json.loads('"' + plain_match.group(1) + '"')
    return None


def load_default_texts(source_path: pathlib.Path) -> tuple[dict[str, str], str]:
    """Load official default V2 role bases and mode texts from the pinned checkout."""
    candidate = source_path.parent.parent / "prompts" / "src" / "model_messages" / "multi_agent.rs"
    if candidate.is_file():
        source = candidate.read_text(encoding="utf-8")
        parsed = {
            key: parse_rust_string(source, const_name)
            for key, const_name in DEFAULT_TEXT_CONSTANTS.items()
        }
        if all(isinstance(value, str) for value in parsed.values()):
            return parsed, "codex-rs/prompts/src/model_messages/multi_agent.rs"
    defaults_dir = ROOT / "assets" / "gpt-6" / "defaults"
    fallback: dict[str, str] = {}
    for key in DEFAULT_TEXT_CONSTANTS:
        path = defaults_dir / f"{key}.md"
        if path.is_file():
            fallback[key] = path.read_text(encoding="utf-8")
    if len(fallback) == len(DEFAULT_TEXT_CONSTANTS):
        return fallback, "assets/gpt-6/defaults (previously extracted)"
    raise SystemExit(
        "extract-gpt6-assets: cannot locate codex-rs/prompts/src/model_messages/multi_agent.rs "
        f"(looked next to {source_path}) and assets/gpt-6/defaults is incomplete"
    )


def normalize_persistent_turn_budget(raw: object) -> dict | None:
    if not isinstance(raw, dict):
        return None
    instructions = raw.get("instructions")
    deadline_template = raw.get("deadline_template", raw.get("deadlineTemplate"))
    budget_seconds = raw.get("budget_seconds", raw.get("budgetSeconds"))
    if not isinstance(instructions, str) or not isinstance(deadline_template, str):
        return None
    if not isinstance(budget_seconds, int):
        return None
    budget: dict[str, object] = {
        "instructions": instructions,
        "deadlineTemplate": deadline_template,
        "budgetSeconds": budget_seconds,
    }
    refresh = raw.get("refresh_interval_seconds", raw.get("refreshIntervalSeconds"))
    if isinstance(refresh, int):
        budget["refreshIntervalSeconds"] = refresh
    return budget


def normalize_multi_agent_role(raw: object) -> dict | None:
    if not isinstance(raw, dict):
        return None
    role: dict[str, str] = {}
    for key in ("root", "subagent"):
        value = raw.get(key)
        if isinstance(value, str):
            role[key] = value
    return role or None


def normalize_multi_agent_mode(raw: object) -> dict | None:
    if not isinstance(raw, dict):
        return None
    mode: dict[str, str] = {}
    for key, source_keys in (
        ("explicit", ("explicit",)),
        ("proactive", ("proactive",)),
        ("hintText", ("hint_text", "hintText")),
    ):
        for source_key in source_keys:
            value = raw.get(source_key)
            if isinstance(value, str):
                mode[key] = value
                break
    return mode or None


def profile_for(model: dict) -> dict:
    messages = model.get("model_messages") if isinstance(model.get("model_messages"), dict) else {}
    multi_agent = messages.get("multi_agent") if isinstance(messages.get("multi_agent"), dict) else {}
    persistent_turn_budget = normalize_persistent_turn_budget(
        messages.get("persistent_turn_budget", messages.get("persistentTurnBudget"))
    )
    experimental = [
        tool for tool in (model.get("experimental_supported_tools") or [])
        if isinstance(tool, str)
    ]
    return {
        "useResponsesLite": bool(model.get("use_responses_lite")),
        "supportsImageDetailOriginal": bool(model.get("supports_image_detail_original")),
        "inputModalities": list(model.get("input_modalities") or []),
        "toolMode": model.get("tool_mode"),
        "multiAgentVersion": model.get("multi_agent_version"),
        "multiAgentReasoningEffort": model.get("multi_agent_reasoning_effort"),
        "multiAgentToolsInCodeMode": model.get("multi_agent_tools_in_code_mode")
        if isinstance(model.get("multi_agent_tools_in_code_mode"), bool)
        else None,
        "experimentalSupportedTools": experimental,
        "includeSkillsUsageInstructions": bool(model.get("include_skills_usage_instructions", True)),
        "includePluginUsageInstructions": bool(model.get("include_plugin_usage_instructions", False)),
        "includeAppsUsageInstructions": bool(model.get("include_apps_usage_instructions", True)),
        "supportsReasoningSummaryParameter": bool(model.get("supports_reasoning_summary_parameter", True)),
        "defaultReasoningLevel": model.get("default_reasoning_level"),
        "defaultReasoningSummary": model.get("default_reasoning_summary"),
        "defaultVerbosity": model.get("default_verbosity"),
        "applyPatchToolType": model.get("apply_patch_tool_type"),
        "webSearchToolType": model.get("web_search_tool_type"),
        "truncationPolicy": model.get("truncation_policy"),
        "contextWindow": model.get("context_window"),
        "maxContextWindow": model.get("max_context_window"),
        "autoCompactTokenLimit": model.get("auto_compact_token_limit"),
        "effectiveContextWindowPercent": model.get("effective_context_window_percent", 95),
        "compHash": model.get("comp_hash"),
        "visibility": model.get("visibility"),
        "supportsSearchTool": bool(model.get("supports_search_tool", False)),
        "deferredMessageUserTools": bool(model.get("deferred_message_user_tools", False)),
        "deferEnvironmentContext": bool(model.get("defer_environment_context", False)),
        "supportsExperimentalContext": bool(model.get("supports_experimental_context", False)),
        "nodeReplAutoReviewRequired": bool(model.get("node_repl_auto_review_required")),
        "nodeReplDisabled": bool(model.get("node_repl_disabled")),
        "supportsReasoningEffortUpdates": bool(model.get("supports_reasoning_effort_updates")),
        "supportedReasoningLevels": [
            entry.get("effort") for entry in (model.get("supported_reasoning_levels") or [])
            if isinstance(entry, dict)
        ],
        "supportedReasoningEfforts": [
            {
                "effort": entry.get("effort"),
                "description": entry.get("description"),
            }
            for entry in (model.get("supported_reasoning_levels") or [])
            if isinstance(entry, dict)
        ],
        "displayName": model.get("display_name"),
        "description": model.get("description"),
        "priority": model.get("priority"),
        "showInPicker": model.get("visibility") == "list",
        "defaultServiceTier": model.get("default_service_tier"),
        "serviceTiers": [
            {
                "id": tier.get("id"),
                "name": tier.get("name"),
                "description": tier.get("description"),
            }
            for tier in (model.get("service_tiers") or [])
            if isinstance(tier, dict)
        ],
        "modelSpecialty": model.get("model_specialty"),
        "codeModeAllToolsSchema": model.get("code_mode_all_tools_schema")
        if isinstance(model.get("code_mode_all_tools_schema"), bool)
        else None,
        "compressSkillPaths": model.get("compress_skill_paths")
        if isinstance(model.get("compress_skill_paths"), bool)
        else None,
        "pathlessHostSkills": model.get("pathless_host_skills")
        if isinstance(model.get("pathless_host_skills"), bool)
        else None,
        "persistentInstructions": messages.get("persistent_instructions")
        if isinstance(messages.get("persistent_instructions"), str)
        else None,
        "persistentTurnBudget": persistent_turn_budget,
        "multiAgentRole": normalize_multi_agent_role(multi_agent.get("role")),
        "multiAgentMode": normalize_multi_agent_mode(multi_agent.get("mode")),
    }


def filter_additional_tools(base_tools: list[dict], profile: dict) -> list[dict]:
    """Select the official RLite additional_tools surface for one model."""
    experimental = set(profile.get("experimentalSupportedTools") or [])
    version = profile.get("multiAgentVersion")
    v2 = version in ("v2", "v3")
    filtered: list[dict] = []
    for namespace in base_tools:
        name = namespace.get("name")
        tools = namespace.get("tools") if isinstance(namespace.get("tools"), list) else []
        if name == "functions":
            kept = []
            for tool in tools:
                tool_name = tool.get("name")
                if tool_name == "request_user_input_async":
                    keep = "request_user_input_async" in experimental or "send_user_message_async" in experimental
                elif tool_name == "send_message_to_user_async":
                    keep = "send_message_to_user_async" in experimental
                elif tool_name == "send_user_message_async":
                    keep = "send_user_message_async" in experimental
                elif tool_name == "list_agent_models":
                    keep = v2
                else:
                    keep = True
                if keep:
                    kept.append(copy.deepcopy(tool))
            if kept:
                filtered.append({
                    "type": namespace.get("type", "namespace"),
                    "name": name,
                    "description": namespace.get("description", ""),
                    "tools": kept,
                })
        elif name == "clock":
            if "clock" in experimental:
                kept = [
                    copy.deepcopy(tool) for tool in tools
                    if tool.get("name") in ("sleep", "curr_time")
                ]
                if kept:
                    filtered.append({
                        "type": namespace.get("type", "namespace"),
                        "name": name,
                        "description": namespace.get("description", ""),
                        "tools": kept,
                    })
        elif name == "collaboration":
            if v2:
                filtered.append(copy.deepcopy(namespace))
        else:
            filtered.append(copy.deepcopy(namespace))
    return filtered


def record_asset(provenance_assets: dict, path: pathlib.Path, source: str, **extra: object) -> None:
    provenance_assets[str(path.relative_to(ROOT))] = {
        "sha256": sha256_file(path),
        "source": source,
        **extra,
    }


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", default=str(DEFAULT_SOURCE), help="upstream models.json path")
    args = parser.parse_args(argv)
    source_path = pathlib.Path(args.source)
    if not source_path.is_file():
        print(f"extract-gpt6-assets: missing upstream models.json: {source_path}", file=sys.stderr)
        return 1
    source_bytes = source_path.read_bytes()
    source_data = json.loads(source_bytes)
    models = source_data.get("models")
    if not isinstance(models, list) or not models:
        print("extract-gpt6-assets: source models.json has no models array", file=sys.stderr)
        return 1

    default_texts, default_source = load_default_texts(source_path)
    gpt6_root = ROOT / "assets" / "gpt-6"
    defaults_dir = gpt6_root / "defaults"
    defaults_dir.mkdir(parents=True, exist_ok=True)
    provenance_assets: dict[str, dict] = {}
    for key, const_name in DEFAULT_TEXT_CONSTANTS.items():
        target = defaults_dir / f"{key}.md"
        target.write_text(default_texts[key], encoding="utf-8")
        record_asset(
            provenance_assets,
            target,
            f"{default_source} {const_name}",
            upstreamCommit=UPSTREAM_COMMIT,
        )

    profiles = {}
    token_budget_defaults = None
    token_budget_models = {}
    for model in models:
        slug = model.get("slug")
        if not isinstance(slug, str) or not slug:
            continue
        profile = profile_for(model)
        profiles[slug] = profile
        token_budget = (model.get("model_messages") or {}).get("token_budget")
        if isinstance(token_budget, dict):
            defaults = {
                key: value for key, value in token_budget.items()
                if key not in ("enabled", "use_history_notes_extension")
            }
            if token_budget_defaults is None:
                token_budget_defaults = defaults
            token_budget_models[slug] = {
                "enabled": bool(token_budget.get("enabled", False)),
                "use_history_notes_extension": bool(token_budget.get("use_history_notes_extension", False)),
            }
        template = (model.get("model_messages") or {}).get("instructions_template")
        if profile["useResponsesLite"] and isinstance(template, str):
            target = gpt6_root / slug / "instructions.md"
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(template, encoding="utf-8")
            record_asset(
                provenance_assets,
                target,
                f"codex-rs/models-manager/models.json models[slug={slug}].model_messages.instructions_template",
                upstreamCommit=UPSTREAM_COMMIT,
            )
        multi_agent = (model.get("model_messages") or {}).get("multi_agent") or {}
        role = multi_agent.get("role") if isinstance(multi_agent, dict) else None
        if isinstance(role, dict):
            for role_name, role_text in role.items():
                if role_name not in ("root", "subagent") or not isinstance(role_text, str):
                    continue
                target = gpt6_root / slug / f"role_{role_name}.md"
                target.write_text(role_text, encoding="utf-8")
                record_asset(
                    provenance_assets,
                    target,
                    f"codex-rs/models-manager/models.json models[slug={slug}].model_messages.multi_agent.role.{role_name}",
                    upstreamCommit=UPSTREAM_COMMIT,
                )
        mode = multi_agent.get("mode") if isinstance(multi_agent, dict) else None
        if isinstance(mode, dict):
            for mode_key, mode_name in (
                ("explicit", "mode_explicit.md"),
                ("proactive", "mode_proactive.md"),
                ("hint_text", "mode_hint.md"),
            ):
                mode_text = mode.get(mode_key)
                if not isinstance(mode_text, str):
                    continue
                target = gpt6_root / slug / mode_name
                target.write_text(mode_text, encoding="utf-8")
                record_asset(
                    provenance_assets,
                    target,
                    f"codex-rs/models-manager/models.json models[slug={slug}].model_messages.multi_agent.mode.{mode_key}",
                    upstreamCommit=UPSTREAM_COMMIT,
                )

    if token_budget_defaults is not None:
        token_budget_path = ROOT / "assets" / "token-budget-defaults.json"
        token_budget_doc = {
            "source": "codex-rs/models-manager/models.json",
            "upstreamCommit": UPSTREAM_COMMIT,
            "defaults": token_budget_defaults,
            "models": token_budget_models,
        }
        token_budget_path.write_text(json.dumps(token_budget_doc, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        record_asset(
            provenance_assets,
            token_budget_path,
            "codex-rs/models-manager/models.json models[].model_messages.token_budget",
            upstreamCommit=UPSTREAM_COMMIT,
        )

    profiles_path = ROOT / "assets" / "model-profiles.json"
    profiles_doc = {
        "source": f"openai/codex {UPSTREAM_TAG} codex-rs/models-manager/models.json",
        "upstreamCommit": UPSTREAM_COMMIT,
        "models": profiles,
    }
    profiles_path.write_text(json.dumps(profiles_doc, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    record_asset(
        provenance_assets,
        profiles_path,
        "codex-rs/models-manager/models.json fields: " + ", ".join(MODEL_FIELDS),
        upstreamCommit=UPSTREAM_COMMIT,
    )

    golden = None
    golden_tools_base = None
    if GOLDEN.is_file():
        golden = json.loads(GOLDEN.read_text(encoding="utf-8").splitlines()[0])
        golden_tools_base = golden["input"][0]["tools"]
    elif (ROOT / "assets" / "gpt-6.3-astra" / "additional_tools.json").is_file():
        golden_tools_base = json.loads((ROOT / "assets" / "gpt-6.3-astra" / "additional_tools.json").read_text(encoding="utf-8"))

    if golden_tools_base is not None:
        for slug, profile in profiles.items():
            if not profile.get("useResponsesLite"):
                continue
            if slug == "gpt-6.3-astra":
                filtered = copy.deepcopy(golden_tools_base)
            else:
                filtered = filter_additional_tools(golden_tools_base, profile)
            target = gpt6_root / slug / "additional_tools.json"
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(json.dumps(filtered, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
            record_asset(
                provenance_assets,
                target,
                "assets/gpt-6.3-astra/additional_tools.json filtered by models[slug="
                f"{slug}].experimental_supported_tools and multi_agent_version",
                upstreamCommit=UPSTREAM_COMMIT,
            )

    if golden is not None:
        golden_role = golden["input"][3]["content"][0]["text"]
        golden_mode = golden["input"][4]["content"][0]["text"]
        golden_tools = golden["input"][0]["tools"]
        g63 = ROOT / "assets" / "gpt-6.3-astra"
        g63.mkdir(parents=True, exist_ok=True)
        g63_template = next(m for m in models if m.get("slug") == "gpt-6.3-astra")["model_messages"]["instructions_template"]
        (g63 / "instructions.md").write_text(g63_template, encoding="utf-8")
        (g63 / "multi_agent_role.md").write_text(golden_role, encoding="utf-8")
        (g63 / "multi_agent_mode.md").write_text(golden_mode, encoding="utf-8")
        (g63 / "additional_tools.json").write_text(json.dumps(golden_tools, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        g63_role_root = g63 / "role_root.md"
        g63_role_root.write_text(golden_role, encoding="utf-8")
        mode_explicit = g63 / "mode_explicit.md"
        mode_proactive = g63 / "mode_proactive.md"
        mode_explicit.write_text(golden_mode, encoding="utf-8")
        mode_proactive.write_text(default_texts["mode_proactive"], encoding="utf-8")
        golden_sha = sha256_file(GOLDEN)
        for name, source in [
            ("instructions.md", "models[slug=gpt-6.3-astra].model_messages.instructions_template (byte-equal to golden input[1])"),
            ("role_root.md", "docs/evidence/codex-golden-gpt63-astra-requests.jsonl input[3].content[0].text"),
            ("multi_agent_role.md", "docs/evidence/codex-golden-gpt63-astra-requests.jsonl input[3].content[0].text"),
            ("mode_explicit.md", "docs/evidence/codex-golden-gpt63-astra-requests.jsonl input[4].content[0].text"),
            ("multi_agent_mode.md", "docs/evidence/codex-golden-gpt63-astra-requests.jsonl input[4].content[0].text"),
            ("mode_proactive.md", f"{default_source} PROACTIVE_MULTI_AGENT_MODE_TEXT"),
            ("additional_tools.json", "docs/evidence/codex-golden-gpt63-astra-requests.jsonl input[0].tools"),
        ]:
            target = g63 / name
            record_asset(
                provenance_assets,
                target,
                source,
                goldenSha256=golden_sha,
            )

    synthetic_dir = ROOT / "assets" / "synthetic"
    synthetic_dir.mkdir(parents=True, exist_ok=True)
    prompt_source = source_path.parent / "prompt.md"
    if not prompt_source.is_file():
        existing_prompt = synthetic_dir / "prompt.md"
        if existing_prompt.is_file():
            prompt_bytes = existing_prompt.read_bytes()
        else:
            print(f"extract-gpt6-assets: missing upstream prompt.md next to {source_path}", file=sys.stderr)
            return 1
    else:
        prompt_bytes = prompt_source.read_bytes()
    prompt_target = synthetic_dir / "prompt.md"
    prompt_target.write_bytes(prompt_bytes)
    record_asset(
        provenance_assets,
        prompt_target,
        "codex-rs/models-manager/prompt.md BASE_INSTRUCTIONS",
        upstreamCommit=UPSTREAM_COMMIT,
    )
    persistent_source = source_path.parent.parent / "prompts" / "templates" / "persistent_mode.md"
    persistent_target = synthetic_dir / "persistent_mode.md"
    if persistent_source.is_file():
        persistent_target.write_bytes(persistent_source.read_bytes())
    elif not persistent_target.is_file():
        print("extract-gpt6-assets: missing prompts/templates/persistent_mode.md", file=sys.stderr)
        return 1
    record_asset(
        provenance_assets,
        persistent_target,
        "codex-rs/prompts/templates/persistent_mode.md PERSISTENT_INSTRUCTIONS",
        upstreamCommit=UPSTREAM_COMMIT,
    )
    synthetic_provenance = {
        "upstream": {
            "repository": "openai/codex",
            "tag": UPSTREAM_TAG,
            "commit": UPSTREAM_COMMIT,
            "source": "codex-rs/models-manager/prompt.md",
            "promptSha256": sha256_file(prompt_target),
            "persistentModeSha256": sha256_file(persistent_target),
            "sourceSha256": sha256_bytes(source_bytes),
        },
        "generatedBy": "scripts/extract-gpt6-assets.py",
        "assets": {
            "assets/synthetic/prompt.md": provenance_assets[str(prompt_target.relative_to(ROOT))],
            "assets/synthetic/persistent_mode.md": provenance_assets[str(persistent_target.relative_to(ROOT))],
        },
    }
    (synthetic_dir / "provenance.json").write_text(
        json.dumps(synthetic_provenance, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )

    provenance = {
        "upstream": {
            "repository": "openai/codex",
            "tag": UPSTREAM_TAG,
            "commit": UPSTREAM_COMMIT,
            "source": "codex-rs/models-manager/models.json",
            "sourceSha256": sha256_bytes(source_bytes),
        },
        "generatedBy": "scripts/extract-gpt6-assets.py",
        "assets": dict(sorted(provenance_assets.items())),
    }
    (ROOT / "assets" / "gpt-6" / "provenance.json").write_text(
        json.dumps(provenance, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    print(f"wrote {profiles_path} ({len(profiles)} models)")
    print(f"wrote {ROOT / 'assets/gpt-6/provenance.json'} ({len(provenance_assets)} assets)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
