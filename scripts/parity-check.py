#!/usr/bin/env python3
"""Summarize a DSH session's model-visible Codex contract and report parity deltas."""

from __future__ import annotations

import argparse
import hashlib
import json
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
ASSET_PROMPT = ROOT / "assets" / "gpt-5.5" / "instructions.md"
DSH_HOME = pathlib.Path.home() / ".dsh"
SESSIONS = DSH_HOME / "sessions"

# gpt-5.5 catalog profile defaults observed in the pinned Codex snapshot:
# core/tests/suite/snapshots/all__suite__scenarios__model_instructions__originator_catalog_instructions_and_tools.snap
CODEX_DEFAULT_TOP_LEVEL = [
    "exec_command",
    "write_stdin",
    "message_user/request_user_input",
    "view_image",
    "list_agent_models",
    "tool_search",
    "spawn_agent",
    "send_input",
    "wait_agent",
    "close_agent",
    "resume_agent",
    "get_goal",
    "create_goal",
    "update_goal",
    "web_search",
]
CODEX_OPTIONAL_APPLY_PATCH = "apply_patch"


def find_session(value: str) -> pathlib.Path:
    candidate = pathlib.Path(value)
    if candidate.exists():
        return candidate
    matches = sorted(SESSIONS.rglob(f"{value}/session.v4.jsonl.zstd"))
    # Only the canonical session.v4.jsonl.zstd file is a session; never fall
    # back to an arbitrary substring match that could pick a stale artifact.
    if not matches:
        raise SystemExit(f"session not found (session.v4.jsonl.zstd): {value}")
    return matches[0]


def read_events(path: pathlib.Path) -> list[dict]:
    if path.is_dir():
        path = path / "session.v4.jsonl.zstd"
    if path.suffix == ".zstd":
        data = subprocess.check_output(["zstdcat", str(path)], text=True)
    else:
        data = path.read_text(encoding="utf-8")
    events = []
    for line in data.splitlines():
        if not line.strip():
            continue
        try:
            events.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return events


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("session", help="session id or path to session.v4.jsonl.zstd")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--strict", action="store_true", help="exit non-zero when parity checks fail")
    args = parser.parse_args()

    path = find_session(args.session)
    events = read_events(path)
    header = next((e for e in events if e.get("type") == "session"), {})
    system = ""
    context = None
    user_prompt = None
    tools = []
    tool_details = []
    for event in events:
        kind = event.get("type")
        if kind == "system/message" and not system:
            content = event.get("data", {}).get("message", {}).get("content", [])
            system = "".join(part.get("text", "") for part in content if part.get("type") == "text")
        elif kind == "user/message":
            source = event.get("data", {}).get("source", {})
            content = event.get("data", {}).get("content", [])
            text = "".join(part.get("text", "") for part in content if part.get("type") == "text")
            if source.get("kind") == "codex-context" and context is None:
                context = text
            elif source.get("kind") == "user" and user_prompt is None:
                user_prompt = text
        elif kind == "request/header" and not tools:
            raw_tools = event.get("data", {}).get("header", {}).get("tools", [])
            tools = [tool.get("name") for tool in raw_tools]
            tool_details = raw_tools

    expected_prompt = ASSET_PROMPT.read_text(encoding="utf-8")
    permissions = (
        "Filesystem sandboxing defines which files can be read or written. "
        "`sandbox_mode` is `danger-full-access`: No filesystem sandboxing - all commands are permitted. "
        "Network access is enabled.\nApproval policy is currently never."
    )
    # The persona prefix is the pinned prompt alone; permissions are rendered
    # by the replica transport for the live policy instead of being baked in.
    expected_system = expected_prompt

    present = set(tools)
    expected_flat = {
        "exec_command",
        "write_stdin",
        "request_user_input",
        "view_image",
        "list_agent_models",
        "spawn_agent",
        "send_input",
        "wait_agent",
        "close_agent",
        "resume_agent",
        "get_goal",
        "create_goal",
        "update_goal",
        "web_search",
        "apply_patch",
        "tool_search",
    }
    # DSH's persona assembly trims the final newline from the recorded system
    # message; the Responses transport restores the pinned prompt's trailing
    # newline verbatim when sending. Compare with trailing newlines normalized.
    system_normalized = system.rstrip("\n")
    expected_normalized = expected_system.rstrip("\n")
    report = {
        "session": str(path),
        "sessionId": header.get("id"),
        "agentPreset": header.get("agentPreset"),
        "cwd": header.get("cwd"),
        "systemMatchesPinnedPrompt": system_normalized == expected_normalized,
        "systemTrailingNewlineNormalized": system != expected_system and system_normalized == expected_normalized,
        "systemContainsPinnedPrompt": system_normalized.startswith(expected_normalized),

        "systemChars": len(system),
        "expectedSystemChars": len(expected_system),
        "expectedFlatTools": sorted(expected_flat),
        "systemSha256": hashlib.sha256(system.encode()).hexdigest(),
        "expectedSystemSha256": hashlib.sha256(expected_system.encode()).hexdigest(),
        "contextPresent": context is not None,
        "contextPreview": (context or "")[:240].replace("\n", " "),
        "userPromptPresent": user_prompt is not None,
        "toolOrder": tools,
        "expectedCodexTopLevel": CODEX_DEFAULT_TOP_LEVEL,
        "missingTopLevel": [name for name in CODEX_DEFAULT_TOP_LEVEL
                            if name not in present
                            and name.split("/")[-1] not in present],
        "hasOptionalApplyPatch": CODEX_OPTIONAL_APPLY_PATCH in present,
        "extraTools": [name for name in tools
                       if name not in {n.split("/")[-1] for n in CODEX_DEFAULT_TOP_LEVEL}
                       and name not in expected_flat
                       and name != CODEX_OPTIONAL_APPLY_PATCH],
        "toolDetails": [
            {
                "name": tool.get("name"),
                "description": tool.get("description"),
                "parameters": tool.get("parameters"),
            }
            for tool in tool_details
        ],
    }
    failures = []
    if not report["systemMatchesPinnedPrompt"]:
        failures.append("system prompt does not equal the pinned prompt")
    if report["missingTopLevel"]:
        failures.append("missing Codex default tools: " + ", ".join(report["missingTopLevel"]))
    if report["extraTools"]:
        failures.append("unexpected extra tools: " + ", ".join(report["extraTools"]))
    if not report["contextPresent"]:
        failures.append("codex-context message missing")
    if not report["userPromptPresent"]:
        failures.append("user prompt missing")
    report["strictFailures"] = failures
    report["ok"] = len(failures) == 0
    if args.json:
        print(json.dumps(report, indent=2, ensure_ascii=False))
    else:
        print(f"session: {report['sessionId']} preset={report['agentPreset']}")
        print(f"prompt exact: {report['systemMatchesPinnedPrompt']} "
              f"({report['systemChars']} vs {report['expectedSystemChars']} chars)")
        print(f"context: {report['contextPresent']} | user prompt: {report['userPromptPresent']}")
        print(f"tools ({len(tools)}): {', '.join(tools)}")
        print(f"missing Codex default entries: {', '.join(report['missingTopLevel']) or '-'}")
        print(f"extra tools: {', '.join(report['extraTools']) or '-'}")
        if failures:
            print("strict failures:")
            for failure in failures:
                print("-", failure)
    if args.strict and failures:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
