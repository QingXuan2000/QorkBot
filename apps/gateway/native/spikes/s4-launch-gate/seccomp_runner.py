#!/usr/bin/env python3
"""Apply a narrow cBPF deny-list inside Bubblewrap after namespace setup."""

import ctypes
import ctypes.util
import errno
import os
import subprocess
import sys


DENIED_SYSCALLS = (
    "mount",
    "umount2",
    "pivot_root",
    "unshare",
    "setns",
    "sethostname",
    "setdomainname",
    "ptrace",
    "bpf",
    "keyctl",
    "perf_event_open",
    "reboot",
    "init_module",
    "delete_module",
    "kexec_load",
)


def fail(message):
    print(message, file=sys.stderr)
    raise SystemExit(70)


def build_filter():
    library_path = ctypes.util.find_library("seccomp")
    if not library_path:
        fail("libseccomp_unavailable")
    seccomp = ctypes.CDLL(library_path, use_errno=True)
    seccomp.seccomp_init.argtypes = [ctypes.c_uint32]
    seccomp.seccomp_init.restype = ctypes.c_void_p
    seccomp.seccomp_release.argtypes = [ctypes.c_void_p]
    seccomp.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    seccomp.seccomp_syscall_resolve_name.restype = ctypes.c_int
    seccomp.seccomp_rule_add.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint]
    seccomp.seccomp_export_bpf.argtypes = [ctypes.c_void_p, ctypes.c_int]
    seccomp.seccomp_export_bpf.restype = ctypes.c_int

    allow = 0x7FFF0000
    deny_operation = 0x00050000 | errno.EPERM
    context = seccomp.seccomp_init(allow)
    if not context:
        fail("seccomp_init_failed")
    descriptor = os.memfd_create("qorkbot-s4-seccomp", os.MFD_CLOEXEC)
    try:
        resolved = []
        for name in DENIED_SYSCALLS:
            number = seccomp.seccomp_syscall_resolve_name(name.encode())
            if number < 0:
                fail("seccomp_syscall_unavailable:" + name)
            result = seccomp.seccomp_rule_add(context, deny_operation, number, 0)
            if result != 0:
                fail("seccomp_rule_add_failed:" + name + ":" + str(result))
            resolved.append(name)
        if seccomp.seccomp_export_bpf(context, descriptor) != 0:
            fail("seccomp_export_bpf_failed")
        os.lseek(descriptor, 0, os.SEEK_SET)
        return seccomp, context, descriptor, resolved
    except BaseException:
        os.close(descriptor)
        seccomp.seccomp_release(context)
        raise


def verify_unfiltered_control():
    command = [
        "bwrap",
        "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-net",
        "--uid", "0", "--gid", "0", "--cap-drop", "ALL",
        "--ro-bind", "/usr", "/usr",
        "--symlink", "usr/bin", "/bin",
        "--symlink", "usr/lib", "/lib",
        "--symlink", "usr/lib64", "/lib64",
        "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
        "--clearenv", "--setenv", "PATH", "/usr/bin:/bin",
        "--", "/usr/bin/python3", "-c",
        "import ctypes; libc=ctypes.CDLL(None,use_errno=True); rc=libc.ptrace(0,0,None,None); print(rc); raise SystemExit(0 if rc==0 else 71)",
    ]
    result = subprocess.run(command, env={"PATH": "/usr/bin:/bin"}, text=True, capture_output=True, check=False)
    if result.returncode != 0 or result.stdout.strip() != "0":
        fail("seccomp_positive_control_failed:" + result.stderr[-512:])
    print("positive_control=ptrace_traceme_allowed_without_filter")


def main():
    if len(sys.argv) != 2:
        fail("expected_fixture_directory")
    fixture = os.path.abspath(sys.argv[1])
    verify_unfiltered_control()
    seccomp, context, descriptor, denied = build_filter()
    command = [
        "bwrap",
        "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-net",
        "--uid", "0", "--gid", "0", "--cap-drop", "ALL",
        "--seccomp", str(descriptor),
        "--ro-bind", "/usr", "/usr",
        "--symlink", "usr/bin", "/bin",
        "--symlink", "usr/lib", "/lib",
        "--symlink", "usr/lib64", "/lib64",
        "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
        "--dir", "/workspace", "--ro-bind", fixture, "/workspace",
        "--chdir", "/workspace", "--clearenv",
        "--setenv", "PATH", "/usr/bin:/bin",
        "--", "/usr/bin/bash", "/workspace/probe.sh",
    ]
    try:
        result = subprocess.run(command, env={"PATH": "/usr/bin:/bin"}, pass_fds=(descriptor,), check=False)
    finally:
        os.close(descriptor)
        seccomp.seccomp_release(context)
    if result.returncode != 0:
        fail("bubblewrap_seccomp_payload_failed:" + str(result.returncode))
    print("payload_seccomp=active deny_rules=" + ",".join(denied))


if __name__ == "__main__":
    main()
