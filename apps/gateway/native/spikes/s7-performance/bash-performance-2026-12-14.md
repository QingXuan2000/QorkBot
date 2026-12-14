# Bash full-toolchain performance"éÝyø§yÔ 2026-12-14

## Result

A single-worker warm Bash benchmark completed on WSL2 Ubuntu 26.04.1 LTS, ext4, Node.js v26.13.0 (12 reported CPUs, 7.72 GiB). Each sample used the normal NativeReadExecutor path through Worker dispatch, Supervisor, Bubblewrap, Engine, signed Receipt adoption, cleanup, and settlement.

The command exercised variable assignments, an OMP-derived parser AST for if and [[ ... =~ ... ]], regex evaluation, and the Bash printf builtin:

    value='qorkbot-2026'
    pattern='^qorkbot-[0-9]+$'
    if [[ "$value" =~ $pattern ]]; then
      printf 'qorkbot bash benchmark\n'
    else
      exit 1
    fi

With 20 warmup samples and 1,000 measured samples:

| Metric | Result |
|---|---:|
| Warm Bash P50 | 118.74 ms |
| Warm Bash P95 | 134.91 ms |
| Warm Bash P99 | 142.50 ms |
| Maximum | 158.58 ms |
| Target | P95 < 350 ms"éÝyø§yÔ passed |

All 1,021 executions (one cold Read used to establish the Worker, 20 Bash warmups, and 1,000 measured Bash calls) closed successfully and had their Receipts adopted and spool files cleaned. Resource groups were unique; no Engine process was reused across executions. The Worker retired after its idle timeout.

## Reproduction

From the project root in WSL:

    QORKBOT_S7_TOOLS=bash \
    QORKBOT_S7_WARMUP=20 \
    QORKBOT_S7_SAMPLES=1000 \
    apps/gateway/node_modules/.bin/tsx \
      apps/gateway/native/spikes/s7-performance/full-toolchain.mjs \
      apps/gateway/native/spikes/s7-performance/results-wsl-bash-full-toolchain-1000-2026-12-14.json

Raw samples and phase timings are in [results-wsl-bash-full-toolchain-1000-2026-12-14.json](results-wsl-bash-full-toolchain-1000-2026-12-14.json).

## Scope

This passes the measured warm, single-worker, WSL2 Bash P95 target for this representative built-in/conditional command. It is not a cold Bash startup measurement, a concurrent-load result, a reference-host release gate, or a 72-hour soak. It does not establish the latency of external processes, workspace-heavy commands, long output, or the full Bash compatibility surface. Those remain separate Gateway acceptance work.
