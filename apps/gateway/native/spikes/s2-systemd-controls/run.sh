#!/usr/bin/env bash
set -euo pipefail

printf '%s\n' 'S2 systemd NNP/Seccomp probe'
printf 'systemd_user_state=%s\n' "$(systemctl --user is-system-running)"

# Positive control: user namespaces let this process change only its disposable UTS namespace.
unshare --user --map-root-user --uts /usr/bin/hostname qorkbot-s2-positive
printf '%s\n' 'positive_control=pass'

status_output="$(systemd-run --user --wait --pipe --collect \
  --property=NoNewPrivileges=yes \
  --property='SystemCallFilter=~@privileged' \
  -- /usr/bin/grep -E '^(NoNewPrivs|Seccomp):' /proc/self/status)"
printf '%s\n' "$status_output"
grep -qE '^NoNewPrivs:[[:space:]]+1$' <<< "$status_output"
grep -qE '^Seccomp:[[:space:]]+2$' <<< "$status_output"

probe_output="$(mktemp /tmp/qorkbot-s2-controls.XXXXXX)"
trap 'rm -f -- "$probe_output"' EXIT
set +e
systemd-run --user --wait --pipe --collect \
  --property=NoNewPrivileges=yes \
  --property='SystemCallFilter=~@privileged' \
  -- /usr/bin/unshare --user --map-root-user --uts \
  /usr/bin/hostname qorkbot-s2-negative > "$probe_output" 2>&1
runner_status=$?
set -e

cat "$probe_output"
if ! grep -q 'status=31/SYS' "$probe_output"; then
  printf 'expected sethostname to be blocked by seccomp (systemd-run exit %s)\n' "$runner_status" >&2
  exit 1
fi
printf '%s\n' 'negative_control=blocked_by_seccomp'

set +e
systemd-run --user --wait --pipe --collect \
  --property=MemoryMax=64M --property=MemorySwapMax=0 --property=RuntimeMaxSec=5s \
  -- /usr/bin/python3 -c 'x=bytearray(256*1024*1024); import time; time.sleep(2)' \
  > "$probe_output" 2>&1
runner_status=$?
set -e
cat "$probe_output"
if ! grep -q 'result: oom-kill' "$probe_output"; then
  printf 'expected 64 MiB memory limit to trigger a cgroup OOM kill (systemd-run exit %s)\n' "$runner_status" >&2
  exit 1
fi
printf '%s\n' 'memory_limit=64MiB_swap=0_enforced'

systemd-run --user --wait --collect \
  --property=RuntimeMaxSec=250ms \
  --property=StandardOutput=null --property=StandardError=null \
  -- /usr/bin/sleep 5 > "$probe_output" 2>&1 || true
cat "$probe_output"
if ! grep -q 'result: timeout' "$probe_output"; then
  printf '%s\n' 'expected RuntimeMaxSec to stop the five-second process' >&2
  exit 1
fi
printf '%s\n' 'runtime_deadline=250ms_enforced'

systemd-run --user --wait --collect \
  --property=CPUQuota=20% --property=RuntimeMaxSec=1s \
  --property=StandardOutput=null --property=StandardError=null \
  -- /usr/bin/yes > "$probe_output" 2>&1 || true
cat "$probe_output"
cpu_ms="$(awk '/CPU time consumed:/ { value=$4; if (value ~ /ms$/) { sub(/ms$/, "", value); print value; exit } if (value ~ /s$/) { sub(/s$/, "", value); printf "%.0f\n", value * 1000; exit } }' "$probe_output")"
if [[ -z "$cpu_ms" ]] || (( cpu_ms < 50 || cpu_ms > 600 )) || ! grep -q 'result: timeout' "$probe_output"; then
  printf 'CPU quota/deadline result was outside the expected range (cpu_ms=%s)\n' "${cpu_ms:-missing}" >&2
  exit 1
fi
printf 'cpu_quota=20%%_observed_cpu_ms=%s\n' "$cpu_ms"
printf '%s\n' 'S2 systemd NNP/Seccomp/resource probe passed'
