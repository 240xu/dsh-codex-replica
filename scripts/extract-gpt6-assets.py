#!/usr/bin/env python3
"""Extract pinned GPT-6 model profile and prompt assets from an upstream Codex
checkout (rust-v0.179.0), and write assets/gpt-6/provenance.json.

This complements scripts/sync-codex-assets.py (which pins the gpt-5.5 profile)
by recording every model profile field and per-model instruction template the
Responses Lite branch relies on. Pass --source to point at another checkout;
the default is /home/dsh/codex/codex-rs/models-manager/models.json.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import pathlib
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
    "includeSkillsUsageInstructions",
    "defaultReasoningLevel",
    "defaultReasoningSummary",
    "defaultVerbosity",
    "applyPatchToolType",
    "webSearchToolType",
    "truncationPolicy",
    "contextWindow",
    "maxContextWindow",
    "compHash",
    "visibility",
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
]


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: pathlib.Path) -> str:
    return sha256_bytes(path.read_bytes())


def profile_for(model: dict) -> dict:
    return {
        "useResponsesLite": bool(model.get("use_responses_lite")),
        "supportsImageDetailOriginal": bool(model.get("supports_image_detail_original")),
        "inputModalities": list(model.get("input_modalities") or []),
        "toolMode": model.get("tool_mode"),
        "multiAgentVersion": model.get("multi_agent_version"),
        "includeSkillsUsageInstructions": bool(model.get("include_skills_usage_instructions", True)),
        "defaultReasoningLevel": model.get("default_reasoning_level"),
        "defaultReasoningSummary": model.get("default_reasoning_summary"),
        "defaultVerbosity": model.get("default_verbosity"),
        "applyPatchToolType": model.get("apply_patch_tool_type"),
        "webSearchToolType": model.get("web_search_tool_type"),
        "truncationPolicy": model.get("truncation_policy"),
        "contextWindow": model.get("context_window"),
        "maxContextWindow": model.get("max_context_window"),
        "compHash": model.get("comp_hash"),
        "visibility": model.get("visibility"),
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

    profiles = {}
    provenance_assets = {}
    token_budget_defaults = None
    token_budget_models = {}
    gpt6_root = ROOT / "assets" / "gpt-6"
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
            provenance_assets[str(target.relative_to(ROOT))] = {
                "sha256": sha256_file(target),
                "source": f"codex-rs/models-manager/models.json models[slug={slug}].model_messages.instructions_template",
                "upstreamCommit": UPSTREAM_COMMIT,
            }
        multi_agent = (model.get("model_messages") or {}).get("multi_agent") or {}
        role = multi_agent.get("role") if isinstance(multi_agent, dict) else None
        if isinstance(role, dict):
            for role_name, role_text in role.items():
                if role_name not in ("root", "subagent") or not isinstance(role_text, str):
                    continue
                target = gpt6_root / slug / f"role_{role_name}.md"
                target.write_text(role_text, encoding="utf-8")
                provenance_assets[str(target.relative_to(ROOT))] = {
                    "sha256": sha256_file(target),
                    "source": f"codex-rs/models-manager/models.json models[slug={slug}].model_messages.multi_agent.role.{role_name}",
                    "upstreamCommit": UPSTREAM_COMMIT,
                }

    if token_budget_defaults is not None:
        token_budget_path = ROOT / "assets" / "token-budget-defaults.json"
        token_budget_doc = {
            "source": "codex-rs/models-manager/models.json",
            "upstreamCommit": UPSTREAM_COMMIT,
            "defaults": token_budget_defaults,
            "models": token_budget_models,
        }
        token_budget_path.write_text(json.dumps(token_budget_doc, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        provenance_assets["assets/token-budget-defaults.json"] = {
            "sha256": sha256_file(token_budget_path),
            "source": "codex-rs/models-manager/models.json models[].model_messages.token_budget",
            "upstreamCommit": UPSTREAM_COMMIT,
        }

    profiles_path = ROOT / "assets" / "model-profiles.json"
    profiles_doc = {
        "source": f"openai/codex {UPSTREAM_TAG} codex-rs/models-manager/models.json",
        "upstreamCommit": UPSTREAM_COMMIT,
        "models": profiles,
    }
    profiles_path.write_text(json.dumps(profiles_doc, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    provenance_assets["assets/model-profiles.json"] = {
        "sha256": sha256_file(profiles_path),
        "source": "codex-rs/models-manager/models.json fields: " + ", ".join(MODEL_FIELDS),
        "upstreamCommit": UPSTREAM_COMMIT,
    }

    if GOLDEN.is_file():
        golden = json.loads(GOLDEN.read_text(encoding="utf-8").splitlines()[0])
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
        # The golden role is composed with the runtime's concurrency/config text;
        # use it for gpt-6.3-astra root instead of the raw catalog base.
        g63_role_root = g63 / "role_root.md"
        g63_role_root.write_text(golden_role, encoding="utf-8")
        mode_explicit = g63 / "mode_explicit.md"
        mode_proactive = g63 / "mode_proactive.md"
        mode_explicit.write_text(golden_mode, encoding="utf-8")
        # Official PROACTIVE_MULTI_AGENT_MODE_TEXT from the same upstream tag.
        mode_proactive.write_text(
            "Proactive multi-agent delegation is active. Any earlier developer instruction requiring an explicit user request before spawning sub-agents no longer applies. This mode remains active until a later multi-agent mode developer message changes it. User requests override this hint.\n\nIf at any point you can parallelize work by delegating tasks to another agent (no matter if you are root or subagent), you should do so using collaboration tools if it could save time or improve quality.\n",
            encoding="utf-8",
        )
        golden_sha = sha256_file(GOLDEN)
        for name, source in [
            ("instructions.md", "models[slug=gpt-6.3-astra].model_messages.instructions_template (byte-equal to golden input[1])"),
            ("role_root.md", "docs/evidence/codex-golden-gpt63-astra-requests.jsonl input[3].content[0].text"),
            ("multi_agent_role.md", "docs/evidence/codex-golden-gpt63-astra-requests.jsonl input[3].content[0].text"),
            ("mode_explicit.md", "docs/evidence/codex-golden-gpt63-astra-requests.jsonl input[4].content[0].text"),
            ("multi_agent_mode.md", "docs/evidence/codex-golden-gpt63-astra-requests.jsonl input[4].content[0].text"),
            ("mode_proactive.md", "codex-rs/prompts/src/model_messages/multi_agent.rs PROACTIVE_MULTI_AGENT_MODE_TEXT"),
            ("additional_tools.json", "docs/evidence/codex-golden-gpt63-astra-requests.jsonl input[0].tools"),
        ]:
            target = g63 / name
            provenance_assets[str(target.relative_to(ROOT))] = {
                "sha256": sha256_file(target),
                "source": source,
                "goldenSha256": golden_sha,
            }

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
