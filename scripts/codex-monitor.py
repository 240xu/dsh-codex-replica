#!/usr/bin/env python3
"""Monitor live Codex-preset DSH sessions against the pinned Codex environment.

The monitor is read-only with respect to DSH: it reads durable session logs
(`session.v4.jsonl.zstd` or `.jsonl`) and optional local DSH API preset health,
then emits a privacy-preserving JSON report containing hashes, counts, tool
names and findings (never full user prompt or model text).

Exit codes: 0 in normal mode; with --strict, 1 when any session has a fail
finding or the codex preset is broken/unavailable.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import pathlib
import re
import subprocess
import sys
import time
import urllib.request
from collections import Counter

ROOT = pathlib.Path(__file__).resolve().parent.parent
PINNED_INSTRUCTIONS_PATH = ROOT / "assets" / "gpt-5.5" / "instructions.md"
PINNED_MODEL = "gpt-5.5"
DSH_HOME = pathlib.Path(os.environ.get("DSH_HOME") or (pathlib.Path.home() / ".dsh"))
SESSIONS_DIR = DSH_HOME / "sessions"
STATE_DIR = DSH_HOME / "state" / "codex-replica"

# Codex gpt-5.5 default first request (deferTools enabled): top-level tools in
# golden order and their wire types. Deferred namespace tools are intentionally
# not sent at request level until tool_search_output history activates them.
CODEX_GOLDEN_TOP_LEVEL = [
    ("function", "exec_command"),
    ("function", "write_stdin"),
    ("custom", "apply_patch"),
    ("function", "view_image"),
    ("function", "list_agent_models"),
    ("tool_search", "tool_search"),
    ("web_search", "web_search"),
]
CODEX_CATALOG_NAMES = [
    "apply_patch",
    "close_agent",
    "create_goal",
    "exec_command",
    "get_goal",
    "list_agent_models",
    "request_user_input",
    "resume_agent",
    "send_input",
    "spawn_agent",
    "tool_search",
    "update_goal",
    "view_image",
    "wait_agent",
    "web_search",
    "write_stdin",
]
CODEX_DEFERRED_NAMES = [
    "close_agent", "create_goal", "get_goal", "request_user_input",
    "resume_agent", "send_input", "spawn_agent", "update_goal", "wait_agent",
]
ALLOWED_USER_SOURCES = {
    None, "user", "codex-context", "codex-mode", "codex-review", "codex-hook",
    "codex-goal-budget", "codex-goal-objective", "codex-hook-prompt", "goal",
    "tool-goal", "agent-message", "subagent-settled", "compact-checkpoint",
}
FORBIDDEN_SOURCE_HINTS = (
    "runtime-context", "repeat-tool-reminder", "repeat-reminder", "timeline",
    "subagent-identity", "host-context", "environment-injection",
)


def read_text_file(path: pathlib.Path) -> str | None:
    try:
        if path.suffix == ".gz":
            return gzip.decompress(path.read_bytes()).decode("utf-8", "replace")
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None


def read_events(path: pathlib.Path) -> list[dict]:
    if path.is_dir():
        for name in ("session.v4.jsonl.zstd", "session.v4.jsonl", "session.jsonl"):
            candidate = path / name
            if candidate.exists():
                path = candidate
                break
    if path.suffix == ".zstd":
        try:
            data = subprocess.check_output(["zstdcat", str(path)], text=True, stderr=subprocess.DEVNULL)
        except (OSError, subprocess.CalledProcessError) as error:
            raise SystemExit(f"unable to read session {path}: {error}") from error
    else:
        data = path.read_text(encoding="utf-8")
    events = []
    for line in data.splitlines():
        if not line.strip():
            continue
        try:
            value = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(value, dict):
            events.append(value)
    return events


def session_files(sessions_dir: pathlib.Path) -> list[pathlib.Path]:
    files: list[pathlib.Path] = []
    for pattern in ("**/session.v4.jsonl.zstd", "**/session.v4.jsonl", "**/session.jsonl"):
        files.extend(Path for Path in sessions_dir.glob(pattern))
    # Deduplicate directories that have both compressed and plain formats.
    by_dir = {}
    for path in files:
        by_dir.setdefault(str(path.parent), path)
    return list(by_dir.values())


def find_session(value: str, sessions_dir: pathlib.Path) -> pathlib.Path:
    candidate = pathlib.Path(value)
    if candidate.exists():
        return candidate
    for path in session_files(sessions_dir):
        if path.parent.name == value or value in path.parent.name or path.parent.name.endswith(value):
            return path
    raise SystemExit(f"session not found (session.v4.jsonl.zstd/.jsonl): {value}")


def first_session_header(events: list[dict]) -> dict:
    for event in events:
        if event.get("type") == "session":
            return event.get("data") if isinstance(event.get("data"), dict) and "id" in event.get("data", {}) else event
    return {}


def effective_preset(events: list[dict], header: dict) -> str | None:
    preset = header.get("agentPreset")
    for event in events:
        if event.get("type") == "agent-preset/selected":
            value = (event.get("data") or {}).get("agentPreset")
            if isinstance(value, str):
                preset = value
    return preset


def text_of_blocks(blocks) -> str:
    if isinstance(blocks, str):
        return blocks
    if not isinstance(blocks, list):
        return ""
    return "".join(part.get("text", "") for part in blocks if isinstance(part, dict) and part.get("type") == "text")


def text_preview_hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def latest_request_header(events: list[dict]) -> tuple[dict | None, list[dict]]:
    header = None
    for event in events:
        if event.get("type") != "request/header":
            continue
        data = event.get("data") or {}
        candidate = data.get("header") if isinstance(data.get("header"), dict) else data
        if isinstance(candidate, dict):
            header = candidate
    if header is None:
        return None, []
    tools = header.get("tools") or []
    return header, [tool for tool in tools if isinstance(tool, dict)]


def latest_model(events: list[dict], header: dict | None) -> tuple[str | None, str | None]:
    provider = model = None
    for event in events:
        if event.get("type") == "model/selection":
            data = event.get("data") or {}
            if isinstance(data.get("provider"), str):
                provider = data["provider"]
            if isinstance(data.get("model"), str):
                model = data["model"]
    if header is not None:
        config = header.get("config") if isinstance(header.get("config"), dict) else {}
        if isinstance(config.get("provider"), str):
            provider = config["provider"]
        if isinstance(config.get("model"), str):
            model = config["model"]
    return provider, model


def analyze_session(path: pathlib.Path) -> dict:
    events = read_events(path)
    header = first_session_header(events)
    preset = effective_preset(events, header)
    request_header, tools = latest_request_header(events)
    provider, model = latest_model(events, request_header)

    system_texts = []
    context_texts = []
    user_sources = []
    assistant_messages = []
    tool_calls = []
    compaction_events = 0
    hook_events = 0
    subagent_events = 0
    assistant_replay = 0
    system_updates = 0
    developer_blocks = 0
    message_sources = Counter()
    for event in events:
        kind = event.get("type")
        data = event.get("data") or {}
        if kind == "system/message":
            text = text_of_blocks((data.get("message") or {}).get("content") or data.get("content"))
            if text:
                if not system_texts:
                    system_texts.append(text)
                else:
                    system_updates += 1
        elif kind == "user/message":
            source = (data.get("source") or {}).get("kind")
            message_sources[f"user:{source}"] += 1
            user_sources.append(source)
            text = text_of_blocks(data.get("content") or (data.get("message") or {}).get("content"))
            if source == "codex-context" and "<environment_context>" in text:
                context_texts.append(text)
        elif kind == "developer/message":
            source = (data.get("source") or {}).get("kind")
            message_sources[f"developer:{source}"] += 1
            text = text_of_blocks((data.get("message") or {}).get("content") or data.get("content"))
            if text:
                developer_blocks += 1
        elif kind == "assistant/message":
            assistant_messages.append(data)
            message = data.get("message") or {}
            source = message.get("source") or {}
            if isinstance(source.get("replayState"), dict):
                assistant_replay += 1
            for block in message.get("content") or []:
                if isinstance(block, dict) and block.get("type") == "tool-call":
                    tool_calls.append(block.get("name"))
            for key in ("compaction", "hook", "subagent"):
                if key in json.dumps(source, ensure_ascii=False):
                    pass
        elif kind in ("tool/result", "tool/call"):
            if kind == "tool/result":
                tool_calls.append(None)
        if isinstance(kind, str):
            if kind.startswith("compaction/"):
                compaction_events += 1
            elif kind.startswith("hook/"):
                hook_events += 1
            elif kind.startswith("subagent/") or kind.startswith("agent-preset/"):
                if kind.startswith("subagent/"):
                    subagent_events += 1

    pinned = PINNED_INSTRUCTIONS_PATH.read_text(encoding="utf-8") if PINNED_INSTRUCTIONS_PATH.exists() else ""
    system_text = system_texts[0] if system_texts else ""
    system_matches = bool(pinned) and system_text.rstrip("\n") == pinned.rstrip("\n")
    system_contains = bool(pinned) and system_text.rstrip("\n").startswith(pinned.rstrip("\n"))
    context_present = any("<environment_context>" in text for text in context_texts)
    context_has_agents = any("# AGENTS.md instructions" in text for text in context_texts)

    expected_catalog = set(CODEX_CATALOG_NAMES)
    actual_names = [str(tool.get("name") or tool.get("type") or "") for tool in tools]
    actual_name_set = set(actual_names)
    actual_types = [str(tool.get("type") or "") for tool in tools]
    missing_catalog = sorted(expected_catalog - actual_name_set)
    extra_catalog = sorted(actual_name_set - expected_catalog)
    golden_names = [name for _, name in CODEX_GOLDEN_TOP_LEVEL]
    canonical_order_matches = actual_names == golden_names
    deferred_present = sorted(actual_name_set & set(CODEX_DEFERRED_NAMES))
    apply_patch_tool = next((tool for tool in tools if tool.get("name") == "apply_patch"), None)
    apply_patch_params = list(((apply_patch_tool or {}).get("parameters") or {}).get("properties", {}).keys()) if isinstance((apply_patch_tool or {}).get("parameters"), dict) else []
    tool_search_tool = next((tool for tool in tools if tool.get("name") == "tool_search"), None)
    web_search_tool = next((tool for tool in tools if tool.get("name") == "web_search"), None)
    has_developer_context = developer_blocks > 0 or any(
        any(marker in text for marker in ("<skills_instructions>", "<permissions instructions>", "<tools>"))
        for text in system_texts
    )
    # Check whether the session already had a prior assistant response to
    # replay (single-turn sessions cannot demonstrate reasoning replay yet).
    has_prior_assistant = bool(assistant_messages)

    findings: list[dict] = []
    def add(code: str, severity: str, message: str, evidence: dict | None = None):
        item = {"code": code, "severity": severity, "message": message}
        if evidence:
            item["evidence"] = evidence
        findings.append(item)

    if preset != "codex":
        add("preset", "fail", f"effective agent preset is {preset!r}, not 'codex'")
    if provider is None:
        add("provider", "fail", "no model provider recorded in session")
    elif provider != "codex-replica":
        add("provider-route", "fail",
            f"provider is {provider!r}, not codex-replica; the custom Codex Responses transport is bypassed")
    if model is None:
        add("model", "warn", "no model recorded in session")
    elif model != PINNED_MODEL:
        add("model-profile", "warn",
            f"model is {model!r}, while the replica targets the pinned gpt-5.5 profile")
    if not system_text:
        add("system-prompt", "fail", "system/message is missing")
    elif not system_matches:
        add("system-prompt", "fail", "system prompt does not match the pinned Codex gpt-5.5 instructions",
            {"actualChars": len(system_text), "expectedChars": len(pinned),
             "actualSha256": text_preview_hash(system_text), "expectedSha256": text_preview_hash(pinned),
             "containsPinnedPrompt": system_contains})
    if not context_present:
        add("context-environment", "fail", "codex-context environment_context message is missing")
    disallowed = sorted({str(source) for source in user_sources if source not in ALLOWED_USER_SOURCES})
    forbidden = [source for source in user_sources if source is not None and any(hint in str(source) for hint in FORBIDDEN_SOURCE_HINTS)]
    if disallowed or forbidden:
        add("host-injection", "fail", "disallowed DSH host user-message source(s) present",
            {"sources": disallowed or forbidden})
    if missing_catalog:
        add("tools-catalog", "fail", "Codex tool catalog entries missing", {"missing": missing_catalog})
    if extra_catalog:
        add("tools-catalog", "fail", "unexpected tools outside the Codex catalog", {"extra": extra_catalog})

    is_custom_transport = provider == "codex-replica"
    if is_custom_transport:
        # The custom Responses transport transforms the DSH canonical request;
        # the session log alone cannot prove the outgoing body. Record the
        # canonical state and require a transport capture for exact layout.
        add("transport-capture", "warn",
            "provider is codex-replica: exact outgoing request layout requires a transport capture audit",
            {"canonicalToolCount": len(tools), "canonicalToolOrder": actual_names})
    else:
        if not canonical_order_matches:
            add("tools-layout", "fail",
                "request-level tools are not the Codex top-level 7-tool layout in golden order",
                {"expected": [{"type": t, "name": n} for t, n in CODEX_GOLDEN_TOP_LEVEL],
                 "actualCount": len(tools), "actualToolNames": actual_names[:20]})
        if deferred_present:
            add("deferred-tools", "fail",
                "deferred namespace tools are exposed at request level instead of tool_search_output history",
                {"exposed": deferred_present})
        if apply_patch_tool is None:
            add("apply-patch", "fail", "apply_patch tool is missing")
        elif apply_patch_tool.get("type") != "custom" or apply_patch_tool.get("parameters"):
            add("apply-patch", "fail",
                "apply_patch is serialized as a function tool instead of Codex's custom freeform grammar",
                {"parameterKeys": apply_patch_params, "type": apply_patch_tool.get("type")})
        if tool_search_tool is not None and tool_search_tool.get("type") != "tool_search":
            add("tool-search", "fail",
                "tool_search is serialized as a function tool instead of Codex's hosted tool_search item")
        if web_search_tool is not None and web_search_tool.get("type") != "web_search":
            add("web-search", "fail",
                "web_search is serialized as a function tool instead of Codex's hosted web_search item")
        if not has_developer_context:
            add("developer-context", "fail",
                "permissions/skills/tools developer context is not present in the session request")

    if has_prior_assistant and assistant_replay == 0:
        add("reasoning-replay", "warn",
            "prior assistant messages carry no replayState; reasoning replay cannot be confirmed")
    elif has_prior_assistant:
        add("reasoning-replay", "info",
            "assistant replayState is present for prior response(s)", {"assistantMessages": len(assistant_messages), "withReplayState": assistant_replay})

    status = "non-compliant" if any(item["severity"] == "fail" for item in findings) else (
        "degraded" if any(item["severity"] == "warn" for item in findings) else "compliant"
    )
    mtime = path.stat().st_mtime if path.exists() else None
    return {
        "sessionPath": str(path),
        "sessionId": header.get("id") or path.parent.name,
        "cwd": header.get("cwd"),
        "effectivePreset": preset,
        "provider": provider,
        "model": model,
        "status": status,
        "observedAtUnixMs": int(time.time() * 1000),
        "sessionMtimeUnixMs": int(mtime * 1000) if mtime else None,
        "sessionMtimeAgeSeconds": round(time.time() - mtime, 1) if mtime else None,
        "eventCount": len(events),
        "systemPrompt": {
            "chars": len(system_text),
            "sha256": text_preview_hash(system_text) if system_text else None,
            "matchesPinnedPrompt": system_matches,
            "containsPinnedPrompt": system_contains,
            "updates": system_updates,
        },
        "context": {"environmentPresent": context_present, "agentsInstructionsPresent": context_has_agents},
        "tools": {
            "count": len(tools),
            "names": actual_names,
            "types": actual_types,
            "missingCatalog": missing_catalog,
            "extraCatalog": extra_catalog,
            "deferredExposed": deferred_present,
            "canonicalOrderMatchesGoldenTopLevel": canonical_order_matches,
        },
        "messages": {
            "sources": dict(message_sources),
            "assistantMessages": len(assistant_messages),
            "assistantWithReplayState": assistant_replay,
            "developerBlocks": developer_blocks,
            "toolCalls": len([name for name in tool_calls if name]),
            "toolResults": len([name for name in tool_calls if name is None]),
        },
        "features": {
            "compactionEvents": compaction_events,
            "hookEvents": hook_events,
            "subagentEvents": subagent_events,
        },
        "findings": findings,
    }


def discover_web_token() -> str | None:
    token = os.environ.get("DSH_WEB_TOKEN")
    if token:
        return token.strip()
    candidates = [
        pathlib.Path.home().parent / "ova" / "re-agent" / "dsh-web.url",
        pathlib.Path("/home/ova/re-agent/dsh-web.url"),
    ]
    for base in (pathlib.Path.home().parent / "ova" / "re-agent", pathlib.Path("/home/ova/re-agent")):
        if base.is_dir():
            candidates.extend(sorted(base.glob("dsh-web.log*"), key=lambda p: p.stat().st_mtime, reverse=True)[:4])
    for path in candidates:
        text = read_text_file(path)
        if not text:
            continue
        matches = re.findall(r"token=([A-Za-z0-9._-]+)", text)
        if matches:
            return matches[-1]
    return None


def check_preset_roster(api_url: str, token: str | None, timeout: float = 4.0) -> dict:
    if not token:
        return {"checked": False, "ok": None, "error": "no DSH web token available"}
    base = api_url.rstrip("/")
    try:
        login_request = urllib.request.Request(f"{base}/?token={token}", method="GET")
        opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor())
        with opener.open(login_request, timeout=timeout) as response:
            cookie = response.headers.get("Set-Cookie")
            response.read(0)
        # The cookie jar handles redirects/cookies for the API call.
        payload = json.dumps({
            "type": "client-request",
            "rpcId": f"monitor-{int(time.time() * 1000)}",
            "method": "agentPresets/list",
            "payload": {"args": {}},
        }).encode("utf-8")
        api_request = urllib.request.Request(
            f"{base}/api/agentPresets/list",
            data=payload,
            headers={"content-type": "application/json"},
            method="POST",
        )
        with opener.open(api_request, timeout=timeout) as response:
            body = json.loads(response.read().decode("utf-8"))
        value = (body.get("result") or {}).get("value") or {}
        presets = value.get("presets") or []
        codex = next((preset for preset in presets if preset.get("id") == "codex"), None)
        if codex is None:
            return {"checked": True, "ok": False, "error": "codex preset is not registered"}
        if codex.get("broken"):
            return {"checked": True, "ok": False, "error": f"codex preset is broken: {codex['broken']}"}
        return {"checked": True, "ok": True, "name": codex.get("name"), "order": codex.get("order")}
    except Exception as error:  # noqa: BLE001 - monitoring must not crash on transient API errors
        return {"checked": False, "ok": None, "error": str(error)}


def build_report(args) -> dict:
    now = time.time()
    if args.session:
        paths = [find_session(args.session, pathlib.Path(args.sessions_dir))]
    else:
        paths = sorted(session_files(pathlib.Path(args.sessions_dir)), key=lambda p: p.stat().st_mtime, reverse=True)
        if not args.all:
            cutoff = now - args.since_minutes * 60
            paths = [path for path in paths if path.stat().st_mtime >= cutoff]
        if args.limit:
            paths = paths[: args.limit]
    sessions = []
    for path in paths:
        try:
            result = analyze_session(path)
        except SystemExit:
            raise
        except Exception as error:  # noqa: BLE001
            sessions.append({
                "sessionPath": str(path), "status": "error",
                "findings": [{"code": "monitor-error", "severity": "fail", "message": str(error)}],
            })
            continue
        if not args.all and not args.session and result.get("effectivePreset") != "codex":
            continue
        sessions.append(result)

    preset_health = {"checked": False, "ok": None, "error": "not checked"}
    if args.check_presets:
        token = args.token or discover_web_token()
        preset_health = check_preset_roster(args.api_url, token)

    summary = {
        "sessions": len(sessions),
        "compliant": sum(1 for session in sessions if session.get("status") == "compliant"),
        "degraded": sum(1 for session in sessions if session.get("status") == "degraded"),
        "nonCompliant": sum(1 for session in sessions if session.get("status") == "non-compliant"),
        "errors": sum(1 for session in sessions if session.get("status") == "error"),
        "failingCodes": sorted({item["code"] for session in sessions for item in session.get("findings", []) if item.get("severity") == "fail"}),
        "warningCodes": sorted({item["code"] for session in sessions for item in session.get("findings", []) if item.get("severity") == "warn"}),
        "presetHealth": preset_health,
    }
    report = {
        "tool": "codex-monitor",
        "version": 1,
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "generatedAtUnixMs": int(now * 1000),
        "pinnedModel": PINNED_MODEL,
        "checkPresets": bool(args.check_presets),
        "sessions": sessions,
        "summary": summary,
        "ok": summary["nonCompliant"] == 0 and summary["errors"] == 0 and preset_health.get("ok") is not False,
    }
    return report


def atomic_write(path: pathlib.Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        os.chmod(path.parent, 0o700)
    except OSError:
        pass
    temp = path.with_name(path.name + f".tmp.{os.getpid()}")
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
        os.replace(temp, path)
    finally:
        try:
            if temp.exists():
                temp.unlink()
        except OSError:
            pass


def append_jsonl(path: pathlib.Path, value: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        os.chmod(path.parent, 0o700)
    except OSError:
        pass
    try:
        if path.exists() and path.stat().st_size >= 32 * 1024 * 1024:
            rotated = path.with_name(path.name + ".1")
            os.replace(path, rotated)
            os.chmod(rotated, 0o600)
    except OSError:
        pass
    flags = os.O_WRONLY | os.O_CREAT | os.O_APPEND
    fd = os.open(path, flags, 0o600)
    with os.fdopen(fd, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(value, ensure_ascii=False) + "\n")


def print_human(report: dict) -> None:
    summary = report["summary"]
    print(f"codex-monitor {report['generatedAt']} sessions={summary['sessions']} "
          f"compliant={summary['compliant']} degraded={summary['degraded']} "
          f"non-compliant={summary['nonCompliant']} errors={summary['errors']}")
    health = summary.get("presetHealth") or {}
    if health.get("checked"):
        print(f"preset codex: {'ok' if health.get('ok') else 'BROKEN'} {health.get('error', '')}".rstrip())
    for session in report["sessions"]:
        print(f"- {session.get('sessionId')} preset={session.get('effectivePreset')} "
              f"provider={session.get('provider')} model={session.get('model')} "
              f"status={session.get('status')} age={session.get('sessionMtimeAgeSeconds')}s")
        for finding in session.get("findings", []):
            if finding.get("severity") in ("fail", "warn", "error"):
                print(f"  [{finding['severity']}] {finding['code']}: {finding['message']}")
    if summary.get("failingCodes"):
        print("failing codes: " + ", ".join(summary["failingCodes"]))
    if summary.get("warningCodes"):
        print("warning codes: " + ", ".join(summary["warningCodes"]))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--session", help="audit one session id or path")
    parser.add_argument("--sessions-dir", default=str(SESSIONS_DIR))
    parser.add_argument("--since-minutes", type=float, default=180)
    parser.add_argument("--limit", type=int, default=50)
    parser.add_argument("--all", action="store_true", help="include all sessions, not only recent codex ones")
    parser.add_argument("--check-presets", action="store_true", help="also query local DSH API for codex preset health")
    parser.add_argument("--api-url", default=os.environ.get("DSH_WEB_API_URL", "http://127.0.0.1:3080"))
    parser.add_argument("--token", help="DSH web auth token (default: discover from local logs/url)")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--strict", action="store_true", help="exit 1 when non-compliant, error, or preset broken")
    parser.add_argument("--watch", action="store_true")
    parser.add_argument("--interval", type=float, default=30)
    parser.add_argument("--report", help="atomically write the latest JSON report")
    parser.add_argument("--log", help="append each cycle's JSON report to a JSONL file")
    args = parser.parse_args()

    def cycle() -> int:
        report = build_report(args)
        if args.report:
            atomic_write(pathlib.Path(args.report), json.dumps(report, indent=2, ensure_ascii=False) + "\n")
        if args.log:
            append_jsonl(pathlib.Path(args.log), report)
        if args.json:
            print(json.dumps(report, indent=2, ensure_ascii=False))
        else:
            print_human(report)
        if args.strict and not report["ok"]:
            return 1
        return 0

    if not args.watch:
        return cycle()

    try:
        while True:
            try:
                cycle()
            except Exception as error:  # noqa: BLE001 - keep the daemon alive and report
                print(f"codex-monitor cycle error: {error}", file=sys.stderr)
            sys.stdout.flush()
            time.sleep(max(1.0, args.interval))
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
