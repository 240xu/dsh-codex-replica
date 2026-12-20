#!/usr/bin/env python3
"""Monitor live Codex-preset DSH sessions against the pinned Codex environment.

The monitor is read-only for DSH: it uses the local DSH session API when a web
token is available to select current `codex`-preset sessions, streams their
durable session logs, and optionally queries `agentPresets/list` for preset
health. Reports contain hashes, lengths, tool names, counts, and findings only
(no full user or model prompt text). State files are 0600 inside a 0700 dir.

Exit codes: 0 in normal mode; with --strict, 1 when any session has a fail
finding, an audit error occurs, or the codex preset is missing/broken.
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
ANALYZER_VERSION = 2
DSH_HOME = pathlib.Path(os.environ.get("DSH_HOME") or (pathlib.Path.home() / ".dsh"))
SESSIONS_DIR = DSH_HOME / "sessions"
STATE_DIR = DSH_HOME / "state" / "codex-replica"

# Codex gpt-5.5 default first request (deferTools enabled): top-level tools in
# golden order and their wire types.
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
    "apply_patch", "close_agent", "create_goal", "exec_command", "get_goal",
    "list_agent_models", "request_user_input", "resume_agent", "send_input",
    "spawn_agent", "tool_search", "update_goal", "view_image", "wait_agent",
    "web_search", "write_stdin",
]
CODEX_DEFERRED_NAMES = [
    "close_agent", "create_goal", "get_goal", "request_user_input",
    "resume_agent", "send_input", "spawn_agent", "update_goal", "wait_agent",
]
RLITE_ONLY_NAMES = [
    "exec", "wait", "sleep", "request_user_input_async",
    "send_message_to_user_async", "followup_task", "interrupt_agent",
    "list_agents", "send_message",
]
MODEL_PROFILES_PATH = ROOT / "assets" / "model-profiles.json"
GPT6_ASSETS_DIR = ROOT / "assets" / "gpt-6"
try:
    _profile_doc = json.loads(MODEL_PROFILES_PATH.read_text(encoding="utf-8"))
    MODEL_PROFILES = _profile_doc.get("models") if isinstance(_profile_doc.get("models"), dict) else {}
except (OSError, json.JSONDecodeError):
    MODEL_PROFILES = {}
CUSTOM_TRANSPORT_PROVIDERS = {"codex-replica", "codex-replica-subscription"}
ALLOWED_USER_SOURCES = {
    None, "user", "codex-context", "codex-mode", "codex-review", "codex-hook",
    "codex-goal-budget", "codex-goal-objective", "codex-hook-prompt", "goal",
    "tool-goal", "agent-message", "subagent-settled", "compact-checkpoint",
    "codex-skills",
}
MCP_RESOURCE_TOOL_NAMES = {
    "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource",
}
SKILLS_TOOL_NAMES = {"skills__list", "skills__read"}
FORBIDDEN_SOURCE_HINTS = (
    "runtime-context", "repeat-tool-reminder", "repeat-reminder", "timeline",
    "subagent-identity", "host-context", "environment-injection",
)
CONTEXT_MARKER = "<environment_context>"
AGENTS_MARKER = "# AGENTS.md instructions"


def is_dynamic_codex_tool(name: str) -> bool:
    return (
        name.startswith("mcp__")
        or name in MCP_RESOURCE_TOOL_NAMES
        or name in SKILLS_TOOL_NAMES
    )


def read_text_file(path: pathlib.Path) -> str | None:
    try:
        if path.suffix == ".gz":
            return gzip.decompress(path.read_bytes()).decode("utf-8", "replace")
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None


def iter_events(path: pathlib.Path):
    """Yield JSON event objects while streaming the session log."""
    if path.is_dir():
        for name in ("session.v4.jsonl.zstd", "session.v4.jsonl", "session.jsonl"):
            candidate = path / name
            if candidate.exists():
                path = candidate
                break
    if path.suffix == ".zstd":
        try:
            proc = subprocess.Popen(
                ["zstdcat", str(path)],
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
            )
        except OSError as error:
            raise RuntimeError(f"unable to start zstdcat for {path}: {error}") from error
        stream = proc.stdout
        handle = None
    else:
        proc = None
        handle = open(path, encoding="utf-8", errors="replace")
        stream = handle
    try:
        for line in stream:
            if not line.strip():
                continue
            try:
                value = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(value, dict):
                yield value
    finally:
        try:
            if handle is not None:
                handle.close()
        finally:
            if proc is not None:
                try:
                    proc.stdout.close()
                except OSError:
                    pass
                try:
                    proc.terminate()
                    proc.wait(timeout=2)
                except Exception:  # noqa: BLE001
                    proc.kill()


def session_files(sessions_dir: pathlib.Path) -> list[pathlib.Path]:
    files: list[pathlib.Path] = []
    for pattern in ("**/session.v4.jsonl.zstd", "**/session.v4.jsonl", "**/session.jsonl"):
        files.extend(sessions_dir.glob(pattern))
    by_dir = {}
    for path in files:
        by_dir.setdefault(str(path.parent), path)
    return list(by_dir.values())


def find_session(value: str, sessions_dir: pathlib.Path) -> pathlib.Path:
    candidate = pathlib.Path(value)
    if candidate.exists():
        return candidate
    for path in session_files(sessions_dir):
        if path.parent.name == value or path.parent.name.endswith(value) or value in path.parent.name:
            return path
    raise SystemExit(f"session not found (session.v4.jsonl.zstd/.jsonl): {value}")


def text_of_blocks(blocks) -> str:
    if isinstance(blocks, str):
        return blocks
    if not isinstance(blocks, list):
        return ""
    return "".join(part.get("text", "") for part in blocks if isinstance(part, dict) and part.get("type") == "text")


def text_hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def analyze_session(path: pathlib.Path) -> dict:
    """Single-pass, streaming audit of one durable DSH session."""
    header: dict = {}
    preset = None
    system_text = ""
    system_updates = 0
    system_message_seen = False
    context_present = False
    context_agents_present = False
    user_sources: list = []
    message_sources: Counter = Counter()
    assistant_messages = 0
    assistant_replay = 0
    assistant_text_blocks = 0
    tool_call_blocks = 0
    tool_result_events = 0
    developer_blocks = 0
    developer_context_seen = False
    compaction_events = 0
    hook_events = 0
    subagent_events = 0
    provider = None
    model = None
    latest_tools: list = []
    latest_header = None
    event_count = 0

    for event in iter_events(path):
        event_count += 1
        kind = event.get("type")
        data = event.get("data") if isinstance(event.get("data"), dict) else {}
        if kind == "session" and not header:
            header = data if isinstance(data.get("id"), str) else event
            preset = header.get("agentPreset") if isinstance(header.get("agentPreset"), str) else preset
            continue
        if kind == "agent-preset/selected":
            value = data.get("agentPreset")
            if isinstance(value, str):
                preset = value
            continue
        if kind == "model/selection":
            if isinstance(data.get("provider"), str):
                provider = data["provider"]
            if isinstance(data.get("model"), str):
                model = data["model"]
            continue
        if kind == "system/message":
            if not system_message_seen:
                message = data.get("message") if isinstance(data.get("message"), dict) else {}
                text = text_of_blocks(message.get("content") if message else data.get("content"))
                system_text = text
                system_message_seen = bool(text)
            else:
                system_updates += 1
            continue
        if kind == "user/message":
            source = (data.get("source") or {}).get("kind") if isinstance(data.get("source"), dict) else None
            user_sources.append(source)
            message_sources[f"user:{source}"] += 1
            if source == "codex-context":
                content = data.get("content") or (data.get("message") or {}).get("content")
                blocks = content if isinstance(content, list) else [content] if isinstance(content, str) else []
                for block in blocks:
                    text = block if isinstance(block, str) else (block.get("text", "") if isinstance(block, dict) and block.get("type") == "text" else "")
                    if CONTEXT_MARKER in text:
                        context_present = True
                    if AGENTS_MARKER in text:
                        context_agents_present = True
            continue
        if kind == "developer/message":
            source = (data.get("source") or {}).get("kind") if isinstance(data.get("source"), dict) else None
            message_sources[f"developer:{source}"] += 1
            blocks = (data.get("message") or {}).get("content") or data.get("content")
            if isinstance(blocks, list) and blocks:
                developer_blocks += 1
            for block in blocks if isinstance(blocks, list) else []:
                text = block.get("text", "") if isinstance(block, dict) and block.get("type") == "text" else ""
                if any(marker in text for marker in ("<skills_instructions>", "<permissions instructions>", "<tools>")):
                    developer_context_seen = True
            continue
        if kind == "assistant/message":
            assistant_messages += 1
            message = data.get("message") if isinstance(data.get("message"), dict) else {}
            source = message.get("source") if isinstance(message.get("source"), dict) else {}
            if isinstance(source.get("replayState"), dict):
                assistant_replay += 1
            for block in message.get("content") or []:
                if not isinstance(block, dict):
                    continue
                if block.get("type") in ("tool-call", "tool_call"):
                    tool_call_blocks += 1
                elif block.get("type") == "text":
                    assistant_text_blocks += 1
            continue
        if kind == "tool/result":
            tool_result_events += 1
            continue
        if kind == "request/header":
            candidate = data.get("header") if isinstance(data.get("header"), dict) else data
            if isinstance(candidate, dict):
                latest_header = candidate
                config = candidate.get("config") if isinstance(candidate.get("config"), dict) else {}
                if isinstance(config.get("provider"), str):
                    provider = config["provider"]
                if isinstance(config.get("model"), str):
                    model = config["model"]
                latest_tools = [tool for tool in (candidate.get("tools") or []) if isinstance(tool, dict)]
            continue
        if isinstance(kind, str):
            if kind.startswith("compaction/"):
                compaction_events += 1
            elif kind.startswith("hook/"):
                hook_events += 1
            elif kind.startswith("subagent/"):
                subagent_events += 1

    pinned = PINNED_INSTRUCTIONS_PATH.read_text(encoding="utf-8") if PINNED_INSTRUCTIONS_PATH.exists() else ""
    model_profile = MODEL_PROFILES.get(model) if isinstance(model, str) else None
    is_rlite_model = bool(model_profile and model_profile.get("useResponsesLite"))
    model_instructions_path = GPT6_ASSETS_DIR / str(model) / "instructions.md" if is_rlite_model and isinstance(model, str) else None
    model_instructions = ""
    if model_instructions_path is not None and model_instructions_path.exists():
        try:
            model_instructions = model_instructions_path.read_text(encoding="utf-8")
        except OSError:
            model_instructions = ""
    expected_instructions = model_instructions or pinned
    system_matches_pinned = bool(pinned) and system_text.rstrip("\n") == pinned.rstrip("\n")
    system_matches_model = bool(expected_instructions) and system_text.rstrip("\n") == expected_instructions.rstrip("\n")
    system_matches = system_matches_model or (is_rlite_model and system_matches_pinned)
    system_contains = bool(expected_instructions) and system_text.rstrip("\n").startswith(expected_instructions.rstrip("\n"))
    padded_system = system_text.rstrip("\n")
    system_has_developer_markers = any(marker in padded_system for marker in ("<skills_instructions>", "<permissions instructions>", "<tools>"))
    has_developer_context = developer_blocks > 0 or developer_context_seen or system_has_developer_markers

    is_custom_transport = provider in CUSTOM_TRANSPORT_PROVIDERS
    expected_catalog = set(CODEX_CATALOG_NAMES)
    if is_rlite_model:
        expected_catalog |= set(RLITE_ONLY_NAMES)
    actual_names = [str(tool.get("name") or tool.get("type") or "") for tool in latest_tools]
    actual_name_set = set(actual_names)
    actual_types = [str(tool.get("type") or "") for tool in latest_tools]
    dynamic_catalog = sorted(name for name in actual_name_set if is_dynamic_codex_tool(name)) if is_custom_transport else []
    missing_catalog = sorted(expected_catalog - actual_name_set)
    extra_catalog = sorted(actual_name_set - expected_catalog - set(dynamic_catalog))
    golden_names = [name for _, name in CODEX_GOLDEN_TOP_LEVEL]
    canonical_order_matches = actual_names == golden_names
    deferred_present = sorted(actual_name_set & set(CODEX_DEFERRED_NAMES))
    apply_patch_tool = next((tool for tool in latest_tools if tool.get("name") == "apply_patch"), None)
    apply_patch_params = []
    if isinstance((apply_patch_tool or {}).get("parameters"), dict):
        apply_patch_params = list(((apply_patch_tool or {}).get("parameters") or {}).get("properties", {}).keys())
    tool_search_tool = next((tool for tool in latest_tools if tool.get("name") == "tool_search"), None)
    web_search_tool = next((tool for tool in latest_tools if tool.get("name") == "web_search"), None)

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
    elif provider not in CUSTOM_TRANSPORT_PROVIDERS:
        add("provider-route", "fail",
            f"provider is {provider!r}, not a codex-replica transport route; the custom Codex Responses transport is bypassed")
    if model is None:
        add("model", "warn", "no model recorded in session")
    elif model == PINNED_MODEL:
        pass
    elif model_profile is not None:
        add("model-profile", "info" if is_rlite_model else "warn",
            f"model is {model!r}, an official Codex profile ({'Responses Lite' if is_rlite_model else 'classic'})")
    else:
        add("model-profile", "warn",
            f"model is {model!r}, not present in assets/model-profiles.json (unknown profile)")
    if not system_text:
        add("system-prompt", "fail", "system/message is missing")
    elif not system_matches:
        add("system-prompt", "fail", "system prompt does not match the pinned Codex instructions",
            {"actualChars": len(system_text), "expectedChars": len(expected_instructions),
             "actualSha256": text_hash(system_text), "expectedSha256": text_hash(expected_instructions),
             "containsPinnedPrompt": system_contains, "model": model, "responsesLite": is_rlite_model})
    if not context_present:
        add("context-environment", "fail", "codex-context environment_context message is missing")
    disallowed = sorted({str(source) for source in user_sources if source not in ALLOWED_USER_SOURCES})
    forbidden = [source for source in user_sources if source is not None and any(hint in str(source) for hint in FORBIDDEN_SOURCE_HINTS)]
    if disallowed or forbidden:
        if is_custom_transport:
            add("host-injection", "warn",
                "DSH host source(s) present in session log; codex-replica transport filters them before dispatch",
                {"sources": disallowed or forbidden})
        else:
            add("host-injection", "fail", "disallowed DSH host user-message source(s) present",
                {"sources": disallowed or forbidden})
    if missing_catalog:
        add("tools-catalog", "fail", "Codex tool catalog entries missing", {"missing": missing_catalog})
    if extra_catalog:
        add("tools-catalog", "fail", "unexpected tools outside the Codex catalog", {"extra": extra_catalog})

    if is_custom_transport:
        add("transport-capture", "warn",
            f"provider is {provider}: exact outgoing request layout requires a transport capture audit",
            {"canonicalToolCount": len(latest_tools), "canonicalToolOrder": actual_names,
             **({"dynamicCatalog": dynamic_catalog} if dynamic_catalog else {})})
    else:
        if not canonical_order_matches:
            add("tools-layout", "fail",
                "request-level tools are not the Codex top-level 7-tool layout in golden order",
                {"expected": [{"type": t, "name": n} for t, n in CODEX_GOLDEN_TOP_LEVEL],
                 "actualCount": len(latest_tools), "actualToolNames": actual_names[:20]})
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

    if assistant_messages > 0 and assistant_replay == 0:
        add("reasoning-replay", "warn",
            "prior assistant messages carry no replayState; reasoning replay cannot be confirmed")
    elif assistant_messages > 0:
        add("reasoning-replay", "info",
            "assistant replayState is present for prior response(s)",
            {"assistantMessages": assistant_messages, "withReplayState": assistant_replay})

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
        "eventCount": event_count,
        "systemPrompt": {
            "chars": len(system_text),
            "sha256": text_hash(system_text) if system_text else None,
            "matchesPinnedPrompt": system_matches,
            "matchesModelInstructions": system_matches_model,
            "containsPinnedPrompt": system_contains,
            "updates": system_updates,
        },
        "context": {"environmentPresent": context_present, "agentsInstructionsPresent": context_agents_present},
        "tools": {
            "count": len(latest_tools),
            "names": actual_names,
            "types": actual_types,
            "missingCatalog": missing_catalog,
            "extraCatalog": extra_catalog,
            "dynamicCatalog": dynamic_catalog,
            "deferredExposed": deferred_present,
            "canonicalOrderMatchesGoldenTopLevel": canonical_order_matches,
        },
        "messages": {
            "sources": dict(message_sources),
            "assistantMessages": assistant_messages,
            "assistantWithReplayState": assistant_replay,
            "assistantTextBlocks": assistant_text_blocks,
            "developerBlocks": developer_blocks,
            "toolCalls": tool_call_blocks,
            "toolResults": tool_result_events,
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
    bases = [pathlib.Path.home().parent / "ova" / "re-agent", pathlib.Path("/home/ova/re-agent")]
    candidates: list[pathlib.Path] = []
    for base in bases:
        if not base.is_dir():
            continue
        url_file = base / "dsh-web.url"
        candidates.append(url_file)
        try:
            candidates.extend(sorted(base.glob("dsh-web.log*"), key=lambda p: p.stat().st_mtime, reverse=True)[:4])
        except OSError:
            pass
    for path in candidates:
        text = read_text_file(path)
        if not text:
            continue
        matches = re.findall(r"token=([A-Za-z0-9._-]+)", text)
        if matches:
            return matches[-1]
    return None


class DshApi:
    """Minimal cookie-authenticated client for local DSH gateway RPCs."""

    def __init__(self, api_url: str, token: str | None, timeout: float = 4.0):
        self.base = api_url.rstrip("/")
        self.token = token
        self.timeout = timeout
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor())
        self.logged_in = False

    def _login(self) -> None:
        if not self.token:
            raise RuntimeError("no DSH web token available")
        request = urllib.request.Request(f"{self.base}/?token={self.token}", method="GET")
        with self.opener.open(request, timeout=self.timeout) as response:
            response.read(1)
        self.logged_in = True

    def call(self, method: str, args: dict | None = None):
        if not self.token:
            raise RuntimeError("no DSH web token available")
        if not self.logged_in:
            self._login()
        payload = json.dumps({
            "type": "client-request",
            "rpcId": f"monitor-{int(time.time() * 1000)}",
            "method": method,
            "payload": {"args": args or {}},
        }).encode("utf-8")
        request = urllib.request.Request(
            f"{self.base}/api/{method}",
            data=payload,
            headers={"content-type": "application/json"},
            method="POST",
        )
        with self.opener.open(request, timeout=self.timeout) as response:
            body = json.loads(response.read().decode("utf-8"))
        result = body.get("result") or {}
        if not result.get("ok"):
            error = result.get("error") or {}
            raise RuntimeError(error.get("message") or "DSH API returned an error")
        return result.get("value")


def check_preset_roster(client: DshApi | None) -> dict:
    if client is None:
        return {"checked": False, "ok": None, "error": "no DSH web token available"}
    try:
        value = client.call("agentPresets/list") or {}
        presets = value.get("presets") or []
        codex = next((preset for preset in presets if preset.get("id") == "codex"), None)
        if codex is None:
            return {"checked": True, "ok": False, "error": "codex preset is not registered"}
        if codex.get("broken"):
            return {"checked": True, "ok": False, "error": f"codex preset is broken: {codex['broken']}"}
        return {"checked": True, "ok": True, "name": codex.get("name"), "order": codex.get("order")}
    except Exception as error:  # noqa: BLE001 - monitor must survive transient API failures
        return {"checked": False, "ok": None, "error": str(error)}


def api_codex_sessions(client: DshApi, sessions_dir: pathlib.Path, since_minutes: float,
                       all_flag: bool, limit: int) -> list[pathlib.Path]:
    value = client.call("session/list", {"_request": {}}) or {}
    items = value.get("items") or []
    by_id = {}
    for path in session_files(sessions_dir):
        by_id[path.parent.name] = path
    now = time.time()
    cutoff_ms = (now - since_minutes * 60) * 1000
    selected: list[tuple[int, pathlib.Path]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        session_id = item.get("sessionId")
        if not isinstance(session_id, str):
            continue
        projections = item.get("projections") if isinstance(item.get("projections"), dict) else {}
        values = projections.get("values") if isinstance(projections.get("values"), dict) else {}
        if values.get("agentPreset") != "codex":
            continue
        if item.get("blank"):
            continue
        updated_at = item.get("updatedAt") if isinstance(item.get("updatedAt"), (int, float)) else 0
        if not all_flag and updated_at < cutoff_ms:
            continue
        path = by_id.get(session_id)
        if path is None:
            continue
        selected.append((int(updated_at), path))
    selected.sort(key=lambda pair: pair[0], reverse=True)
    paths = [path for _, path in selected]
    return paths[:limit] if limit else paths


def load_cache(path: pathlib.Path) -> dict:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def cached_analysis(path: pathlib.Path, cache: dict) -> tuple[dict, bool]:
    stat = path.stat()
    key = str(path)
    entry = cache.get(key)
    if (isinstance(entry, dict) and entry.get("version") == ANALYZER_VERSION
            and entry.get("mtimeNs") == stat.st_mtime_ns and entry.get("size") == stat.st_size):
        result = json.loads(json.dumps(entry.get("result") or {}))
        now = time.time()
        result["observedAtUnixMs"] = int(now * 1000)
        result["sessionMtimeUnixMs"] = int(stat.st_mtime * 1000)
        result["sessionMtimeAgeSeconds"] = round(now - stat.st_mtime, 1)
        return result, False
    result = analyze_session(path)
    cache[key] = {"version": ANALYZER_VERSION, "mtimeNs": stat.st_mtime_ns, "size": stat.st_size, "result": result}
    return result, True


def build_report(args, client: DshApi | None, cache: dict) -> tuple[dict, bool]:
    now = time.time()
    api_used = False
    paths: list[pathlib.Path] = []
    if args.session:
        paths = [find_session(args.session, pathlib.Path(args.sessions_dir))]
    elif client is not None:
        try:
            paths = api_codex_sessions(client, pathlib.Path(args.sessions_dir), args.since_minutes, args.all, args.limit)
            api_used = True
        except Exception as error:  # noqa: BLE001 - fall back to log scan
            print(f"codex-monitor: session API unavailable, falling back to log scan: {error}", file=sys.stderr)
    if not api_used and not args.session:
        paths = sorted(session_files(pathlib.Path(args.sessions_dir)), key=lambda p: p.stat().st_mtime, reverse=True)
        if not args.all:
            cutoff = now - args.since_minutes * 60
            paths = [path for path in paths if path.stat().st_mtime >= cutoff]
        if args.limit:
            paths = paths[: args.limit]

    sessions = []
    cache_dirty = False
    for path in paths:
        try:
            result, changed = cached_analysis(path, cache)
            cache_dirty = cache_dirty or changed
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
        preset_health = check_preset_roster(client)

    summary = {
        "sessions": len(sessions),
        "compliant": sum(1 for session in sessions if session.get("status") == "compliant"),
        "degraded": sum(1 for session in sessions if session.get("status") == "degraded"),
        "nonCompliant": sum(1 for session in sessions if session.get("status") == "non-compliant"),
        "errors": sum(1 for session in sessions if session.get("status") == "error"),
        "failingCodes": sorted({item["code"] for session in sessions for item in session.get("findings", []) if item.get("severity") == "fail"}),
        "warningCodes": sorted({item["code"] for session in sessions for item in session.get("findings", []) if item.get("severity") == "warn"}),
        "presetHealth": preset_health,
        "selection": "api" if api_used else ("explicit" if args.session else "log-scan"),
        "apiSessionFileLimit": bool(args.limit),
    }
    report = {
        "tool": "codex-monitor",
        "version": 2,
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "generatedAtUnixMs": int(now * 1000),
        "pinnedModel": PINNED_MODEL,
        "checkPresets": bool(args.check_presets),
        "sessions": sessions,
        "summary": summary,
        "ok": summary["nonCompliant"] == 0 and summary["errors"] == 0 and preset_health.get("ok") is not False,
    }
    return report, cache_dirty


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
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    with os.fdopen(fd, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(value, ensure_ascii=False) + "\n")


def print_human(report: dict) -> None:
    summary = report["summary"]
    print(f"codex-monitor {report['generatedAt']} sessions={summary['sessions']} "
          f"compliant={summary['compliant']} degraded={summary['degraded']} "
          f"non-compliant={summary['nonCompliant']} errors={summary['errors']} "
          f"selection={summary.get('selection')}")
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
    parser.add_argument("--no-api", action="store_true", help="skip DSH session/preset API and scan session logs")
    parser.add_argument("--api-url", default=os.environ.get("DSH_WEB_API_URL", "http://127.0.0.1:3080"))
    parser.add_argument("--token", help="DSH web auth token (default: discover from local logs/url)")
    parser.add_argument("--cache", help="analysis cache JSON (default: state dir monitor-cache.json)")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--strict", action="store_true", help="exit 1 when non-compliant, error, or preset broken")
    parser.add_argument("--watch", action="store_true")
    parser.add_argument("--interval", type=float, default=30)
    parser.add_argument("--report", help="atomically write the latest JSON report")
    parser.add_argument("--log", help="append each cycle's JSON report to a JSONL file")
    args = parser.parse_args()

    cache_path = pathlib.Path(args.cache) if args.cache else STATE_DIR / "monitor-cache.json"
    try:
        cache = load_cache(cache_path)
    except Exception:  # noqa: BLE001
        cache = {}

    def cycle() -> int:
        client = None
        if not args.no_api:
            token = args.token or discover_web_token()
            if token:
                client = DshApi(args.api_url, token)
        report, cache_dirty = build_report(args, client, cache)
        if cache_dirty:
            try:
                atomic_write(cache_path, json.dumps(cache, ensure_ascii=False) + "\n")
            except Exception as error:  # noqa: BLE001
                print(f"codex-monitor: cache write failed: {error}", file=sys.stderr)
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
            except Exception as error:  # noqa: BLE001 - keep watching and report
                print(f"codex-monitor cycle error: {error}", file=sys.stderr)
            sys.stdout.flush()
            time.sleep(max(1.0, args.interval))
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
