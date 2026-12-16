#!/usr/bin/env python3
"""Synthetic S4 gate probe; this is not the production Supervisor."""

import fcntl
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path

STATE_DIR = Path(os.environ["QORKBOT_S4_STATE_DIR"])
FIXTURE_DIR = Path(os.environ["QORKBOT_S4_FIXTURE_DIR"])
STATE_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
os.chmod(STATE_DIR, 0o700)


def fail(message, code=1):
    print(message, file=sys.stderr)
    raise SystemExit(code)


def safe_id(value):
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,40}", value):
        fail("invalid_execution_id")
    return value


def locked(execution_id, operation):
    execution_id = safe_id(execution_id)
    lock_path = STATE_DIR / f"{execution_id}.lock"
    state_path = STATE_DIR / f"{execution_id}.json"
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_CLOEXEC, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        state = json.loads(state_path.read_text()) if state_path.exists() else None
        return operation(state, state_path)
    finally:
        os.close(fd)


def atomic_write(path, state):
    fd, temp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=STATE_DIR)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            json.dump(state, output, sort_keys=True, separators=(",", ":"))
            output.write("\n")
            output.flush()
            os.fsync(output.fileno())
        os.replace(temp_name, path)
        dir_fd = os.open(STATE_DIR, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    finally:
        try:
            os.unlink(temp_name)
        except FileNotFoundError:
            pass


def issue(execution_id, worker, latest_start_ms):
    def operation(state, path):
        if state is not None:
            fail("anchor_key_already_registered", 20)
        latest = int(latest_start_ms)
        if latest <= int(time.time() * 1000):
            fail("latest_start_at_expired", 21)
        atomic_write(path, {
            "version": 1,
            "executionId": execution_id,
            "workerIdentity": worker,
            "resourceGroupKey": f"qorkbot-s4-{execution_id}",
            "latestStartAt": latest,
            "status": "issued",
            "startCount": 0,
            "unit": None,
        })
        print("issued")

    return locked(execution_id, operation)


def service_active(unit):
    result = subprocess.run(["systemctl", "--user", "is-active", "--quiet", unit], check=False)
    return result.returncode == 0


def unit_resource_live(unit):
    state = subprocess.run(["systemctl", "--user", "show", unit, "-p", "ActiveState", "--value"],
                           text=True, capture_output=True, check=False)
    if state.returncode == 0 and state.stdout.strip() in {"active", "activating", "deactivating"}:
        return True
    group = subprocess.run(["systemctl", "--user", "show", unit, "-p", "ControlGroup", "--value"],
                           text=True, capture_output=True, check=False)
    relative = group.stdout.strip()
    if group.returncode != 0 or not relative:
        return False
    proc_file = Path("/sys/fs/cgroup") / relative.lstrip("/") / "cgroup.procs"
    try:
        return bool(proc_file.read_text().strip())
    except FileNotFoundError:
        return False


def wait_unit_closed(unit, timeout_seconds):
    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        if not unit_resource_live(unit):
            return True
        time.sleep(0.05)
    return not unit_resource_live(unit)


def launch(execution_id, worker):
    def operation(state, path):
        now = int(time.time() * 1000)
        if not state or state["status"] != "issued":
            fail("authorization_not_issued_or_already_used", 22)
        if state["workerIdentity"] != worker:
            fail("worker_identity_mismatch", 23)
        if now > state["latestStartAt"]:
            state["status"] = "closed"
            state["closedReason"] = "latest_start_at_expired"
            state["closedAt"] = now
            atomic_write(path, state)
            fail("latest_start_at_expired", 21)

        # Consume and persist the start intent before asking systemd to create resources.
        state["status"] = "consumed"
        state["startIntent"] = True
        state["consumedAt"] = now
        state["unit"] = f"{state['resourceGroupKey']}.service"
        atomic_write(path, state)
        if os.environ.get("QORKBOT_S4_CRASH_AFTER_CONSUME") == "1":
            os._exit(99)

        unit = state["unit"]
        command = [
            "systemd-run", "--user", f"--unit={unit}", "--collect", "--slice=qorkbot-s4.slice",
            "--property=NoNewPrivileges=yes",
            "--property=MemoryMax=128M", "--property=MemorySwapMax=0", "--property=TasksMax=32",
            "--property=CPUQuota=50%", "--property=RuntimeMaxSec=25s", "--property=TimeoutStopSec=750ms",
            "--property=SendSIGKILL=yes", "--property=LimitNOFILE=64",
            "--property=KillMode=control-group", "--", "/usr/bin/python3",
            str(Path(__file__).with_name("seccomp_runner.py")), str(FIXTURE_DIR),
        ]
        environment = dict(os.environ)
        environment["S4_SYNTHETIC_SECRET"] = "fixture-secret-must-not-cross"
        result = subprocess.run(command, env=environment, text=True, capture_output=True, check=False)
        if result.returncode != 0:
            state["status"] = "unknown"
            state["startError"] = result.stderr[-2048:]
            atomic_write(path, state)
            fail("systemd_bubblewrap_start_failed", 24)

        state["startCount"] += 1
        state["startedAt"] = int(time.time() * 1000)
        atomic_write(path, state)
        if not service_active(unit):
            state["status"] = "unknown"
            state["startError"] = "transient service was not active after systemd-run returned"
            atomic_write(path, state)
            fail("service_not_active_after_start", 25)
        print(unit)

    return locked(execution_id, operation)


def revoke(execution_id):
    def operation(state, path):
        if not state:
            fail("execution_anchor_missing", 26)
        if state["status"] == "closed":
            print("already_closed")
            return
        if state["status"] == "unknown":
            state["status"] = "manual_review"
            state["recoveryReason"] = "start_outcome_unknown_no_replay"
            atomic_write(path, state)
            fail("manual_review_required", 27)
        if state["status"] == "consumed" and state["startCount"] == 0:
            state["status"] = "manual_review"
            state["recoveryReason"] = "consumed_start_intent_unresolved_no_replay"
            atomic_write(path, state)
            fail("manual_review_required", 27)
        state["status"] = "revoking"
        state["revokedAt"] = int(time.time() * 1000)
        atomic_write(path, state)
        unit = state.get("unit")
        if unit and unit_resource_live(unit):
            stopped = subprocess.run(["systemctl", "--user", "stop", "--no-block", unit], text=True, capture_output=True, check=False)
            if stopped.returncode != 0:
                state["status"] = "manual_review"
                state["recoveryReason"] = "systemd_stop_failed"
                state["stopError"] = stopped.stderr[-2048:]
                atomic_write(path, state)
                fail("resource_stop_unverified", 28)
        if unit and not wait_unit_closed(unit, 3):
            killed = subprocess.run(["systemctl", "--user", "kill", "--signal=SIGKILL", unit], text=True, capture_output=True, check=False)
            if killed.returncode == 0:
                subprocess.run(["systemctl", "--user", "stop", "--no-block", unit], check=False)
        if unit and not wait_unit_closed(unit, 5):
            state["status"] = "manual_review"
            state["recoveryReason"] = "service_still_active_after_stop"
            atomic_write(path, state)
            fail("resource_stop_unverified", 28)

        state["status"] = "closed"
        state["closedAt"] = int(time.time() * 1000)
        state["closureEvidence"] = {
            "launchAuthorizationInvalidated": True,
            "noPendingLaunchActions": True,
            "systemdUnitInactive": True,
            "resourceGroupKey": state["resourceGroupKey"],
        }
        atomic_write(path, state)
        print("closed")

    return locked(execution_id, operation)


def show(execution_id):
    def operation(state, _path):
        if not state:
            fail("execution_anchor_missing", 26)
        print(json.dumps(state, sort_keys=True))

    return locked(execution_id, operation)


if len(sys.argv) < 3:
    fail("usage: gate.py issue|launch|revoke|show EXECUTION_ID [WORKER|LATEST_START_MS]")
mode, execution_id = sys.argv[1:3]
if mode == "issue" and len(sys.argv) == 5:
    issue(execution_id, sys.argv[3], sys.argv[4])
elif mode == "launch" and len(sys.argv) == 4:
    launch(execution_id, sys.argv[3])
elif mode == "revoke" and len(sys.argv) == 3:
    revoke(execution_id)
elif mode == "show" and len(sys.argv) == 3:
    show(execution_id)
else:
    fail("invalid_command_arguments")
