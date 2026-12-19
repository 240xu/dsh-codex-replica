#!/usr/bin/env python3
"""Compare a Codex golden Responses request with a DSH codex-replica capture.

Defaults point inside the repository so the check is reproducible without /tmp
state. --strict exits non-zero when a model-visible difference other than the
documented known differences is found.
"""

from __future__ import annotations

import argparse
import difflib
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
DEFAULT_GOLDEN = ROOT / "docs/evidence/codex-golden-samehome-requests.jsonl"
DEFAULT_DSH = ROOT / "captures/codesdk-requests.jsonl"


def first_body(path: pathlib.Path) -> dict:
    with path.open(encoding="utf-8") as handle:
        for line in handle:
            if not line.strip():
                continue
            record = json.loads(line)
            if isinstance(record, dict) and "body" in record:
                return record["body"]
            return record
    raise SystemExit(f"no request found in {path}")


def tool_name(tool: dict) -> str:
    if tool.get("name"):
        return str(tool["name"])
    if tool.get("type") == "tool_search":
        return "tool_search"
    return str(tool.get("type") or "")


def tool_type(tool: dict) -> str:
    return str(tool.get("type") or "")


def normalize_tool_for_compare(tool: dict) -> dict:
    normalized = dict(tool)
    # Codex golden carries hosted tool_search as {type:"tool_search"}, while the
    # replica's compat surface exposes it as a function tool. Compare the
    # shared definition fields and record the type as a known difference.
    if tool_name(tool) == "tool_search":
        normalized["type"] = "tool_search"
    return normalized


def blocks_by_prefix(content: list[dict]) -> dict[str, str]:
    out: dict[str, str] = {}
    for part in content:
        text = part.get("text", "") if isinstance(part, dict) else ""
        if text.startswith("<skills_instructions>"):
            out["skills"] = text
        elif text.startswith("<permissions instructions>"):
            out["permissions"] = text
        elif text.startswith("<tools>"):
            out["tools_context"] = text
    return out


def environment_text(items: list[dict]) -> str:
    for item in items:
        if item.get("role") != "user":
            continue
        for part in item.get("content", []):
            text = part.get("text", "") if isinstance(part, dict) else ""
            if text.startswith("<environment_context>"):
                return text
    return ""


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--golden", default=str(DEFAULT_GOLDEN))
    parser.add_argument("--dsh", default=str(DEFAULT_DSH))
    parser.add_argument("--json", action="store_true", help="emit a machine-readable report")
    parser.add_argument("--strict", action="store_true", help="exit non-zero on non-known differences")
    args = parser.parse_args()

    golden = first_body(pathlib.Path(args.golden))
    dsh = first_body(pathlib.Path(args.dsh))

    g_input = golden.get("input", [])
    d_input = dsh.get("input", [])
    report: dict = {"knownDifferences": [], "differences": []}

    fields = {}
    for key in ("model", "stream", "store", "tool_choice", "parallel_tool_calls",
                "reasoning", "include", "text", "max_output_tokens"):
        gv = golden.get(key)
        dv = dsh.get(key)
        equal = gv == dv
        fields[key] = {"golden": gv, "dsh": dv, "equal": equal}
        if not equal and key != "model":
            report["differences"].append(f"request field {key} differs")
    report["fields"] = fields
    if golden.get("model") != dsh.get("model"):
        report["knownDifferences"].append("model name differs (WorkBuddy route model vs gpt-5.5 golden)")

    gt = g_input[0].get("content", [{}])[0].get("text", "") if g_input else ""
    dt = d_input[0].get("content", [{}])[0].get("text", "") if d_input else ""
    report["baseInstructionsExact"] = gt == dt
    if gt != dt:
        report["differences"].append("base instructions differ")
    report["baseInstructionsDiff"] = list(difflib.unified_diff(gt.splitlines(), dt.splitlines(), lineterm=""))[:40]

    gblocks = blocks_by_prefix(g_input[1].get("content", []) if len(g_input) > 1 else [])
    dblocks = blocks_by_prefix(d_input[1].get("content", []) if len(d_input) > 1 else [])
    report["blocks"] = {
        key: {"equal": gblocks.get(key) == dblocks.get(key),
              "goldenLen": len(gblocks.get(key, "")),
              "dshLen": len(dblocks.get(key, ""))}
        for key in ("skills", "permissions", "tools_context")
    }
    for key in ("permissions", "tools_context"):
        if gblocks.get(key) != dblocks.get(key):
            report["differences"].append(f"{key} block differs")
    if gblocks.get("skills") != dblocks.get("skills"):
        # Skill roots are environment-dependent; record the difference with a
        # preview so a strict run can still review it.
        report["skillsDiff"] = list(difflib.unified_diff(
            gblocks.get("skills", "").splitlines(), dblocks.get("skills", "").splitlines(), lineterm=""
        ))[:30]
        report["knownDifferences"].append("skills block differs (environment-dependent skill roots)")

    genv = environment_text(g_input)
    denv = environment_text(d_input)
    report["environmentExact"] = genv == denv
    if genv != denv:
        report["differences"].append("environment context differs")
        report["environmentDiff"] = list(difflib.unified_diff(
            genv.splitlines(), denv.splitlines(), lineterm=""
        ))[:40]

    gtools = {tool_name(tool): tool for tool in golden.get("tools", [])}
    dtools = {tool_name(tool): tool for tool in dsh.get("tools", [])}
    report["missingTools"] = sorted(set(gtools) - set(dtools))
    report["extraTools"] = sorted(set(dtools) - set(gtools))
    tool_diffs = {}
    for name in sorted(set(gtools) & set(dtools)):
        gtool = gtools[name]
        dtool = dtools[name]
        same = normalize_tool_for_compare(gtool) == normalize_tool_for_compare(dtool)
        if not same:
            tool_diffs[name] = {"goldenType": tool_type(gtool), "dshType": tool_type(dtool)}
        if tool_type(gtool) != tool_type(dtool):
            if name in ("apply_patch", "tool_search"):
                report["knownDifferences"].append(f"{name} tool type differs ({tool_type(gtool)} vs {tool_type(dtool)})")
            else:
                report["differences"].append(f"{name} tool type differs")
        if not same:
            if name in ("apply_patch", "tool_search"):
                report["knownDifferences"].append(f"{name} tool definition differs (documented form/type opt-in)")
            else:
                report["differences"].append(f"{name} tool definition differs")
    report["toolDiffs"] = tool_diffs
    if report["missingTools"]:
        report["differences"].append("missing tools: " + ", ".join(report["missingTools"]))
    if report["extraTools"]:
        report["differences"].append("extra tools: " + ", ".join(report["extraTools"]))

    report["ok"] = len(report["differences"]) == 0
    if args.json:
        print(json.dumps(report, indent=2, ensure_ascii=False))
    else:
        print("== request fields ==")
        for key, value in fields.items():
            print(f"{key}: golden={value['golden']!r} dsh={value['dsh']!r} {'OK' if value['equal'] else 'DIFF'}")
        print("known differences:", "; ".join(report["knownDifferences"]) or "-")
        print("base instructions exact:", report["baseInstructionsExact"])
        print("second developer blocks:", report["blocks"])
        print("environment context exact:", report["environmentExact"])
        print("missing tools:", report["missingTools"])
        print("extra tools:", report["extraTools"])
        print("tool definition differences:", list(tool_diffs))
        if report["differences"]:
            print("\n== differences ==")
            for item in report["differences"]:
                print("-", item)
            for key in ("baseInstructionsDiff", "environmentDiff", "skillsDiff"):
                if report.get(key):
                    print(f"\n-- {key} --")
                    print("\n".join(report[key]))
        else:
            print("\nall compared model-visible fields match (known differences aside)")
    if args.strict and not report["ok"]:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
