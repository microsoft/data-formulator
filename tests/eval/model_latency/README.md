# Model start-up latency

## Multi-user HTTP benchmark (local, no model bill)

Run [multi_user.py](./multi_user.py) from the repository root on macOS or Linux:

```sh
uv run --with gunicorn==23.0.0 --with psutil python tests/eval/model_latency/multi_user.py --users 1 2 10 20 50 20 50
uv run --with gunicorn==23.0.0 --with psutil python tests/eval/model_latency/multi_user.py --users 1 2 10 20 50 20 50 --rps 8
```

Each line of stdout describes one burst. Four Gunicorn processes with eight HTTP threads each
serve the session and analyst blueprints on loopback. Separate browser identities query one
synthetic 100,000-row Parquet source with five grouped DuckDB aggregations. Per analysis the
scripted model takes three calls (1.5 seconds each by default): list tables, probe, answer.
The analyst loop, tools, NDJSON stream, retry logic and local session storage are real. No
external model or database, Azure Blob, SSO, frontend rendering or Python sandbox workload.
The client sends a 64 KiB session load/save pair about every 500 ms while analyses run,
with at most 16 interactive requests outstanding. It checks the returned state and tool results.

`--rps 8` simulates a shared rolling one-second quota, not a real provider's RPM or TPM policy.
Excess attempts raise simulated 429s with `Retry-After: 1`. `calls` includes retries.
`input_tokens_est` counts successful prompts and tool definitions by characters / 4, not billed
tokens. `dispatch_p95` includes client and loopback overhead up to WSGI entry; `handler_p95`
covers WSGI execution. Both and request latencies are milliseconds. `first_tool_p95` is seconds.
`threads` includes internal threads; `active_streams` counts simultaneous HTTP analysis streams.
CPU is average cores across workers; summed worker RSS may double-count shared pages.

### Local observations, 2026-12-28

Median of per-burst p95s, two bursts per setting through 10 users and three at 20 and 50.
Analysis latency includes unsuccessful requests. Success and 429 counts are totals across bursts.

| Users | Model limit | Analysis p95 | Dispatch p95 | Load p95 | Save p95 | Completed | 429s / attempts |
|---:|---|---:|---:|---:|---:|---:|---:|
| 1 | None | 4.80 s | 2 ms | 22 ms | 21 ms | 2/2 | 0/6 |
| 2 | None | 4.73 s | 4 ms | 11 ms | 10 ms | 4/4 | 0/12 |
| 10 | None | 5.46 s | 11 ms | 32 ms | 32 ms | 20/20 | 0/60 |
| 20 | None | 8.06 s | 20 ms | 44 ms | 35 ms | 60/60 | 0/180 |
| 50 | None | 21.16 s | 13.45 s | 13.74 s | 14.15 s | 150/150 | 0/450 |
| 1 | 8/s | 4.78 s | 3 ms | 11 ms | 11 ms | 2/2 | 0/6 |
| 2 | 8/s | 4.72 s | 3 ms | 13 ms | 12 ms | 4/4 | 0/12 |
| 10 | 8/s | 6.58 s | 10 ms | 28 ms | 30 ms | 20/20 | 10/70 |
| 20 | 8/s | 10.12 s | 17 ms | 3.46 s | 6.63 s | 60/60 | 143/323 |
| 50 | 8/s | 24.66 s | 18.21 s | 18.05 s | 18.84 s | 141/150 | 546/978 |

All 390 loads and 390 saves succeeded. At 50 users the slowest trial's interactive handler p95
was under 32 ms, despite seconds waiting to enter WSGI. Up to 32 streams overlapped.
At 20 users, one worker could have all eight threads busy even when another had only three
streams. With throttling, save p95 ranged from 37 ms to 7.43 s across the three 20-user bursts.
Across all runs average worker CPU never exceeded 0.23 cores per burst, peak summed RSS was
1,701 MiB, and DuckDB probe p95 stayed below 63 ms. These are burst tests, not a production
capacity estimate. Repeat on representative hardware with the actual endpoint quotas and
storage latency before choosing deployment limits.

### Request and token limits, 2026-12-30

Run the same command above with each of `--rpm 1000`, `--rpm 1000 --tpm 1000000`,
`--rpm 2000`, `--rpm 2000 --tpm 2000000` instead of the `--users ...` arguments.
Each burst starts empty. Accepted calls share rolling 60-second request and estimated
input-token budgets. The separate one-second burst cap defaults to ceil(RPM/60)
(17 or 34); use `--rps 0` to disable it. Rejected calls wait via the analyst's real retry
logic, with simulated Retry-After rounded up until enough capacity expires, not reserved.
`throttled_by` counts all violated limits, so counts can overlap. This is not Azure's
exact estimator, windowing or retry policy. It excludes output reservations and other clients.

One completed burst per cell; analysis p95 in seconds including failures. Request-only
controls include the one-second cap. Load/save p95s are for the combined profiles.

| Users | 1k RPM only | + 1M TPM | Load/save | 2k RPM only | + 2M TPM | Load/save |
|---:|---:|---:|---:|---:|---:|---:|
| 1 | 4.77 | 4.73 | 8/9 ms | 4.71 | 4.77 | 10/10 ms |
| 2 | 4.71 | 4.71 | 8/8 ms | 4.76 | 4.70 | 15/10 ms |
| 10 | 4.81 | 5.41 | 31/33 ms | 4.91 | 5.60 | 34/33 ms |
| 20 | 9.34 | 65.10 | 59.7/59.7 s | 10.85 | 7.88 | 50/47 ms |
| 50 | 23.67 | 246.61 | 243.2/243.2 s | 22.35 | 126.21 | 120.5/111.6 s |

No 60-second request limit was hit. At 20/50 users, 1k RPM alone caused 2/45 short-window
429s; 2k alone caused none. Adding 1M TPM produced 26/195 total 429s, including 23/181
token violations. At 2M TPM, 20 analyses used 1.94M estimated tokens without throttling;
50 users encountered 94 token rejections and 49 analyses completed. All other analyses
completed. Worker assignment varies; small latency differences are not speedups.
At 50 users on 2M, three workers peaked at eight active streams while the fourth peaked
at five. Session handler p95 stayed below 13 ms: nearly all latency preceded WSGI entry.

Two initial 2k request-only runs stopped on a session load HTTP 500 (JSON decode error
during concurrent save). The harness now reports interactive 5xx on stderr and counts
them as failures rather than aborting. In the completed 2k control, 7/8 single-user
loads succeeded; the same workspace was being saved concurrently.

### HTTP thread and memory comparison, 2026-12-31

Run serially (no other benchmark processes competing for memory):

```sh
for workload in light sort; do
  for threads in 8 16 32; do
    uv run --with gunicorn==23.0.0 --with psutil python tests/eval/model_latency/multi_user.py --threads "$threads" --workload "$workload" --users 1 10 20 50 50
  done
done
uv run --with gunicorn==23.0.0 --with psutil python tests/eval/model_latency/multi_user.py --threads 32 --workload sort --users 50 --rpm 2000 --tpm 2000000
```

`--threads` sets HTTP threads **per worker** (default 8). `sort` materializes a private
DuckDB table sorted by region, sales and month from one million rows per probe before
aggregating. `active_probes` measures peak overlapping probe intervals, not simultaneous
peak allocations. RSS is sampled every 50 ms, including memory retained from earlier bursts
in the same server. `rss_end_mib` is measured after the burst, not after an idle period.

At 50 users without model quotas, ranges are across two bursts; RSS and probe counts
are the higher peak. Interactive latency is the worse of load and save p95 in each burst.

| Workload | Workers × threads | Analysis p95 | Interactive p95 | Peak RSS (MiB) | Peak probes |
|---|---|---:|---:|---:|---:|
| Light | 4 × 8 | 23.6–24.3 s | 17.3–21.5 s | 1530 | 9 |
| Light | 4 × 16 | 15.0–18.1 s | 115 ms–9.0 s | 1710 | 4 |
| Light | 4 × 32 | 8.2–17.2 s | 22–61 ms | 1663 | 7 |
| Sort | 4 × 8 | 15.4–15.9 s | 11.5–13.8 s | 1951 | 28 |
| Sort | 4 × 16 | 14.1–16.8 s | 4.3–9.0 s | 2255 | 6 |
| Sort | 4 × 32 | 10.7–15.2 s | 35–58 ms | 2360 | 11 |

Across 30 unthrottled bursts, 786/786 analyses, 526/526 saves and 523/526 loads
succeeded. Three loads returned HTTP 500. At 50 users each 4 × 16 burst saturated at
least one worker; none did with 4 × 32. On 4 × 32 the sort workload peaked at 645
total worker threads including native threads, and the second 50-user burst ended at
2333 MiB RSS. This is not a worst-case memory bound or a sandbox benchmark.

In the separate simulated 2k RPM / 2M TPM sort burst, all 50 streams overlapped;
225/225 loads and 225/225 saves succeeded (p95 19 ms each). Only 42/50 analyses
completed (p95 including failures 122 s; 16 burst and 121 token limit violations).
HTTP headroom kept sessions responsive but did not resolve model contention.

## Model startup cases

How long the analyst agent waits for the model before anything shows, from tiny prompts up to real
long UIS sessions. These benchmarks complement `../uis_responsiveness/`, which times whole runs.

| Case | Size | What it is |
|---|---|---|
| `tiny` | short | 3 small tools, one-line system prompt, "say hello" (~220 tokens) |
| `small-tool` | short | same, plus 5 rows of Gapminder and a chart request (~320 tokens) |
| `app-empty` | large | the app's real first request in an empty session: full system prompt, 18 tools (~18.7K) |
| `uis-first` | large | the first question in the `education-sdg4` UIS session (~15.5K) |
| `uis-long` | large | a follow-up in a 20-turn UIS session with conversation history (~27K) |
| `uis-long-3tools` | ablation | `uis-long` with only 3 of the 18 tools (~22.4K) |
| `uis-long-no-history` | ablation | `uis-long` with the history dropped, only the session index and the question (~17.9K) |
| `uis-first-core-tools`, `uis-first-trimmed`, `uis-first-lean` | ablation | `uis-first` with 10 of 18 tools, with eight guidance sections dropped, or both (~13K / 12K / 9.6K) |
| `uis-long-lean` | ablation | `uis-long` with both cuts (~21K) |
| `uis-long-lean-chart` | ablation | `uis-long` with `visualize` keeping only code, chart and title |
| `uis-long-low-verbosity`, `answer`, `answer-low-verbosity` | ablation | `verbosity: low` on a chart call and on a short written answer |

The large cases replay what the app really sends. `capture.py` runs the app on those sessions and
saves the body of the first model request to `experiment_data/model_latency/requests/`. Recapture
after changing the prompt, tools or session context. The `uis-long` session is
`experiment_data/uis_bench/sessions/sdg4-long`. `capture.py` also prints the app-level start time:
submit to first streamed event (app overhead) and to the agent's first model output.

`bench.py` sends each case straight to the Azure Responses API (no app), cold (a unique first line
defeats the prompt cache) and then warm (the same body, cache hit). Each `--target` is
`<account>:<model>`: an Azure OpenAI resource name and a deployment (or set `DF_BENCH_TARGETS`,
comma-separated). It needs `az login` with access to that resource; set `DF_BENCH_SUBSCRIPTION` if
it is not in the CLI's default subscription. Results append to `experiment_data/model_latency/results.jsonl`.

```
uv run python tests/eval/model_latency/capture.py                 # (re)capture the large cases
uv run python tests/eval/model_latency/capture.py --repeat 3      # app-level start time
uv run python tests/eval/model_latency/bench.py --rounds 4 \
    --target my-account:gpt-6.1-sol --target my-account:gpt-6-luna
uv run python tests/eval/model_latency/bench.py --cases tiny uis-long --target my-account:gpt-6.1-sol   # a subset
uv run python tests/eval/model_latency/bench.py --summary-only
```

## Findings (2026-10-23, one Azure OpenAI resource in East US 2, low reasoning, 4 rounds)

Median seconds to the first output token (function arguments or answer text):

| Case | input tokens | gpt-6.1-sol cold | warm | gpt-6-luna cold | warm |
|---|---:|---:|---:|---:|---:|
| tiny | 220 | 1.6 | 1.3 | 0.7 | 0.9 |
| small-tool | 320 | 1.4 | 1.6 | 0.8 | 0.8 |
| app-empty | 18.7K | 2.1 | 2.3 | 1.7 | 1.6 |
| uis-first | 15.5K | 2.1 | 4.7* | 1.9 | 1.7 |
| uis-long | 27.2K | 3.6 | 3.5 | 3.3 | 2.3 |
| uis-long-3tools | 22.4K | 3.2 | 2.9 | 2.3 | 1.8 |
| uis-long-no-history | 17.9K | 2.2 | 2.3 | 2.0 | 1.9 |

\* one slow sample (7.4 s) in four.

- The app adds little: its first streamed event arrives 0.05–0.15 s after submit. Through the app,
  the first model output came after 2–6 s (3 runs per case).
- A prompt cache hit barely helps time to first output; nearly all of the input was cached in the
  warm runs, yet they were about as slow as cold ones.
- The 20-turn conversation history is the largest cost in `uis-long`: dropping it saves ~1.4 s
  (gpt-6.1-sol). Cutting 15 of the 18 tools (~4.8K tokens) saves ~0.4 s.
- The full app prompt costs ~0.5–1 s over a tiny prompt. gpt-6-luna is 0.3–1 s faster on every case.

## Findings: what to cut (2026-10-23, gpt-6.1-sol, 4-5 rounds)

- A smaller prompt does not start faster in this range: `uis-first` at 15.5K, 13K, 12K and 9.6K input tokens all
  reached first output in ~2.0 s, and the agent picked the same first tool. On `uis-long` the lean variant was within
  noise. Trimming tools and guidance is worth it for cost and tool choice, not for latency.
- `visualize` without its presentation fields (subtitle, display name, field types and labels, input list) wrote
  244 instead of 288 tokens and generated in 2.2 s instead of 3.2 s.
- `verbosity: low` changed little: answers 90 → 81 tokens, chart calls unchanged.
- JSON-escaping code costs ~6.5% more tokens than raw text, so free-form tools would save little.
- A live UIS request (`../uis_responsiveness`, 6 questions) takes 20-34 s over 4-7 model calls; ~57% of it is
  waiting for each call's first output and ~39% generating. Most requests read or search, run Python to check the
  data, chart, then answer: the number of calls is the main cost.

