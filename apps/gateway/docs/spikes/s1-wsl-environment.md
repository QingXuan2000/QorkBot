# S1 WSL Environment Probe

Date: 2026-12-10  
Workspace: `/mnt/c/Users/QingXuanJun/Documents/Projects/JSProjects/QorkBot`  
Probe runner: WSL distribution `Ubuntu`

## Environment fingerprint

| Probe | Observed result |
| --- | --- |
| OS | Ubuntu 26.04.1 LTS (`VERSION_ID=26.04`) |
| Kernel | `6.18.58.1-microsoft-standard-WSL2`, x86_64 |
| User | UID/GID 1000 (`qingxuanjun`); member of `sudo` group |
| Linux home filesystem | `/dev/sdd`, ext4, read-write |
| Project source filesystem | Windows workspace mounted under `/mnt/c`; source is edited in place through WSL |
| Bubblewrap | `/usr/bin/bwrap`, version 0.11.1 installed |

## Namespace and host controls

- `/sys/module/apparmor/parameters/enabled` reports `N`. The AppArmor module is loaded, but its filesystem is not mounted. No AppArmor policy enforcement is established.
- `kernel.unprivileged_userns_clone` is absent. `user.max_user_namespaces` is 31581. A disposable `unshare --user --map-root-user true` probe succeeded, so user namespaces are available to this user.
- A disposable `unshare --net true` probe failed. A new network namespace is not available from this WSL instance. `bwrap` was not run as an isolation test; its presence and version alone do not prove any boundary.

## systemd and cgroups

- `systemctl --user is-system-running` returned `running`; the user manager is active for the current login. `loginctl show-user` reports `Linger=no`, so the manager is not configured to outlive the login session.
- A transient user service using `/usr/bin/true` completed successfully and was collected. A transient scope also started successfully and reported `Delegate=no`.
- cgroup v2 is mounted read-write at `/sys/fs/cgroup`. Available controllers are `cpuset cpu io memory hugetlb pids rdma`.
- The probe process reports cgroup path `/non-systemd`, and the checked user slices report `Delegate=no`. Delegated resource control for a future Supervisor is not demonstrated.

## S1 decision

This environment supports editing and control-plane development. It does **not** establish a viable native execution backend: AppArmor is disabled, network namespace creation failed, and cgroup delegation is not available in the observed user slices. Bubblewrap is installed but its isolation and lifecycle are unverified. Native tools remain disabled; this report is evidence for a WSL control-plane environment only.

## Re-probe: 2026-12-10

The host and kernel fingerprint remained unchanged. The source workspace resolves to `C:\` through WSL's `9p` `drvfs` mount with read/write access. Temporary SQLite, runtime data, and sandbox fixtures must stay on the Linux ext4 filesystem.

| Probe | Observed result |
| --- | --- |
| AppArmor | `/sys/module/apparmor/parameters/enabled` still reports `N`; no enforced profile was established. |
| User namespace | Direct `unshare --user --map-root-user true` succeeded. |
| Network namespace | Direct `unshare --net true` failed with `Operation not permitted`. |
| Bubblewrap | `bwrap` 0.11.1 succeeded with user, PID, IPC, UTS, and network namespaces. A minimal root bound only `/usr`, `/bin`, `/lib`, `/lib64`, the loader cache, `/dev`, `/proc`, a tmpfs `/tmp`, and a synthetic `/workspace`. The fixture could be read; `touch /workspace/write-blocked` failed with `Read-only file system`; `/home` and `/mnt` were absent inside the sandbox. A curl connection to `1.1.1.1:443` failed immediately inside the network namespace. |
| User systemd delegation | A transient user service with `Delegate=yes` started; systemd reported delegated controllers and accepted `MemoryMax=128M`, `CPUQuota=50%`, and `TasksMax=32`. The delegated service cgroup was owned by the user. |
| Linger | Still `no`; the user manager and its units do not outlive the login session. |

## Updated S1 decision

Bubblewrap can provide a promising restricted read-only candidate in this WSL environment: the minimal mount test hid the Windows mount and home directory, denied workspace writes, and blocked a network connection. A transient user unit can also receive bounded CPU, memory, and task settings. This supersedes the earlier conclusion that network namespace creation and cgroup delegation were unavailable through all available paths; direct `unshare --net` remains unavailable, but Bubblewrap successfully created its own network namespace.

This evidence is still only a feasibility probe. AppArmor enforcement remains absent; the test does not validate Engine/Worker IPC, descriptor inheritance, seccomp/NNP policy, adversarial path races, resource cleanup after forced termination, or a full Gateway-to-Supervisor lifecycle. Do not enable native tools yet. Continue S2–S5 against the actual candidate and repeat critical host-dependent checks on the intended Ubuntu reference deployment before publishing any native capability.

## Reproducible re-probe: 2026-12-11

Run `bash apps/gateway/native/spikes/s1-environment/run.sh` from WSL. The script prints the host fingerprint and runs disposable user-namespace, network-namespace, user-systemd service/scope, and Bubblewrap probes. It creates only a synthetic fixture under Linux `/tmp` and removes it on exit.

Observed on this run: Ubuntu 26.04.1 LTS, WSL2 kernel `6.18.58.1-microsoft-standard-WSL2`, Linux home on ext4, and the project on Windows `9p`. User namespaces succeeded; direct `unshare --net` remained denied. The user systemd manager was `running`; a bounded transient service, a `Delegate=yes` transient service, and a transient scope all started and exited successfully. Bubblewrap 0.11.1 successfully created user/PID/IPC/UTS/network namespaces, mounted the synthetic workspace read-only, and hid `/home/qingxuanjun` and `/mnt/c`. AppArmor still reports `N`; `Linger=no`.

This verifies the local Bubblewrap and systemd candidate paths more concretely than binary presence, but it does not prove resource limits under load, lifecycle cleanup after forced termination, descriptor isolation, NNP/Seccomp, or the intended reference host. S1 remains partial and native execution remains disabled.
