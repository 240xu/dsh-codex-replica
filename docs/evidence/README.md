# Codex Golden Capture Evidence

This directory archives the Codex CLI 0.179.0 (`rust-v0.179.0`, gpt-5.5 classic profile and gpt-6.3-astra Responses Lite profile) request captures used to derive and verify the replica. Requests are the JSON bodies POSTed to `/v1/responses`, one JSON object per line.

## Provenance classes

- **official-cli** — captured directly from the official Codex CLI with the local recorder (`scripts/codex-recorder.js`), without scripted response IDs. These are the trusted single-turn/flow baselines.
- **scripted-fixture** — request sequences driven by a scripted fixture response server (synthetic response/tool IDs such as `msg_rec`, `call_vi`, `call_ts_1`, `call_recorder_1`, `call_goal_1`, `call_spawn_1`, or positional `call_1`, plus fixture text like `FIRST-REPLY` / `SUMMARY-OF-EARLIER-CONTEXT`). Later turns still contain payloads (e.g. `tool_search_output`, tool definitions) produced by the official CLI, but the conversation flow is synthetic. Use them to verify protocol/format parity, not as a natural model run.

Recorder usage (current script supports fixture replay and a request cap):

```bash
node scripts/codex-recorder.js 4567 docs/evidence/capture.jsonl
node scripts/codex-recorder.js --fixture fixture.json --max-requests 20 4567 docs/evidence/capture.jsonl
```

Fixtures use `responses` entries with `output` (Responses output items), raw `sse` events, or `status: "failed"` plus `error`; `maxRequests` rejects requests past the cap with HTTP 429. Scripted-fixture files in this directory were archived from earlier ad-hoc scripted probes and can be replayed through the same API shape.

### gpt-6.3-astra Responses Lite capture

`codex-golden-gpt63-astra-requests.jsonl` is a body-only `official-cli` capture from
the official Codex CLI 0.179.0 (`codex_exec/0.179.0`) running in the isolated
Docker container with `CODEX_HOME=/home/codex/.codex` on 2026-12-20. It was
captured by pointing a custom `model_provider` (`wire_api = "responses"`) at a
local HTTP capture server on `127.0.0.1:4571` and running:

```bash
codex exec --skip-git-repo-check -C /workspace -m gpt-6.3-astra \
  -c 'model_provider="mock"' \
  -c 'model_providers.mock.name="Mock"' \
  -c 'model_providers.mock.base_url="http://127.0.0.1:4571/v1"' \
  -c 'model_providers.mock.env_key="MOCK_API_KEY"' \
  -c 'model_providers.mock.wire_api="responses"' \
  "Reply with exactly OK."
```

The capture server observed the request header
`x-openai-internal-codex-responses-lite: true`; the archived JSONL stores only
the POST body (not request headers). The request body's instructions,
`additional_tools` namespaces, `multi_agent_role`, and `multi_agent_mode` are
byte-identical to `assets/gpt-6.3-astra/*` and are checked by
`assets/gpt-6/provenance.json`.

## Files

| File | Requests | Class | sha256 | Notes |
| --- | ---: | --- | --- | --- |
| `codex-golden-compact-requests.jsonl` | 3 | scripted-fixture | `65a4c88b09d10ba01b50b0cdfb1f3ce7b26eee2b190775a533fbc1f991da07f4` | Scripted compaction flow: `msg_rec` first reply `FIRST-REPLY ...` and `SUMMARY-OF-EARLIER-CONTEXT` synthetic summary; later requests still carry official CLI compaction request shape. |
| `codex-golden-gpt63-astra-requests.jsonl` | 1 | official-cli | `7b489f0f5b62bc5d6d195759f61527b3cd5dbdb5e7a195645f8142485a25000e` | Official CLI 0.179.0 `gpt-6.3-astra` Responses Lite request body captured against a custom local provider: GPT-6 base instructions, `additional_tools` namespaces, no top-level tools, `parallel_tool_calls: false`, `reasoning.context: "all_turns"`. Header observation is documented above. |
| `codex-golden-goals-requests.jsonl` | 5 | scripted-fixture | `85c4d3fe5bfa6e65b362fb03e851be343bddac014f2143b5497fbab4249b5e3f` | Scripted goal flow (`call_goal_1`, `call_goal_2`, `call_ts_1`): create/update goal and budget context. |
| `codex-golden-multiagent-requests.jsonl` | 5 | scripted-fixture | `580ac210e63d2e46faffe4ea7a025ccf6447a5f7fc647a957ab9bb1bce7515c4` | Scripted multi-agent flow (`call_spawn_1`, `call_ts_1`, `fc_wait`): spawn/wait/result replay. |
| `codex-golden-requests.jsonl` | 1 | official-cli | `f472915f813974fec7b3c5d2b1c3ec76acc617022c41acf3828cc85d15fdf63e` | Baseline single-turn golden (`Reply with exactly OK.`); base prompt, tools, environment context. |
| `codex-golden-review-requests.jsonl` | 1 | official-cli | `2bbfc2850919c933a8bc51723c79ebc983525b0c84b701bfbb79c4694d58f0ed` | Official CLI `/review` request; shows review developer instructions and tools. |
| `codex-golden-samehome-requests.jsonl` | 1 | official-cli | `3e50bb77b8a6df1a420e6ed8a359a6f5cc1fd33075a8fb486af936592b5b0de9` | Repeat of the baseline in the same CODEX_HOME; used by `scripts/diff-requests.py` default. |
| `codex-golden-subagents-requests.jsonl` | 1 | official-cli | `31a671f52d4b4f35162baf46093f3d2689df722ed23baceb6f6faa32b45dabcd` | Single-turn golden used to check subagent-related context/tool visibility. |
| `codex-golden-toolcall-requests.jsonl` | 2 | scripted-fixture | `7f8b26d0113776e288bd8a4124ac7933526ff7492e2a774df1ce0ef1ae258355` | Scripted `exec_command` probe (`call_recorder_1`) exercising tool call/result replay. |
| `codex-golden-toolsearch-all-requests.jsonl` | 2 | scripted-fixture | `f8fcff8f2f99ad8f7910815a21f2716fc36bcc4953fa685584d2eda4c8f40c23` | Scripted tool_search probe (`call_ts_1`) for query `agent`. |
| `codex-golden-toolsearch-goals-requests.jsonl` | 2 | scripted-fixture | `bf0abf37bf4bf9d5db08c95605c8489abecb9b53ee310a2171d945697a869da4` | Scripted tool_search probe (`call_ts_1`) for query `goal budget token`. |
| `codex-golden-toolsearch-requests.jsonl` | 2 | scripted-fixture | `a29e7f0884f44c5803067e2d5b46a9b69509f61aace5a66eb2b5761117f8f1f8` | Scripted tool_search probe (`call_ts_1`) for query `spawn_agent`; archives official CLI tool_search_output payload. |
| `codex-golden-toolsearch-user-requests.jsonl` | 2 | scripted-fixture | `33da53f0c82d6b3ae23dfca6d4b3a238156d4826f54fc0e261afb91a211efc35` | Scripted tool_search probe (`call_ts_1`) for query `user question ask`. |
| `codex-golden-tty-requests.jsonl` | 7 | scripted-fixture | `e41caf0d6fb3d7926db8dd74b8eb787d7c82101915066c6f482306bd1fed2621` | Scripted PTY flow using positional `call_1`/`call_2`; archived session IDs are fixture values. |
| `codex-golden-userimage-requests.jsonl` | 1 | official-cli | `b50643b09dc9b44bdf4f0cced47d475d33e579f73705ad239b3bc17e32d5deec` | Official CLI capture for `codex exec -i /tmp/codex-viewimage-probe.png -` with the prompt on stdin: `--image <FILE>...` consumed the trailing `-` as a second image path (producing `Codex could not read the local image at '-'`), while the first image shows the successful `<image name=[Image #1] path="...">` tag, data URL, and `detail: "original"` shape. The spurious `-` error and trailing prompt newline are invocation artifacts; use `scripts/codex-official-parity.js --scenario userimage` for clean baselines. |
| `codex-golden-viewimage-requests.jsonl` | 2 | scripted-fixture | `279c16e73ef247c8f401bbabd8cdfe221d27365179e0a2dae249d20c7a159883` | Scripted `view_image` flow (`call_vi`) after a successful image read; later request carries official CLI image-result shape. |

Verified on 2026-12-20 against the files in this directory. `tests/tools.test.js` consumes the tool_search golden payloads and `tests/responses-transport.test.js`/`tests/tools.test.js` encode the baseline request shape; `scripts/parity-check.py <session> --strict` checks a live DSH session against the pinned prompt/tool contract (it does not read these JSONL files), and `scripts/diff-requests.py --strict` compares a DSH capture against a golden file. Model/profile/instruction provenance for the GPT-6 assets is recorded in `assets/gpt-6/provenance.json` and is checked by `tests/model-profiles.test.js`.
