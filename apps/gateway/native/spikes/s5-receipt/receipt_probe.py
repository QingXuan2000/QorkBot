#!/usr/bin/env python3
"""Synthetic protected-receipt durability and bounded-volume probe."""

import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

CONTROL_DIR = Path(sys.argv[1])
SPOOL = Path("/tmp/s5-receipts")
RECEIPT_PATH = SPOOL / "exec-fixture.receipt"
DATABASE = CONTROL_DIR / "control.sqlite"
RECEIPT = {
    "version": 1,
    "executionId": "exec-fixture",
    "requestId": "request-fixture",
    "anchorDigest": "a" * 64,
    "profileDigest": "b" * 64,
    "outcome": "succeeded",
    "effectStatus": "none",
    "result": {"text": "synthetic result"},
    "evidenceReferences": ["evidence-fixture"],
    "createdAt": 1,
}
RECEIPT_BYTES = (json.dumps(RECEIPT, sort_keys=True, separators=(",", ":")) + "\n").encode()
RECEIPT_DIGEST = hashlib.sha256(RECEIPT_BYTES).hexdigest()


def db():
    connection = sqlite3.connect(DATABASE, timeout=5)
    connection.execute("PRAGMA journal_mode=WAL")
    connection.execute("PRAGMA synchronous=FULL")
    connection.execute("""CREATE TABLE IF NOT EXISTS imported_receipts (
      execution_id TEXT PRIMARY KEY, digest TEXT NOT NULL, adopted INTEGER NOT NULL DEFAULT 0,
      unresolved_refs INTEGER NOT NULL DEFAULT 1
    ) STRICT""")
    connection.execute("""CREATE TABLE IF NOT EXISTS evidence (
      evidence_id TEXT PRIMARY KEY, execution_id TEXT NOT NULL REFERENCES imported_receipts(execution_id)
    ) STRICT""")
    connection.commit()
    return connection


def fsync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def persist(crash_at=None):
    SPOOL.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, temp_name = tempfile.mkstemp(prefix=".receipt-", dir=SPOOL)
    temp_path = Path(temp_name)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(RECEIPT_BYTES)
            stream.flush()
            os.fsync(stream.fileno())
        if crash_at == "after_file_fsync":
            os._exit(81)
        os.replace(temp_path, RECEIPT_PATH)
        if crash_at == "after_rename":
            os._exit(82)
        fsync_directory(SPOOL)
        if crash_at == "after_directory_fsync":
            os._exit(83)
    finally:
        try:
            temp_path.unlink()
        except FileNotFoundError:
            pass


def import_receipt(crash_at=None):
    raw = RECEIPT_PATH.read_bytes()
    value = json.loads(raw)
    if value != RECEIPT or hashlib.sha256(raw).hexdigest() != RECEIPT_DIGEST:
        raise ValueError("receipt_identity_or_digest_invalid")
    connection = db()
    try:
        connection.execute("BEGIN IMMEDIATE")
        row = connection.execute(
            "SELECT digest FROM imported_receipts WHERE execution_id = ?",
            (value["executionId"],),
        ).fetchone()
        if row is None:
            connection.execute(
                "INSERT INTO imported_receipts(execution_id, digest) VALUES (?, ?)",
                (value["executionId"], RECEIPT_DIGEST),
            )
            connection.execute(
                "INSERT INTO evidence(evidence_id, execution_id) VALUES (?, ?)",
                ("evidence-fixture", value["executionId"]),
            )
        elif row[0] != RECEIPT_DIGEST:
            raise ValueError("receipt_replay_digest_conflict")
        connection.commit()
        if crash_at == "after_commit":
            os._exit(84)
        print("durable_commit_ack")
    finally:
        connection.close()


def counts():
    connection = db()
    try:
        imported = connection.execute("SELECT count(*) FROM imported_receipts").fetchone()[0]
        evidence = connection.execute("SELECT count(*) FROM evidence").fetchone()[0]
        return imported, evidence
    finally:
        connection.close()


def maybe_delete():
    connection = db()
    try:
        state = connection.execute(
            "SELECT adopted, unresolved_refs FROM imported_receipts WHERE execution_id = ?",
            (RECEIPT["executionId"],),
        ).fetchone()
    finally:
        connection.close()
    if state == (1, 0):
        RECEIPT_PATH.unlink()
        fsync_directory(SPOOL)
        return True
    return False


def child(mode, stage=None):
    if mode == "persist":
        persist(stage)
    elif mode == "import":
        import_receipt(stage)
    else:
        raise ValueError("unknown_child_mode")


def spawn(mode, stage=None):
    args = [sys.executable, __file__, str(CONTROL_DIR), "--child", mode]
    if stage:
        args.append(stage)
    return subprocess.run(args, text=True, capture_output=True, check=False)


def run():
    SPOOL.mkdir(mode=0o700, parents=True, exist_ok=True)
    connection = db()
    connection.close()

    result = spawn("persist", "after_file_fsync")
    assert result.returncode == 81 and not RECEIPT_PATH.exists()
    print("crash_after_file_fsync=partial_temp_not_importable")

    result = spawn("persist", "after_rename")
    assert result.returncode == 82 and RECEIPT_PATH.exists()
    assert hashlib.sha256(RECEIPT_PATH.read_bytes()).hexdigest() == RECEIPT_DIGEST
    print("crash_after_atomic_rename=receipt_recovered_after_process_restart")

    result = spawn("persist")
    assert result.returncode == 0 and RECEIPT_PATH.exists()
    assert RECEIPT_PATH.stat().st_mode & 0o777 == 0o600
    assert hashlib.sha256(RECEIPT_PATH.read_bytes()).hexdigest() == RECEIPT_DIGEST
    print("receipt_persist=file_fsync_rename_directory_fsync_mode_0600")

    original = RECEIPT_PATH.read_bytes()
    RECEIPT_PATH.write_bytes(original[:-2] + b"!\n")
    result = spawn("import")
    assert result.returncode != 0
    RECEIPT_PATH.write_bytes(original)
    print("tampered_receipt_import=rejected")

    result = spawn("import", "after_commit")
    assert result.returncode == 84
    imported, evidence = counts()
    assert (imported, evidence) == (1, 1)
    result = spawn("import")
    assert result.returncode == 0 and result.stdout.strip() == "durable_commit_ack"
    result = spawn("import")
    assert result.returncode == 0
    assert counts() == (1, 1)
    print("crash_after_sqlite_commit=restart_ack_idempotent_import=pass")

    assert not maybe_delete() and RECEIPT_PATH.exists()
    connection = db()
    connection.execute("UPDATE imported_receipts SET adopted = 1 WHERE execution_id = ?", (RECEIPT["executionId"],))
    connection.commit()
    connection.close()
    assert not maybe_delete() and RECEIPT_PATH.exists()
    connection = db()
    connection.execute("UPDATE imported_receipts SET unresolved_refs = 0 WHERE execution_id = ?", (RECEIPT["executionId"],))
    connection.commit()
    connection.close()
    assert maybe_delete() and not RECEIPT_PATH.exists()
    print("receipt_delete_requires_adoption_and_zero_unresolved_refs=pass")

    spool_stat = os.statvfs(SPOOL)
    spool_capacity = spool_stat.f_blocks * spool_stat.f_frsize
    payload = b"x" * (1024 * 1024)
    for category in ("temporary-files", "diagnostic-logs", "synthetic-workspace"):
        category_dir = Path("/tmp") / f"s5-{category}"
        category_dir.mkdir(mode=0o700)
        category_file = category_dir / "fixture.bin"
        category_fd = os.open(category_file, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        try:
            os.write(category_fd, b"f" * (128 * 1024))
            os.fsync(category_fd)
        finally:
            os.close(category_fd)
    fill_path = SPOOL / "capacity-fill.bin"
    fd = os.open(fill_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    exhausted = False
    try:
        while True:
            try:
                os.write(fd, payload)
            except OSError as error:
                if error.errno != 28:  # ENOSPC
                    raise
                exhausted = True
                break
    finally:
        os.close(fd)
    assert exhausted
    try:
        persist()
        raise AssertionError("receipt write unexpectedly succeeded on full tmpfs")
    except OSError as error:
        assert error.errno == 28
    assert not RECEIPT_PATH.exists()

    connection = db()
    connection.execute("BEGIN IMMEDIATE")
    connection.execute("INSERT INTO imported_receipts(execution_id, digest) VALUES (?, ?)", ("capacity-control-plane", "c" * 64))
    connection.commit()
    assert connection.execute("SELECT count(*) FROM imported_receipts").fetchone()[0] == 2
    connection.close()
    fill_path.unlink()
    fsync_directory(SPOOL)
    print(f"bounded_tmpfs_capacity={spool_capacity}_bytes exhausted=ENOSPC receipt_rejected=pass ext4_control_db_commit_while_full=pass")


if __name__ == "__main__":
    if len(sys.argv) >= 4 and sys.argv[2] == "--child":
        child(sys.argv[3], sys.argv[4] if len(sys.argv) >= 5 else None)
    else:
        run()
