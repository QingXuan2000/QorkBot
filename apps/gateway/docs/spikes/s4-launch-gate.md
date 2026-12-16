# S4 Synthetic Launch-Gate Probe

Date: 2026-12-11  
Workspace: `/mnt/c/Users/QingXuanJun/Documents/Projects/JSProjects/QorkBot`  
Host: Ubuntu 26.04.1 on WSL2, Linux 6.18.58.1-microsoft-standard-WSL2, systemd 259.5, cgroup v2, Bubblewrap 0.11.1.

## Scope and reproduction

This probe validates a synthetic launch gate and a real transient user-systemd service. It is not the production Supervisor, Worker, Engine, or Registry. No project, user, credential, or real workspace data is mounted into the sandbox.

```sh
cd /mnt/c/Users/QingXuanJun/Documents/Projects/JSProjects/QorkBot
bash apps/gateway/native/spikes/s4-launch-gate/run.sh
```

The probe stores its atomic JSON journal and flock files in a mode-0700 directory under `$HOME` on ext4. Synthetic fixture files are under `/tmp`; `/tmp` is tmpfs. The launcher persists single-use consumption and start intent before calling `systemd-run`. It starts a transient service in a dedicated cgroup slice and uses Bubblewrap user, PID, IPC, UTS, and network namespaces with a read-only synthetic workspace, no inherited environment, no `/home` or `/mnt/c`, and systemd NNP/resource controls. Revocation invalidates the authorization, stops the unit, escalates to SIGKILL after a bounded wait, and only records closure after the service/cgroup has no live resources.

## Results

The latest run passed all cases:

| Case | Observed result |
| --- | --- |
| Wrong Worker identity | Rejected; authorization stayed `issued`. |
| One-shot launch after caller exits | Exactly one transient unit became active; live PIDs were observed in its cgroup. |
| Revocation | Unit and cgroup disappeared; durable state became `closed`; replay was rejected. |
| Concurrent launch consumers | Exactly one consumer and one service start succeeded. |
| Launch/revoke race | Ended `closed`; no active service remained and authorization replay was rejected. |
| Latest-start deadline | Expired authorization durably closed before creating an OS resource. |
| Crash after durable consume, before OS launch | Restart observed the consumed intent, refused replay, and moved recovery to `manual_review`. |
| Seccomp positive/negative control | Without the filter, Bubblewrap payload `ptrace(PTRACE_TRACEME)` returned 0; with the filter, the same syscall plus sethostname, unshare, and mount returned EPERM. |
| Sandbox fixture checks | Synthetic secret absent; fixture readable but read-only; `/home` and `/mnt/c` hidden; NoNewPrivs and Seccomp mode active. |

The command output also recorded `journal_fs=ext4`, `cgroup=cgroup2fs`, and the tested systemd and Bubblewrap versions. Linger was disabled; the user manager was running during the probe.

## Failed control and limits

Adding `SystemCallFilter=~@privileged` to the transient systemd service killed Bubblewrap with `SIGSYS` (`status=31/SYS`) before namespace setup. The corrected probe keeps systemd NNP/resource controls and passes a compiled cBPF filter to Bubblewrap with `--seccomp FD`; Bubblewrap installs it after creating namespaces and mounts. The payload observed `NoNewPrivs: 1` and `Seccomp: 2`. A positive control without the filter called `ptrace(PTRACE_TRACEME)` successfully; with the filter, the same call and synthetic `sethostname`, `unshare`, and `mount` calls returned `EPERM`. The S4 lifecycle suite passed with this filter active, including concurrent launch, revoke race, and cgroup cleanup.

This is a narrow deny-list compiled through the host's libseccomp, not a syscall allow-list or a production policy. It does not deny every syscall capable of affecting the host, test syscall argument filters, or establish that a production Engine works with this policy. The systemd-level filter remains incompatible with Bubblewrap startup; production filter placement and policy still require a separately reviewed Supervisor profile and adversarial tests.

The journal and gate are Python test code with local flock and atomic file replacement, not the SQLite Registry or a separately trusted Supervisor. The test did not terminate Gateway, Worker, Engine, or Supervisor processes independently, validate signed IPC/evidence, test crash recovery after a real service launch, or exercise forced cleanup of a stuck real Engine. It is evidence for the tested WSL user-systemd/cgroup lifecycle, Bubblewrap namespace setup, narrow seccomp rules, and single-use gate behavior only. S4 remains open; B1's native backend remains unavailable and all real native tools remain disabled.

## Gateway Supervisor diagnostic probe

Date: 2026-12-11

The Gateway Supervisor now has a separately gated native integration case:

```sh
QORKBOT_NATIVE_INTEGRATION=1 pnpm --filter @qorkbot/gateway exec vitest run tests/supervisor-client.test.ts
```

On the WSL Ubuntu 26.04 host above, this case passed. The direct-child Supervisor started a unique transient user-systemd unit running a fixed Bubblewrap `/usr/bin/sleep` command, observed its cgroup and PID/user/network namespaces, checked `NoNewPrivs` and configured limits (128 MiB memory, 32 tasks, 64 open files, 25 seconds runtime, 50% CPU), stopped the unit, and verified the cgroup had no live processes. The child signed a standalone diagnostic report and the Gateway parent validated the signature. A second gated case then ran the compiled Rust Engine in a similarly bounded Bubblewrap systemd service, sent a synthetic JSONL launch request, verified the Engine's ready frame and correlated fail-closed dispatch response, and confirmed the transient unit was no longer active. The normal test suite skips these host-dependent cases.

These diagnostics do not use a durable Execution Anchor, a single-use Launch Authorization, workspace mounts, or Registry evidence. They do not test Supervisor crash recovery, S4 launch/revoke races, process startup authorization, or stuck Engine cleanup. The Engine explicitly returns `engine_dispatch_unavailable`; this is an OS/protocol integration probe through the current Supervisor process boundary, not the production execution backend. Native tools remain closed.
