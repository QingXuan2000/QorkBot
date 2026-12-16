#!/usr/bin/env python3
"""Synthetic single-file mutation contract probe for S6."""

import errno
import hashlib
import json
import os
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

WORKSPACE = Path(sys.argv[1])
STATE = WORKSPACE.parent
PLANS = STATE / "plans"
RECEIPTS = STATE / "receipts"
TARGET = WORKSPACE / "fixture.txt"
XATTR = "user.qorkbot.synthetic"


class ManualReview(Exception):
    pass


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def digest(value):
    return hashlib.sha256(value).hexdigest()


def write_atomic(directory, name, data, mode=0o600):
    fd, temp_name = tempfile.mkstemp(prefix=".pending-", dir=directory)
    temp = Path(temp_name)
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, directory / name)
        fsync_dir(directory)
    finally:
        try:
            temp.unlink()
        except FileNotFoundError:
            pass


def fsync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def metadata(path, st):
    try:
        attrs = os.listxattr(path, follow_symlinks=False)
    except OSError as error:
        raise ManualReview(f"xattr_list_failed:{error.errno}") from error
    unsupported = sorted(name for name in attrs if not name.startswith("user."))
    if unsupported:
        raise ManualReview("unsupported_xattr_namespace")
    values = {}
    for name in sorted(attrs):
        try:
            values[name] = os.getxattr(path, name, follow_symlinks=False).hex()
        except OSError as error:
            raise ManualReview(f"xattr_read_failed:{error.errno}") from error
    return {
        "mode": stat.S_IMODE(st.st_mode),
        "uid": st.st_uid,
        "gid": st.st_gid,
        "xattrs": values,
    }


def snapshot(path):
    try:
        before = os.lstat(path)
    except FileNotFoundError:
        return {"exists": False, "parent": parent_identity(path.parent)}
    if stat.S_ISLNK(before.st_mode):
        raise ManualReview("symlink_target_unsupported")
    if not stat.S_ISREG(before.st_mode):
        raise ManualReview("non_regular_target_unsupported")
    if before.st_nlink != 1:
        raise ManualReview("hard_link_target_unsupported")
    fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
    try:
        opened = os.fstat(fd)
        if (opened.st_dev, opened.st_ino) != (before.st_dev, before.st_ino):
            raise ManualReview("target_changed_during_snapshot")
        chunks = []
        while True:
            block = os.read(fd, 1024 * 1024)
            if not block:
                break
            chunks.append(block)
        content = b"".join(chunks)
    finally:
        os.close(fd)
    meta = metadata(path, before)
    return {
        "exists": True,
        "parent": parent_identity(path.parent),
        "device": before.st_dev,
        "inode": before.st_ino,
        "linkCount": before.st_nlink,
        "mtimeNs": before.st_mtime_ns,
        "ctimeNs": before.st_ctime_ns,
        "size": before.st_size,
        "contentDigest": digest(content),
        "metadata": meta,
        "metadataDigest": digest(canonical(meta)),
    }


def parent_identity(path):
    st = os.stat(path, follow_symlinks=False)
    if not stat.S_ISDIR(st.st_mode):
        raise ManualReview("parent_not_directory")
    return {"device": st.st_dev, "inode": st.st_ino}


def expected_meta(before, mode=None):
    if before["exists"]:
        current = before["metadata"]
        return {
            "mode": current["mode"] if mode is None else mode,
            "uid": current["uid"],
            "gid": current["gid"],
            "xattrs": current["xattrs"],
        }
    return {"mode": 0o640 if mode is None else mode, "uid": os.getuid(), "gid": os.getgid(), "xattrs": {}}


def persist_plan(plan_id, value):
    PLANS.mkdir(mode=0o700, exist_ok=True)
    write_atomic(PLANS, f"{plan_id}.json", canonical(value))
    ack = {"planId": plan_id, "planDigest": digest(canonical(value)), "durable": True}
    write_atomic(PLANS, f"{plan_id}.ack", canonical(ack))
    return ack


def apply(plan_id, contents, *, mode=None, external=None, stop_after_ack=False):
    before = snapshot(TARGET)
    after_digest = digest(contents)
    target_meta = expected_meta(before, mode)
    if before["exists"] and before["contentDigest"] == after_digest and before["metadata"] == target_meta:
        return {"status": "noop", "before": before, "after": before}

    plan = {
        "version": 1,
        "executionId": f"execution-{plan_id}",
        "requestId": f"request-{plan_id}",
        "profileDigest": "b" * 64,
        "target": str(TARGET.relative_to(WORKSPACE)),
        "before": before,
        "after": {"contentDigest": after_digest, "metadata": target_meta},
    }
    ack = persist_plan(plan_id, plan)
    if stop_after_ack:
        os._exit(91)
    if external is not None:
        subprocess.run(
            [sys.executable, "-c", "import os,sys; p=sys.argv[1]; open(p,'wb').write(sys.argv[2].encode()); os.fsync(os.open(p,os.O_RDONLY))", str(TARGET), external],
            check=True,
        )

    current = snapshot(TARGET)
    if current != before or ack["planDigest"] != digest(canonical(plan)):
        raise ManualReview("target_or_plan_changed_after_ack")

    fd, temp_name = tempfile.mkstemp(prefix=".qorkbot-mutation-", dir=WORKSPACE)
    temp = Path(temp_name)
    try:
        os.fchmod(fd, target_meta["mode"])
        if (os.fstat(fd).st_uid, os.fstat(fd).st_gid) != (target_meta["uid"], target_meta["gid"]):
            os.fchown(fd, target_meta["uid"], target_meta["gid"])
        with os.fdopen(fd, "wb") as stream:
            stream.write(contents)
            stream.flush()
            os.fsync(stream.fileno())
        for name, value in target_meta["xattrs"].items():
            os.setxattr(temp, name, bytes.fromhex(value), follow_symlinks=False)
        fd = os.open(temp, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
        if os.stat(temp, follow_symlinks=False).st_dev != os.stat(WORKSPACE).st_dev:
            raise ManualReview("temporary_file_crossed_filesystem")
        if snapshot(TARGET) != before:
            raise ManualReview("target_changed_before_replace")
        os.replace(temp, TARGET)
        fsync_dir(WORKSPACE)
    finally:
        try:
            temp.unlink()
        except FileNotFoundError:
            pass

    after = snapshot(TARGET)
    if after["contentDigest"] != after_digest or after["metadata"] != target_meta:
        raise ManualReview("post_replace_state_mismatch")
    receipt = {
        "version": 1,
        "executionId": plan["executionId"],
        "requestId": plan["requestId"],
        "profileDigest": plan["profileDigest"],
        "target": plan["target"],
        "before": before,
        "after": after,
        "appliedMarker": True,
    }
    RECEIPTS.mkdir(mode=0o700, exist_ok=True)
    write_atomic(RECEIPTS, f"{plan_id}.json", canonical(receipt))
    return {"status": "applied", "before": before, "after": after, "receipt": receipt}


def main():
    WORKSPACE.mkdir(mode=0o700, parents=True, exist_ok=True)
    PLANS.mkdir(mode=0o700, exist_ok=True)
    RECEIPTS.mkdir(mode=0o700, exist_ok=True)
    if os.stat(WORKSPACE).st_dev != os.stat(STATE).st_dev:
        raise AssertionError("workspace fixture and temp file are not on the same filesystem")

    try:
        os.setxattr(WORKSPACE, XATTR, b"directory-metadata-fixture", follow_symlinks=False)
        os.removexattr(WORKSPACE, XATTR, follow_symlinks=False)
    except OSError as error:
        raise AssertionError(f"required user xattr support unavailable: {error}") from error

    TARGET.write_bytes(b"before-state\n")
    TARGET.chmod(0o640)
    os.setxattr(TARGET, XATTR, b"preserve-me", follow_symlinks=False)
    initial = snapshot(TARGET)
    no_op = apply("noop", b"before-state\n")
    assert no_op["status"] == "noop" and snapshot(TARGET) == initial
    print("same_content_and_metadata=noop_inode_unchanged=pass")

    ack_exit = subprocess.run([sys.executable, __file__, str(WORKSPACE), "--crash-after-ack"], check=False)
    assert ack_exit.returncode == 91 and TARGET.read_bytes() == b"before-state\n"
    print("durable_plan_and_ack_precede_target_change=pass")

    applied = apply("controlled", b"after-state\n")
    assert applied["status"] == "applied"
    assert applied["after"]["device"] == applied["before"]["device"]
    assert applied["after"]["inode"] != applied["before"]["inode"]
    assert applied["after"]["metadata"] == initial["metadata"]
    assert applied["after"]["parent"] == applied["before"]["parent"]
    print("same_filesystem_atomic_replace=file_fsync_parent_fsync_mode_uid_gid_user_xattrs=pass")

    before_external = snapshot(TARGET)
    try:
        apply("external-content", b"qorkbot-content\n", external="external-content\n")
        raise AssertionError("external content write was not detected")
    except ManualReview as error:
        assert str(error) == "target_or_plan_changed_after_ack"
    assert TARGET.read_bytes() == b"external-content\n"
    print("external_content_write=manual_review_no_overwrite")

    TARGET.write_bytes(b"stable-content\n")
    TARGET.chmod(0o640)
    os.setxattr(TARGET, XATTR, b"preserve-me", follow_symlinks=False)
    before_metadata = snapshot(TARGET)
    try:
        apply("external-metadata", b"new-content\n", external="stable-content\n")
        raise AssertionError("external metadata write was not detected")
    except ManualReview:
        pass
    assert snapshot(TARGET)["metadata"] == before_metadata["metadata"]
    print("external_metadata_conflict=manual_review")

    link = WORKSPACE / "link.txt"
    link.symlink_to(TARGET)
    try:
        snapshot(link)
        raise AssertionError("symlink target was accepted")
    except ManualReview as error:
        assert str(error) == "symlink_target_unsupported"
    link.unlink()
    hardlink = WORKSPACE / "hardlink.txt"
    os.link(TARGET, hardlink)
    try:
        snapshot(TARGET)
        raise AssertionError("hard-linked target was accepted")
    except ManualReview as error:
        assert str(error) == "hard_link_target_unsupported"
    hardlink.unlink()
    print("symlink_and_hardlink_targets=manual_review")

    foreign_fd, foreign_name = tempfile.mkstemp(prefix="qorkbot-s6-foreign-", dir="/tmp")
    os.close(foreign_fd)
    foreign = Path(foreign_name)
    foreign.write_bytes(b"cross-device\n")
    try:
        os.replace(foreign, WORKSPACE / "cross-device.txt")
        raise AssertionError("cross-filesystem replace unexpectedly succeeded")
    except OSError as error:
        assert error.errno == errno.EXDEV
    finally:
        foreign.unlink(missing_ok=True)
    print("cross_filesystem_replace=EXDEV_rejected_target_unchanged")

    print("S6 synthetic single-file mutation probe passed; this probe does not establish production controlled-write exclusivity.")


if __name__ == "__main__":
    if len(sys.argv) >= 3 and sys.argv[2] == "--crash-after-ack":
        WORKSPACE = Path(sys.argv[1])
        STATE = WORKSPACE.parent
        PLANS = STATE / "plans"
        RECEIPTS = STATE / "receipts"
        apply("ack-crash", b"never-applied\n", stop_after_ack=True)
    elif len(sys.argv) >= 3 and sys.argv[2] == "--external-write":
        Path(sys.argv[1]).write_bytes(sys.argv[3].encode())
    else:
        main()
