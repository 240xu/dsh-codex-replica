#!/usr/bin/env python3
"""Extract pinned Codex v0.179.0 gpt-5.5 prompt assets and regenerate cordis.patch.yml.

Every copied asset is read from the pinned git commit (not the working tree) so
untracked local edits cannot leak into the replica, and each file's sha256 and
upstream path are recorded in assets/gpt-5.5/provenance.json.
"""

from __future__ import annotations

import hashlib
import json
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
UPSTREAM = pathlib.Path("/home/dsh/codex")
TAG = "rust-v0.179.0"
EXPECTED_COMMIT = "def35dcf1e9d26e96d542cbe87d9db15d088cb6b"
PROFILE = "gpt-5.5"

PROMPT_SOURCE = "codex-rs/models-manager/models.json"
PERMISSIONS_DIR = "codex-rs/prompts/templates/permissions"

# Relative target path under assets/gpt-5.5 -> source path in the upstream commit.
UPSTREAM_ASSETS = {
    "apply_patch.lark": "codex-rs/core/assets/tools/apply_patch.lark",
    "collaboration/default.md": "codex-rs/collaboration-mode-templates/templates/default.md",
    "collaboration/plan.md": "codex-rs/collaboration-mode-templates/templates/plan.md",
    "compact/prompt.md": "codex-rs/prompts/templates/compact/prompt.md",
    "compact/summary_prefix.md": "codex-rs/prompts/templates/compact/summary_prefix.md",
    "goals/budget_limit.md": "codex-rs/ext/goal/templates/goals/budget_limit.md",
    "goals/continuation.md": "codex-rs/ext/goal/templates/goals/continuation.md",
    "goals/objective_updated.md": "codex-rs/ext/goal/templates/goals/objective_updated.md",
    "review/exit_interrupted.xml": "codex-rs/prompts/templates/review/exit_interrupted.xml",
    "review/exit_success.xml": "codex-rs/prompts/templates/review/exit_success.xml",
    "review/rubric.md": "codex-rs/prompts/templates/review/rubric.md",
    "permissions/sandbox_mode/danger_full_access.md": f"{PERMISSIONS_DIR}/sandbox_mode/danger_full_access.md",
    "permissions/sandbox_mode/workspace_write.md": f"{PERMISSIONS_DIR}/sandbox_mode/workspace_write.md",
    "permissions/sandbox_mode/read_only.md": f"{PERMISSIONS_DIR}/sandbox_mode/read_only.md",
    "permissions/approval_policy/never.md": f"{PERMISSIONS_DIR}/approval_policy/never.md",
    "permissions/approval_policy/never_full_access.md": f"{PERMISSIONS_DIR}/approval_policy/never_full_access.md",
    "permissions/approval_policy/on_request.md": f"{PERMISSIONS_DIR}/approval_policy/on_request.md",
}

# These two files are derived from official Codex snapshots rather than being
# standalone template files in the upstream tree; their provenance records the
# derivation and they are validated by the parity tests.
GENERATED_ASSETS = {
    "goals_tools.json": "docs/evidence/codex-golden-toolsearch-goals-requests.jsonl (tool_search_output goals namespace definitions)",
    "multi_agent/spawn_agent_description.txt": "docs/evidence/codex-golden-toolsearch-requests.jsonl (tool_search_output spawn_agent description)",
}


def git(*args: str) -> str:
    return subprocess.check_output(["git", "-C", str(UPSTREAM), *args], text=True)


def git_bytes(*args: str) -> bytes:
    return subprocess.check_output(["git", "-C", str(UPSTREAM), *args])


def indent(text: str, spaces: int) -> str:
    pad = " " * spaces
    return "\n".join(pad + line if line else "" for line in text.splitlines())


def without_update_plan_instructions(text: str) -> str:
    """Port of Codex prompts/src/update_plan_instructions.rs (update_plan disabled)."""
    lines = text.splitlines(keepends=True)
    rendered: list[str] = []
    index = 0
    while index < len(lines):
        line = lines[index].rstrip()
        is_section_start = lambda candidate: candidate.startswith("# ") or candidate.startswith("## ")
        if line in ("## Planning", "## `update_plan`", "## Plan tool", "## Plan Mode vs update_plan tool"):
            end = index + 1
            while end < len(lines) and not is_section_start(lines[end]):
                end += 1
            section = lines[index:end]
            is_checklist = line != "## Planning" or any(
                candidate.startswith("You have access to an `update_plan` tool")
                or candidate.startswith("When `update_plan` is available, follow this section")
                for candidate in section
            )
            if is_checklist:
                index = end
                continue
        if (
            line == "Progress visibility:"
            and index + 1 < len(lines)
            and lines[index + 1].startswith("If update_plan is available")
        ):
            index += 2
            if index < len(lines) and lines[index].strip() == "":
                index += 1
            continue
        if line.startswith("- Use the plan tool ") or line.startswith("- If you create a checklist or task list,"):
            index += 1
            while index < len(lines) and (lines[index].startswith(" ") or lines[index].startswith("\t")):
                index += 1
            continue
        rendered.append(lines[index])
        index += 1
    return "".join(rendered)


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def main() -> int:
    if not UPSTREAM.exists():
        print(f"missing Codex checkout at {UPSTREAM}", file=sys.stderr)
        return 1
    head = git("rev-parse", "HEAD").strip()
    tag_commit = git("rev-parse", f"{TAG}^{{commit}}").strip()
    if head != tag_commit or tag_commit != EXPECTED_COMMIT:
        print(
            f"upstream HEAD {head} / {TAG} {tag_commit} does not match pinned {EXPECTED_COMMIT}; refusing to sync",
            file=sys.stderr,
        )
        return 1
    models = json.loads(git("show", f"{TAG}:{PROMPT_SOURCE}"))["models"]
    model = next((item for item in models if item["slug"] == PROFILE), None)
    if model is None:
        print(f"profile {PROFILE} not found in {PROMPT_SOURCE}", file=sys.stderr)
        return 1
    prompt = without_update_plan_instructions(model["model_messages"]["instructions_template"])
    assets = ROOT / "assets" / PROFILE
    assets.mkdir(parents=True, exist_ok=True)
    (assets / "instructions.md").write_text(prompt, encoding="utf-8")

    raw_prompt = model["model_messages"]["instructions_template"]
    provenance_files: dict[str, dict[str, object]] = {
        "instructions.md": {
            "source": f"{PROMPT_SOURCE}#{PROFILE}.model_messages.instructions_template",
            "sha256": sha256(prompt.encode()),
            "raw_sha256": sha256(raw_prompt.encode()),
            "transform": "without_update_plan_instructions (update_plan disabled)",
            "raw_chars": len(raw_prompt),
            "kind": "upstream-prompt",
        }
    }
    for target_relative, source in UPSTREAM_ASSETS.items():
        data = git_bytes("show", f"{TAG}:{source}")
        target = assets / target_relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        provenance_files[target_relative] = {
            "source": source,
            "sha256": sha256(data),
            "kind": "upstream-template",
        }
    for target_relative, source in GENERATED_ASSETS.items():
        target = assets / target_relative
        if not target.exists():
            print(f"missing generated asset {target}", file=sys.stderr)
            return 1
        data = target.read_bytes()
        provenance_files[target_relative] = {
            "source": source,
            "sha256": sha256(data),
            "kind": "derived-golden",
        }

    provenance = {
        "upstream": "openai/codex",
        "tag": TAG,
        "commit": tag_commit,
        "profile": PROFILE,
        "prompt_sha256": provenance_files["instructions.md"]["sha256"],
        "prompt_source": provenance_files["instructions.md"]["source"],
        "files": dict(sorted(provenance_files.items())),
    }
    (assets / "provenance.json").write_text(
        json.dumps(provenance, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )

    # Permissions instructions are not baked into the persona prefix; src/policy.js
    # renders them from the pinned permission templates for the live session.
    prefix = prompt
    allow = [
        "exec_command",
        "exec",
        "wait",
        "request_user_input_async",
        "send_message_to_user_async",
        "sleep",
        "followup_task",
        "interrupt_agent",
        "list_agents",
        "send_message",
        "write_stdin",
        "apply_patch",
        "update_plan",
        "view_image",
        "list_agent_models",
        "tool_search",
        "spawn_agent",
        "send_input",
        "wait_agent",
        "close_agent",
        "resume_agent",
        "request_user_input",
        "get_goal",
        "create_goal",
        "update_goal",
        "web_search",
    ]
    allow_yaml = "[" + ", ".join(allow) + "]"
    patch = f"""# Generated by scripts/sync-codex-assets.py; do not edit by hand.
# Codex Replica preset derived from openai/codex {TAG} ({PROFILE} profile).
- insert:
    - id: preset-codex
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: codex
        name: Codex Replica
        description: >-
          Codex (openai/codex {TAG}, {PROFILE} profile) model-visible replica:
          Codex instructions, AGENTS.md/environment context and core tools.
        order: 30
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              prefix: |
{indent(prefix, 16)}
              complete: true
              includeRuntimeContext: false
          - id: optional-working-directory-context
            name: '@deepseek-ai/dsh-working-directory-context'
            config:
              required: false
          - id: tool-registry-native
            name: '@deepseek-ai/dsh-tool-registry-native'
            config:
              allow: {allow_yaml}
          - id: codex-replica
            name: '@local/dsh-codex-replica'
            config:
              enableUpdatePlan: false
              enableExecTool: true
          - id: compaction
            name: cordis:group
            group: true
            isolate:
              compaction: true
            config:
              - id: compaction-basic
                name: '@deepseek-ai/dsh-compaction-basic'
              - id: codex-compaction
                name: '@local/dsh-codex-replica/compaction'
              - id: command-compact
                name: '@deepseek-ai/dsh-command-compact'
    - id: codex-replica-bridge
      name: '@local/dsh-codex-replica/provider'
      config:
        bindings:
          - provider: codex-replica
            upstreamProvider: wbcn
            displayName: Codex Replica
            transport: responses
            auth: api-key
            baseURL: https://workbuddy.sepic.space/v1
            apiKeyEnv: WBCN_API_KEY
            freeformApplyPatch: true
            namespaces: true
            toolSearch: true
            toolSearchCall: true
            toolSearchOutput: true
            goalObjectiveContext: true
            hostedWebSearch: true
            toolsContext: true
            skillsInstructions: true
            deferTools: true
          - provider: codex-replica-subscription
            upstreamProvider: openai-codex
            displayName: Codex Replica (ChatGPT Subscription)
            transport: responses
            auth: subscription
            baseURL: https://chatgpt.com/backend-api
            freeformApplyPatch: true
            namespaces: true
            toolSearch: true
            toolSearchCall: true
            toolSearchOutput: true
            goalObjectiveContext: true
            hostedWebSearch: true
            toolsContext: true
            skillsInstructions: true
            deferTools: true
    - id: codex-replica-ui
      name: '@local/dsh-codex-replica'
      config:
        uiOnly: true
"""
    (ROOT / "cordis.patch.yml").write_text(patch, encoding="utf-8")
    print(f"wrote {assets / 'instructions.md'} ({len(prompt)} chars)")
    print(f"wrote {len(provenance_files)} provenance entries")
    print(f"wrote {ROOT / 'cordis.patch.yml'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
