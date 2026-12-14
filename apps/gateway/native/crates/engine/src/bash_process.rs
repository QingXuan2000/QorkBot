//! Process adapter for the Supervisor's disposable Bash profile only.
//! Child stdio never inherits the Engine's JSONL descriptors.
use super::BashWorkspace;
use qorkbot_bash::Host;
use std::collections::BTreeMap;
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::process::CommandExt;
use std::os::unix::process::ExitStatusExt;
use std::process::{Command, Stdio};

type Result<T> = std::result::Result<T, &'static str>;
const LIMIT: usize = 65536;

pub(super) fn check_control() -> Result<()> {
    // systemd-run --pipe forwards EOF when Supervisor closes its input.
    let mut fd = libc::pollfd {
        fd: 0,
        events: libc::POLLIN,
        revents: 0,
    };
    // SAFETY: fd is a single initialized poll descriptor.
    if unsafe { libc::poll(&mut fd, 1, 0) } < 0 {
        return Err("bash_control_failed");
    }
    if fd.revents != 0 {
        return Err("bash_cancelled");
    }
    Ok(())
}

fn nonblocking(pipe: &impl AsRawFd) -> Result<()> {
    // SAFETY: the caller owns the pipe throughout both calls.
    unsafe {
        let fd = pipe.as_raw_fd();
        let flags = libc::fcntl(fd, libc::F_GETFL);
        if flags < 0 || libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) < 0 {
            return Err("bash_pipe_failed");
        }
    }
    Ok(())
}

fn receive(pipe: &mut impl Read, buf: &mut Vec<u8>) -> Result<bool> {
    let mut block = [0; 8192];
    match pipe.read(&mut block) {
        Ok(0) => Ok(true),
        Ok(n) if buf.len() + n <= LIMIT => {
            buf.extend_from_slice(&block[..n]);
            Ok(false)
        }
        Ok(_) => Err("bash_output_limit"),
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
            ) =>
        {
            Ok(false)
        }
        Err(_) => Err("bash_pipe_failed"),
    }
}

pub(super) fn run(
    host: &BashWorkspace<'_>,
    argv: &[String],
    input: &str,
    environment: &BTreeMap<String, String>,
    search_path: &str,
    errors: &mut String,
) -> Result<(String, u8)> {
    run_at(host, argv, input, environment, search_path, "", 0o022, errors)
}

pub(super) fn run_at(
    host: &BashWorkspace<'_>,
    argv: &[String],
    input: &str,
    environment: &BTreeMap<String, String>,
    search_path: &str,
    cwd: &str,
    umask: u32,
    errors: &mut String,
) -> Result<(String, u8)> {
    host.checkpoint()?;
    let environment_bytes: usize = environment.iter().map(|(name, value)| name.len() + value.len()).sum();
    if environment_bytes > LIMIT { return Err("bash_environment_limit"); }
    let Some(program) = host.resolve_external_at(
        &argv[0],
        search_path,
        cwd,
    )? else {
        if errors.len() + argv[0].len() + 24 > LIMIT {
            return Err("bash_output_limit");
        }
        errors.push_str(&format!("{}: command not found\n", argv[0]));
        return Ok((String::new(), 127));
    };
    let directory_fd = super::open_workspace_directory(host.0, if cwd.is_empty() { "." } else { cwd })
        .map_err(|_| "path_denied")?;
    let directory_fd_number = directory_fd.as_raw_fd();
    let mut command = Command::new(&program);
    command.arg0(&argv[0]).args(&argv[1..]).current_dir(host.0).env_clear()
        .env("PATH", "/opt/node/bin:/usr/bin:/bin")
        .env("HOME", "/tmp")
        .env("LANG", "C.UTF-8");
    unsafe {
        command.pre_exec(move || {
            if libc::fchdir(directory_fd_number) != 0 { return Err(io::Error::last_os_error()); }
            libc::umask((umask & 0o777) as libc::mode_t);
            Ok(())
        });
    }
    for (name, value) in environment {
        let bytes = name.as_bytes();
        if bytes.is_empty() || !(bytes[0] == b'_' || bytes[0].is_ascii_alphabetic())
            || !bytes[1..].iter().all(|byte| *byte == b'_' || byte.is_ascii_alphanumeric())
            || value.contains('\0') {
            return Err("bash_invalid_environment");
        }
        command.env(name, value);
    }
    let mut child = match command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn() {
        Ok(c) => c,
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied
            ) =>
        {
            if errors.len() + argv[0].len() + 48 > LIMIT {
                return Err("bash_output_limit");
            }
            errors.push_str(&format!("{}: {}\n", argv[0], e));
            return Ok((
                String::new(),
                if e.kind() == io::ErrorKind::NotFound {
                    127
                } else {
                    126
                },
            ));
        }
        Err(_) => return Err("bash_spawn_failed"),
    };
    let result = (|| {
        let mut stdin = child.stdin.take();
        let mut stdout = child.stdout.take().ok_or("bash_pipe_failed")?;
        let mut stderr = child.stderr.take().ok_or("bash_pipe_failed")?;
        nonblocking(&stdout)?;
        nonblocking(&stderr)?;
        if let Some(p) = &stdin {
            nonblocking(p)?;
        }
        let mut pending = input.as_bytes();
        let (mut out, mut err) = (Vec::new(), Vec::new());
        loop {
            host.checkpoint()?;
            if pending.is_empty() {
                stdin = None;
            }
            if let Some(p) = &mut stdin {
                match p.write(pending) {
                    Ok(n) => pending = &pending[n..],
                    Err(e) if e.kind() == io::ErrorKind::BrokenPipe => stdin = None,
                    Err(e)
                        if matches!(
                            e.kind(),
                            io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                        ) => {}
                    Err(_) => return Err("bash_pipe_failed"),
                }
            }
            let done_out = receive(&mut stdout, &mut out)?;
            let done_err = receive(&mut stderr, &mut err)?;
            if err.len() + errors.len() > LIMIT {
                return Err("bash_output_limit");
            }
            if done_out && done_err {
                if let Some(status) = child.try_wait().map_err(|_| "bash_wait_failed")? {
                    errors.push_str(std::str::from_utf8(&err).map_err(|_| "bash_invalid_utf8")?);
                    let code = status
                        .code()
                        .unwrap_or_else(|| 128 + status.signal().unwrap_or(0));
                    return Ok((
                        String::from_utf8(out).map_err(|_| "bash_invalid_utf8")?,
                        code as u8,
                    ));
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
    })();
    if result.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    result
}
