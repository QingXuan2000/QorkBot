mod bash_process;
use qorkbot_engine::{
    mutation_ack_digest, mutation_plan_digest, parse_message, MessageType, ProtocolMessage,
    MAX_FRAME_BYTES, PROTOCOL_VERSION,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::io::{self, BufRead, BufReader, BufWriter, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd, OwnedFd};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
#[cfg(test)]
use std::sync::atomic::{AtomicU64, Ordering};

const MAX_READ_BYTES: u64 = 65_536;
const MAX_LIST_ENTRIES: usize = 128;
const MAX_LIST_SCAN_ENTRIES: usize = 1024;
const MAX_GLOB_MATCHES: usize = 128;
const MAX_GLOB_SCAN_ENTRIES: usize = 4096;
const MAX_GLOB_PATTERN_BYTES: usize = 512;
const MAX_GREP_MATCHES: usize = 128;
const MAX_GREP_SCAN_ENTRIES: usize = 4096;
const MAX_GREP_PATTERN_BYTES: usize = 512;
const MAX_GREP_TOTAL_BYTES: usize = 8 * 1024 * 1024;
const MAX_GREP_LINE_BYTES: usize = 8192;
const MAX_REQUEST_IDS: usize = 4096;
const MAX_MUTATION_BYTES: usize = 65_536;
const WORKSPACE_ROOT: &str = "/workspace/bot";
#[cfg(test)]
static MUTATION_TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
struct EngineSession {
    binding: Option<ProtocolMessage<Value>>,
    seen_request_ids: HashSet<String>,
    launch_attempted: bool,
    pending_mutation_plan_digest: Option<String>,
    mutation_ack_consumed: bool,
}

impl EngineSession {
    fn admit(&mut self, message: &ProtocolMessage<Value>) -> Result<(), &'static str> {
        if self.seen_request_ids.contains(&message.envelope.request_id) {
            return Err("duplicate_request");
        }
        if self.seen_request_ids.len() >= MAX_REQUEST_IDS {
            return Err("request_window_exhausted");
        }
        self.seen_request_ids
            .insert(message.envelope.request_id.clone());

        if let Some(binding) = &self.binding {
            let left = &binding.envelope;
            let right = &message.envelope;
            if left.execution_id != right.execution_id
                || left.worker_identity != right.worker_identity
                || left.bot_id != right.bot_id
                || left.run_id != right.run_id
                || left.tool_call_id != right.tool_call_id
                || left.purpose != right.purpose
                || left.permission_profile_id != right.permission_profile_id
                || left.permission_digest != right.permission_digest
                || left.sandbox_profile_digest != right.sandbox_profile_digest
            {
                return Err("execution_identity_mismatch");
            }
        } else {
            self.binding = Some(message.clone());
        }

        if message.message_type == MessageType::ExecutionLaunch {
            if self.launch_attempted {
                return Err("launch_authorization_already_used");
            }
            // A launch attempt is single-use even when dispatch fails or the reply is lost.
            self.launch_attempted = true;
        }
        if message.message_type == MessageType::ExecutionMutationAck {
            if self.mutation_ack_consumed {
                return Err("mutation_ack_replayed");
            }
            let expected = self
                .pending_mutation_plan_digest
                .as_deref()
                .ok_or("mutation_ack_without_plan")?;
            let supplied = mutation_ack_digest(message).map_err(|_| "mutation_ack_invalid")?;
            if supplied != expected {
                return Err("mutation_ack_digest_mismatch");
            }
            self.mutation_ack_consumed = true;
        }
        Ok(())
    }

    fn remember_mutation_plan(
        &mut self,
        message: &ProtocolMessage<Value>,
    ) -> Result<(), &'static str> {
        if !self.launch_attempted
            || self.pending_mutation_plan_digest.is_some()
            || self.mutation_ack_consumed
        {
            return Err("mutation_plan_already_pending");
        }
        let binding = self.binding.as_ref().ok_or("execution_not_prepared")?;
        if binding.envelope.request_id != message.envelope.request_id
            || binding.envelope.execution_id != message.envelope.execution_id
            || binding.envelope.worker_identity != message.envelope.worker_identity
            || binding.envelope.bot_id != message.envelope.bot_id
            || binding.envelope.run_id != message.envelope.run_id
            || binding.envelope.tool_call_id != message.envelope.tool_call_id
            || binding.envelope.purpose != message.envelope.purpose
            || binding.envelope.permission_profile_id != message.envelope.permission_profile_id
            || binding.envelope.permission_digest != message.envelope.permission_digest
            || binding.envelope.sandbox_profile_digest != message.envelope.sandbox_profile_digest
        {
            return Err("execution_identity_mismatch");
        }
        let digest = mutation_plan_digest(message).map_err(|_| "mutation_plan_invalid")?;
        self.pending_mutation_plan_digest = Some(digest);
        Ok(())
    }

    fn finish_mutation(&mut self, message: &ProtocolMessage<Value>) -> Result<(), &'static str> {
        if message.message_type != MessageType::ExecutionMutationApplied
            || !self.mutation_ack_consumed
        {
            return Err("mutation_ack_required");
        }
        let expected = self
            .pending_mutation_plan_digest
            .as_deref()
            .ok_or("mutation_plan_missing")?;
        if message
            .envelope
            .payload
            .get("planDigest")
            .and_then(Value::as_str)
            != Some(expected)
        {
            return Err("mutation_receipt_plan_mismatch");
        }
        self.pending_mutation_plan_digest = None;
        self.mutation_ack_consumed = false;
        Ok(())
    }
}

enum FrameRead {
    Eof,
    Complete(Vec<u8>),
    TooLarge,
    Unterminated,
}

fn read_frame<R: BufRead>(reader: &mut R) -> io::Result<FrameRead> {
    let mut frame = Vec::new();
    let mut too_large = false;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            if too_large {
                return Ok(FrameRead::TooLarge);
            }
            return Ok(if frame.is_empty() {
                FrameRead::Eof
            } else {
                FrameRead::Unterminated
            });
        }
        let newline = available.iter().position(|byte| *byte == b'\n');
        let consumed = newline.map_or(available.len(), |index| index + 1);
        if !too_large {
            if frame.len().saturating_add(consumed) > MAX_FRAME_BYTES {
                too_large = true;
                frame.clear();
            } else {
                frame.extend_from_slice(&available[..consumed]);
            }
        }
        reader.consume(consumed);
        if newline.is_some() {
            return Ok(if too_large {
                FrameRead::TooLarge
            } else {
                FrameRead::Complete(frame)
            });
        }
    }
}

fn write_json_line<W: Write>(writer: &mut W, value: &Value) -> io::Result<()> {
    serde_json::to_writer(&mut *writer, value)?;
    writer.write_all(b"\n")?;
    writer.flush()
}

fn error_reply(mut message: ProtocolMessage<Value>, code: &str) -> ProtocolMessage<Value> {
    message.message_type = MessageType::ExecutionError;
    message.envelope.payload = json!({ "code": code });
    message
}

fn open_workspace_entry(root: &str, relative_path: &str, flags: i32) -> io::Result<OwnedFd> {
    open_workspace_entry_with_mode(root, relative_path, flags, 0o600)
}

fn open_workspace_entry_with_mode(root: &str, relative_path: &str, flags: i32, mode: u32) -> io::Result<OwnedFd> {
    let root_c =
        std::ffi::CString::new(root).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
    let root_fd = unsafe {
        libc::open(
            root_c.as_ptr(),
            libc::O_PATH | libc::O_DIRECTORY | libc::O_CLOEXEC,
        )
    };
    if root_fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let root_fd = unsafe { OwnedFd::from_raw_fd(root_fd) };
    open_workspace_entry_at_with_mode(&root_fd, relative_path, flags, mode)
}

fn open_workspace_entry_at(
    root_fd: &OwnedFd,
    relative_path: &str,
    flags: i32,
) -> io::Result<OwnedFd> {
    open_workspace_entry_at_with_mode(root_fd, relative_path, flags, 0o600)
}

fn open_workspace_entry_at_with_mode(
    root_fd: &OwnedFd,
    relative_path: &str,
    flags: i32,
    mode: u32,
) -> io::Result<OwnedFd> {
    if relative_path.is_empty()
        || relative_path.len() > 4096
        || relative_path.contains('\0')
        || relative_path.starts_with('/')
        || relative_path
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err(io::Error::from(io::ErrorKind::PermissionDenied));
    }
    let path_c = std::ffi::CString::new(relative_path)
        .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
    let mut how: libc::open_how = unsafe { std::mem::zeroed() };
    how.flags = (flags | libc::O_CLOEXEC) as u64;
    if flags & libc::O_CREAT != 0 {
        how.mode = u64::from(mode & 0o777);
    }
    how.resolve =
        (libc::RESOLVE_BENEATH | libc::RESOLVE_NO_MAGICLINKS | libc::RESOLVE_NO_SYMLINKS) as u64;
    let fd = unsafe {
        libc::syscall(
            libc::SYS_openat2,
            root_fd.as_raw_fd(),
            path_c.as_ptr(),
            &how,
            std::mem::size_of_val(&how),
        ) as i32
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

fn open_workspace_directory(root: &str, relative_path: &str) -> io::Result<OwnedFd> {
    if relative_path == "." {
        let root_c = std::ffi::CString::new(root)
            .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
        let root_fd = unsafe {
            libc::open(
                root_c.as_ptr(),
                libc::O_PATH | libc::O_DIRECTORY | libc::O_CLOEXEC,
            )
        };
        if root_fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let root_fd = unsafe { OwnedFd::from_raw_fd(root_fd) };
        let dot = std::ffi::CString::new(".").expect("static path");
        let mut how: libc::open_how = unsafe { std::mem::zeroed() };
        how.flags = (libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC) as u64;
        how.resolve = (libc::RESOLVE_BENEATH
            | libc::RESOLVE_NO_MAGICLINKS
            | libc::RESOLVE_NO_SYMLINKS) as u64;
        let fd = unsafe {
            libc::syscall(
                libc::SYS_openat2,
                root_fd.as_raw_fd(),
                dot.as_ptr(),
                &how,
                std::mem::size_of_val(&how),
            ) as i32
        };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        return Ok(unsafe { OwnedFd::from_raw_fd(fd) });
    }
    open_workspace_entry(root, relative_path, libc::O_RDONLY | libc::O_DIRECTORY)
}

fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn metadata_digest(mode: u32, uid: u32, gid: u32) -> String {
    sha256(
        serde_json::to_string(&json!({ "mode": mode & 0o777, "uid": uid, "gid": gid }))
            .expect("metadata values serialize")
            .as_bytes(),
    )
}

#[derive(Debug, Clone)]
struct MutationSnapshot {
    target_identity_digest: String,
    before_content_digest: String,
    metadata_digest: String,
    mode: u32,
    uid: u32,
    gid: u32,
}

fn split_target(relative_path: &str) -> Result<(String, String), &'static str> {
    if relative_path.is_empty()
        || relative_path.len() > 4096
        || relative_path.starts_with('/')
        || relative_path.contains('\\')
        || relative_path.contains('\0')
        || relative_path
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err("path_denied");
    }
    match relative_path.rsplit_once('/') {
        Some((parent, name)) if !parent.is_empty() && !name.is_empty() => {
            Ok((parent.to_owned(), name.to_owned()))
        }
        Some(_) => Err("path_denied"),
        None => Ok((".".to_owned(), relative_path.to_owned())),
    }
}

fn open_parent_and_name(
    root: &str,
    relative_path: &str,
) -> Result<(OwnedFd, String), &'static str> {
    let (parent, name) = split_target(relative_path)?;
    let parent_fd = open_workspace_directory(root, &parent).map_err(|error| {
        if error.kind() == io::ErrorKind::PermissionDenied {
            "path_denied"
        } else {
            "target_parent_unavailable"
        }
    })?;
    Ok((parent_fd, name))
}

fn open_child_file(parent_fd: &OwnedFd, name: &str, flags: i32) -> io::Result<OwnedFd> {
    let name =
        std::ffi::CString::new(name).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
    let fd = unsafe {
        libc::openat(
            parent_fd.as_raw_fd(),
            name.as_ptr(),
            flags | libc::O_CLOEXEC | libc::O_NOFOLLOW,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

fn duplicate_fd(fd: i32) -> io::Result<std::fs::File> {
    let duplicate = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 3) };
    if duplicate < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(std::fs::File::from(unsafe {
        OwnedFd::from_raw_fd(duplicate)
    }))
}

fn file_has_extended_attributes(fd: i32) -> bool {
    let size = unsafe { libc::flistxattr(fd, std::ptr::null_mut(), 0) };
    // Unknown or unsupported xattr state is rejected along with non-empty xattrs.
    size != 0
}

fn snapshot_target(root: &str, relative_path: &str) -> Result<MutationSnapshot, &'static str> {
    let (parent_fd, name) = open_parent_and_name(root, relative_path)?;
    snapshot_child(&parent_fd, &name)
}

fn snapshot_child(parent_fd: &OwnedFd, name: &str) -> Result<MutationSnapshot, &'static str> {
    let parent_meta = duplicate_fd(parent_fd.as_raw_fd())
        .and_then(|parent| parent.metadata())
        .map_err(|_| "target_parent_unavailable")?;
    let target_fd = open_child_file(parent_fd, name, libc::O_RDONLY).map_err(|error| {
        if error.kind() == io::ErrorKind::PermissionDenied {
            "path_denied"
        } else if error.kind() == io::ErrorKind::NotFound {
            "target_not_found"
        } else {
            "target_unavailable"
        }
    })?;
    let mut target = std::fs::File::from(target_fd);
    let metadata = target.metadata().map_err(|_| "target_unavailable")?;
    if !metadata.is_file() || metadata.nlink() != 1 {
        return Err("target_type_unsupported");
    }
    if metadata.mode() & 0o7000 != 0 || file_has_extended_attributes(target.as_raw_fd()) {
        return Err("target_metadata_unsupported");
    }
    if metadata.len() > MAX_MUTATION_BYTES as u64 {
        return Err("target_size_limit_exceeded");
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    (&mut target)
        .take(MAX_MUTATION_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "target_read_failed")?;
    if bytes.len() > MAX_MUTATION_BYTES {
        return Err("target_size_limit_exceeded");
    }
    let identity = json!({
        "parentDev": parent_meta.dev(), "parentInode": parent_meta.ino(),
        "targetDev": metadata.dev(), "targetInode": metadata.ino(), "targetLinks": metadata.nlink(),
        "targetSize": metadata.size(), "targetMtime": metadata.mtime(),
        "targetMtimeNsec": metadata.mtime_nsec(), "targetCtime": metadata.ctime(),
        "targetCtimeNsec": metadata.ctime_nsec(),
    });
    Ok(MutationSnapshot {
        target_identity_digest: sha256(
            serde_json::to_string(&identity)
                .expect("identity serializes")
                .as_bytes(),
        ),
        before_content_digest: sha256(&bytes),
        metadata_digest: metadata_digest(metadata.mode(), metadata.uid(), metadata.gid()),
        mode: metadata.mode() & 0o777,
        uid: metadata.uid(),
        gid: metadata.gid(),
    })
}

fn dispatch_mutation_plan(
    mut message: ProtocolMessage<Value>,
    workspace_root: &str,
) -> Result<ProtocolMessage<Value>, (&'static str, ProtocolMessage<Value>)> {
    let payload = message
        .envelope
        .payload
        .as_object()
        .ok_or_else(|| ("invalid_tool_request", message.clone()))?;
    let tool = payload
        .get("tool")
        .and_then(Value::as_str)
        .ok_or_else(|| ("invalid_tool_request", message.clone()))?;
    if !["write", "edit"].contains(&tool) {
        return Err(("tool_unavailable", message));
    }
    let arguments = payload
        .get("arguments")
        .and_then(Value::as_object)
        .ok_or_else(|| ("invalid_tool_request", message.clone()))?;
    if arguments
        .keys()
        .any(|key| key != "path" && key != "content")
    {
        return Err(("invalid_tool_request", message));
    }
    let Some(path) = arguments.get("path").and_then(Value::as_str) else {
        return Err(("invalid_tool_request", message));
    };
    let Some(content) = arguments.get("content").and_then(Value::as_str) else {
        return Err(("invalid_tool_request", message));
    };
    if content.len() > MAX_MUTATION_BYTES {
        return Err(("write_limit_exceeded", message));
    }
    let before = snapshot_target(workspace_root, path).map_err(|code| (code, message.clone()))?;
    let after_content_digest = sha256(content.as_bytes());
    if before.before_content_digest == after_content_digest {
        message.message_type = MessageType::ExecutionResult;
        message.envelope.payload =
            json!({ "noOp": true, "path": path, "contentDigest": after_content_digest });
        return Ok(message);
    }
    message.message_type = MessageType::ExecutionMutationPlanned;
    message.envelope.payload = json!({
        "tool": tool,
        "relativePath": path,
        "targetIdentityDigest": before.target_identity_digest,
        "beforeContentDigest": before.before_content_digest,
        "beforeMetadataDigest": before.metadata_digest,
        "afterContentDigest": after_content_digest,
        "afterMetadataDigest": before.metadata_digest,
        "protocolVersion": PROTOCOL_VERSION,
    });
    Ok(message)
}

#[cfg(test)]
fn mutation_test_crash(stage: &str) {
    if std::env::var("QORKBOT_TEST_MUTATION_CRASH").as_deref() == Ok(stage) {
        unsafe {
            libc::kill(libc::getpid(), libc::SIGKILL);
        }
        std::process::abort();
    }
}

#[cfg(not(test))]
#[inline]
fn mutation_test_crash(_stage: &str) {}

fn dispatch_mutation_ack(
    mut ack: ProtocolMessage<Value>,
    launch: &ProtocolMessage<Value>,
    workspace_root: &str,
) -> Result<ProtocolMessage<Value>, (&'static str, ProtocolMessage<Value>)> {
    let launch_payload = launch
        .envelope
        .payload
        .as_object()
        .ok_or_else(|| ("invalid_tool_request", ack.clone()))?;
    let arguments = launch_payload
        .get("arguments")
        .and_then(Value::as_object)
        .ok_or_else(|| ("invalid_tool_request", ack.clone()))?;
    let path = arguments
        .get("path")
        .and_then(Value::as_str)
        .ok_or_else(|| ("invalid_tool_request", ack.clone()))?;
    let content = arguments
        .get("content")
        .and_then(Value::as_str)
        .ok_or_else(|| ("invalid_tool_request", ack.clone()))?;
    let plan_digest = ack
        .envelope
        .payload
        .get("planDigest")
        .and_then(Value::as_str)
        .ok_or_else(|| ("mutation_ack_invalid", ack.clone()))?;
    let expected_plan = dispatch_mutation_plan(launch.clone(), workspace_root)
        .map_err(|(code, _)| (code, ack.clone()))?;
    if expected_plan.message_type != MessageType::ExecutionMutationPlanned
        || qorkbot_engine::mutation_plan_digest(&expected_plan)
            .map(|value| value.as_str() != plan_digest)
            .unwrap_or(true)
    {
        return Err(("mutation_target_changed", ack));
    }
    let (parent_fd, name) =
        open_parent_and_name(workspace_root, path).map_err(|code| (code, ack.clone()))?;
    let current = snapshot_child(&parent_fd, &name).map_err(|code| (code, ack.clone()))?;
    let planned = expected_plan
        .envelope
        .payload
        .as_object()
        .expect("validated plan payload");
    if current.target_identity_digest
        != planned
            .get("targetIdentityDigest")
            .and_then(Value::as_str)
            .unwrap_or_default()
        || current.before_content_digest
            != planned
                .get("beforeContentDigest")
                .and_then(Value::as_str)
                .unwrap_or_default()
        || current.metadata_digest
            != planned
                .get("beforeMetadataDigest")
                .and_then(Value::as_str)
                .unwrap_or_default()
    {
        return Err(("mutation_target_changed", ack));
    }
    let parent_meta = duplicate_fd(parent_fd.as_raw_fd())
        .and_then(|parent| parent.metadata())
        .map_err(|_| ("target_parent_unavailable", ack.clone()))?;
    mutation_test_crash("after_ack_before_temp_create");
    let temp_namespace = std::env::var("QORKBOT_MUTATION_NAMESPACE")
        .ok()
        .filter(|value| value.len() == 32 && value.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .unwrap_or_else(|| format!("{:032x}", std::process::id()));
    let temp_name = format!(".qorkbot-mutation-{temp_namespace}");
    let temp_c = std::ffi::CString::new(temp_name.as_str()).expect("generated temp name");
    let temp_raw = unsafe {
        libc::openat(
            parent_fd.as_raw_fd(),
            temp_c.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_CLOEXEC | libc::O_NOFOLLOW,
            0o600,
        )
    };
    if temp_raw < 0 {
        return Err(("mutation_temp_create_failed", ack));
    }
    let temp_fd = unsafe { OwnedFd::from_raw_fd(temp_raw) };
    let mut temp = std::fs::File::from(temp_fd);
    let write_result = (|| -> Result<(), &'static str> {
        if temp
            .metadata()
            .map_err(|_| "mutation_temp_metadata_failed")?
            .dev()
            != parent_meta.dev()
        {
            return Err("mutation_cross_device_rejected");
        }
        temp.write_all(content.as_bytes())
            .map_err(|_| "mutation_temp_write_failed")?;
        let current_ids = unsafe { (libc::geteuid(), libc::getegid()) };
        if current.uid != current_ids.0 || current.gid != current_ids.1 {
            return Err("target_owner_unsupported");
        }
        temp.set_permissions(std::fs::Permissions::from_mode(current.mode))
            .map_err(|_| "mutation_metadata_apply_failed")?;
        temp.sync_all().map_err(|_| "mutation_file_sync_failed")?;
        mutation_test_crash("after_temp_sync_before_replace");
        let latest = snapshot_child(&parent_fd, &name)?;
        if latest.target_identity_digest != current.target_identity_digest
            || latest.before_content_digest != current.before_content_digest
            || latest.metadata_digest != current.metadata_digest
        {
            return Err("mutation_target_changed");
        }
        let target_c = std::ffi::CString::new(name.as_str()).map_err(|_| "path_denied")?;
        if unsafe {
            libc::renameat(
                parent_fd.as_raw_fd(),
                temp_c.as_ptr(),
                parent_fd.as_raw_fd(),
                target_c.as_ptr(),
            )
        } != 0
        {
            return Err("mutation_atomic_replace_failed");
        }
        mutation_test_crash("after_replace_before_directory_sync");
        if unsafe { libc::fsync(parent_fd.as_raw_fd()) } != 0 {
            return Err("mutation_directory_sync_unknown");
        }
        mutation_test_crash("after_directory_sync_before_applied");
        Ok(())
    })();
    if write_result.is_err() {
        unsafe {
            libc::unlinkat(parent_fd.as_raw_fd(), temp_c.as_ptr(), 0);
        }
    }
    write_result.map_err(|code| (code, ack.clone()))?;
    let after = snapshot_child(&parent_fd, &name).map_err(|code| (code, ack.clone()))?;
    if after.before_content_digest
        != planned
            .get("afterContentDigest")
            .and_then(Value::as_str)
            .unwrap_or_default()
        || after.metadata_digest
            != planned
                .get("afterMetadataDigest")
                .and_then(Value::as_str)
                .unwrap_or_default()
    {
        return Err(("mutation_after_state_mismatch", ack));
    }
    ack.message_type = MessageType::ExecutionMutationApplied;
    ack.envelope.payload = json!({ "planDigest": plan_digest, "receipt": {
        "version": 1, "executionId": ack.envelope.execution_id, "requestId": launch.envelope.request_id,
        "tool": launch_payload.get("tool"), "relativePath": path,
        "targetIdentityDigest": current.target_identity_digest,
        "beforeContentDigest": current.before_content_digest, "beforeMetadataDigest": current.metadata_digest,
        "afterContentDigest": after.before_content_digest, "afterMetadataDigest": after.metadata_digest,
        "appliedMarker": true, "createdAt": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
            .map(|value| value.as_millis() as u64).unwrap_or(0),
    }});
    Ok(ack)
}

fn read_text(workspace_root: &str, path: &str, requested: u64) -> Result<String, &'static str> {
    let fd = match open_workspace_entry(workspace_root, path, libc::O_RDONLY | libc::O_NONBLOCK) {
        Ok(fd) => fd,
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => return Err("path_denied"),
        Err(_) => return Err("read_failed"),
    };
    let mut file = std::fs::File::from(fd);
    if !file
        .metadata()
        .map(|metadata| metadata.is_file())
        .unwrap_or(false)
    {
        return Err("not_a_regular_file");
    }
    let mut bytes = Vec::with_capacity(requested as usize);
    if (&mut file)
        .take(requested + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return Err("read_failed");
    }
    if bytes.len() as u64 > requested {
        return Err("read_limit_exceeded");
    }
    let text = match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(_) => return Err("file_is_not_utf8"),
    };
    Ok(text)
}

fn workspace_glob(workspace_root: &str, pattern: &str) -> Result<Vec<String>, &'static str> {
    workspace_glob_with_extglob(workspace_root, pattern, false)
}

fn workspace_glob_with_extglob(
    workspace_root: &str,
    pattern: &str,
    extglob: bool,
) -> Result<Vec<String>, &'static str> {
    workspace_glob_with_options(workspace_root, pattern, extglob, false, false)
}

fn workspace_glob_with_options(
    workspace_root: &str,
    pattern: &str,
    extglob: bool,
    dotglob: bool,
    nocase: bool,
) -> Result<Vec<String>, &'static str> {
    if pattern.is_empty()
        || pattern.len() > MAX_GLOB_PATTERN_BYTES
        || pattern.starts_with('/')
        || pattern.contains(char::from(0))
        || pattern.split('/').any(|part| part == "." || part == "..")
    {
        return Err("invalid_pattern");
    }
    let matcher = if extglob {
        None
    } else {
        Some(
            match globset::GlobBuilder::new(pattern)
                .literal_separator(true)
                .case_insensitive(nocase)
                .build()
            {
                Ok(glob) => glob.compile_matcher(),
                Err(_) => return Err("invalid_pattern"),
            },
        )
    };
    let walker = ignore::WalkBuilder::new(workspace_root)
        .hidden(false)
        .follow_links(false)
        .parents(false)
        .git_global(false)
        .threads(1)
        .build();
    let mut matches = Vec::new();
    let mut scanned = 0usize;
    let mut matcher_work = 0usize;
    for entry in walker {
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => return Err("glob_failed"),
        };
        if entry.depth() == 0 {
            continue;
        }
        scanned += 1;
        if scanned > MAX_GLOB_SCAN_ENTRIES {
            return Err("glob_limit_exceeded");
        }
        let Some(file_type) = entry.file_type() else {
            return Err("glob_failed");
        };
        if !file_type.is_file() && !file_type.is_dir() {
            continue;
        }
        let relative = match entry.path().strip_prefix(workspace_root) {
            Ok(path) => path,
            Err(_) => return Err("path_denied"),
        };
        let Some(relative_text) = relative.to_str() else {
            return Err("filename_not_utf8");
        };
        let matched = if let Some(matcher) = &matcher {
            matcher.is_match(relative)
        } else {
            matcher_work =
                matcher_work.saturating_add(pattern.len().saturating_mul(relative_text.len()));
            if matcher_work > 2_000_000 {
                return Err("glob_limit_exceeded");
            }
            qorkbot_bash::pathname_matches_with_options(
                pattern.as_bytes(),
                relative_text.as_bytes(),
                dotglob,
                nocase,
            )
                .ok_or("glob_limit_exceeded")?
        };
        if matched {
            matches.push(relative_text.to_owned());
            if matches.len() > MAX_GLOB_MATCHES {
                return Err("glob_limit_exceeded");
            }
        }
    }
    matches.sort();
    Ok(matches)
}

fn workspace_glob_for_shell(
    workspace_root: &str,
    pattern: &str,
    extglob: bool,
    dotglob: bool,
    nocase: bool,
) -> Result<Vec<String>, &'static str> {
    let mut hits = workspace_glob_with_options(workspace_root, pattern, extglob, dotglob, nocase)?;
    if !dotglob && !extglob {
        hits.retain(|path| {
            path.split('/')
                .zip(pattern.split('/'))
                .all(|(name, part)| !name.starts_with('.') || part.starts_with('.'))
        });
    }
    if hits.iter().map(String::len).sum::<usize>() > 65536 {
        return Err("glob_limit_exceeded");
    }
    Ok(hits)
}

fn resolve_workspace_executable(
    workspace_root: &str,
    name: &str,
    search_path: &str,
    cwd: &str,
) -> std::result::Result<Option<String>, &'static str> {
    if name.is_empty() {
        return Ok(None);
    }
    if name.len() > 4096 || name.contains('\0') || search_path.len() > 65_536 {
        return Err("bash_resource_limit");
    }
    let candidate_is_executable = |candidate: &std::path::Path| {
        std::fs::metadata(candidate).is_ok_and(|metadata| {
            metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
        })
    };
    if name.contains('/') {
        let candidate = std::path::Path::new(name);
        let candidate = if candidate.is_absolute() {
            candidate.to_path_buf()
        } else {
            workspace_relative_path(workspace_root, cwd, name).ok_or("path_denied")?
        };
        if candidate_is_executable(&candidate) {
            return candidate
                .to_str()
                .map(|path| Some(path.to_owned()))
                .ok_or("bash_invalid_utf8");
        }
        return Ok(None);
    }
    for (index, directory) in search_path.split(':').enumerate() {
        if index >= 256 {
            return Err("bash_resource_limit");
        }
        let directory = std::path::Path::new(directory);
        let directory = if directory.as_os_str().is_empty() {
            workspace_relative_path(workspace_root, cwd, "").ok_or("path_denied")?
        } else if directory.is_absolute() {
            directory.to_path_buf()
        } else {
            workspace_relative_path(workspace_root, cwd, directory.to_str().ok_or("bash_invalid_utf8")?)
                .ok_or("path_denied")?
        };
        let candidate = directory.join(name);
        if candidate.as_os_str().len() > 65_536 {
            return Err("bash_resource_limit");
        }
        if candidate_is_executable(&candidate) {
            return candidate
                .to_str()
                .map(|path| Some(path.to_owned()))
                .ok_or("bash_invalid_utf8");
        }
    }
    Ok(None)
}

fn workspace_relative_path(root: &str, cwd: &str, path: &str) -> Option<std::path::PathBuf> {
    let mut components = Vec::<&str>::new();
    for part in cwd.split('/').chain(path.split('/')) {
        match part {
            "" | "." => {}
            ".." => { components.pop()?; }
            value => components.push(value),
        }
    }
    let mut result = std::path::PathBuf::from(root);
    for part in components { result.push(part); }
    Some(result)
}

struct BashWorkspace<'a>(&'a str, u64, bool, std::cell::RefCell<String>);

impl qorkbot_bash::Host for BashWorkspace<'_> {
    fn environment(&self) -> BTreeMap<String, String> {
        BTreeMap::from([
            ("PATH".to_owned(), "/opt/node/bin:/usr/bin:/bin".to_owned()),
            ("HOME".to_owned(), WORKSPACE_ROOT.to_owned()),
            ("LANG".to_owned(), "C.UTF-8".to_owned()),
            ("PWD".to_owned(), self.0.to_owned()),
        ])
    }

    fn checkpoint(&self) -> Result<(), &'static str> {
        if self.2 {
            bash_process::check_control()?;
        }
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| "bash_clock_error")?;
        if now.as_millis() >= u128::from(self.1) {
            return Err("bash_timeout");
        }
        Ok(())
    }

    fn redirect(&self, path: &str, append: bool) -> Result<Box<dyn Write>, &'static str> {
        self.redirect_with_options(path, append, false, false, 0o022)
    }

    fn redirect_with_options(
        &self,
        path: &str,
        append: bool,
        noclobber: bool,
        force: bool,
        umask: u32,
    ) -> Result<Box<dyn Write>, &'static str> {
        if !self.2 {
            return Err("bash_write_redirect_denied");
        }
        let exclusive = noclobber && !append && !force;
        let flags = libc::O_WRONLY
            | libc::O_CREAT
            | libc::O_NONBLOCK
            | if append {
                libc::O_APPEND
            } else if exclusive {
                libc::O_EXCL
            } else {
                libc::O_TRUNC
            };
        let fd = open_workspace_entry_with_mode(self.0, path, flags, 0o666 & !umask).map_err(|error| {
            if exclusive && error.kind() == std::io::ErrorKind::AlreadyExists {
                "bash_noclobber"
            } else {
                "bash_write_failed"
            }
        })?;
        let file = std::fs::File::from(fd);
        if !file.metadata().is_ok_and(|m| m.is_file()) {
            return Err("not_a_regular_file");
        }
        Ok(Box::new(file))
    }
    fn external(&self, argv: &[String], input: &str) -> Result<(String, u8), &'static str> {
        self.external_with_env(argv, input, &BTreeMap::new())
    }

    fn external_with_env(
        &self, argv: &[String], input: &str, environment: &BTreeMap<String, String>,
    ) -> Result<(String, u8), &'static str> {
        self.external_with_env_and_path(
            argv,
            input,
            environment,
            environment.get("PATH").map_or("/opt/node/bin:/usr/bin:/bin", String::as_str),
        )
    }

    fn external_with_env_and_path(
        &self,
        argv: &[String],
        input: &str,
        environment: &BTreeMap<String, String>,
        search_path: &str,
    ) -> Result<(String, u8), &'static str> {
        if !self.2 {
            return Err("bash_external_process_denied");
        }
        bash_process::run(self, argv, input, environment, search_path, &mut self.3.borrow_mut())
    }
    fn external_with_env_and_path_at(
        &self,
        argv: &[String],
        input: &str,
        environment: &BTreeMap<String, String>,
        search_path: &str,
        cwd: &str,
        umask: u32,
    ) -> Result<(String, u8), &'static str> {
        if !self.2 {
            return Err("bash_external_process_denied");
        }
        bash_process::run_at(self, argv, input, environment, search_path, cwd, umask, &mut self.3.borrow_mut())
    }
    fn resolve_external(&self, name: &str, path: &str) -> Result<Option<String>, &'static str> {
        resolve_workspace_executable(self.0, name, path, "")
    }
    fn resolve_external_at(&self, name: &str, path: &str, cwd: &str) -> Result<Option<String>, &'static str> {
        resolve_workspace_executable(self.0, name, path, cwd)
    }
    fn diagnostic(&self, message: &str) -> Result<(), &'static str> {
        let mut stderr = self.3.borrow_mut();
        if stderr.len().saturating_add(message.len()) > 65_536 {
            return Err("bash_output_limit");
        }
        stderr.push_str(message);
        Ok(())
    }
    fn read(&self, path: &str) -> Result<String, &'static str> {
        read_text(self.0, path, MAX_READ_BYTES)
    }

    fn file_test(&self, path: &str, test: qorkbot_bash::FileTest) -> Result<bool, &'static str> {
        if path.is_empty() {
            return Ok(false);
        }
        let entry = if path == "." {
            open_workspace_directory(self.0, path)
        } else {
            open_workspace_entry(self.0, path, libc::O_PATH)
        };
        let fd = match entry {
            Ok(fd) => fd,
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                ) =>
            {
                return Ok(false)
            }
            Err(error)
                if error.kind() == io::ErrorKind::PermissionDenied
                    || matches!(error.raw_os_error(), Some(libc::ELOOP | libc::EXDEV)) =>
            {
                return Err("path_denied")
            }
            Err(_) => return Err("bash_file_test_failed"),
        };
        let metadata = std::fs::File::from(fd)
            .metadata()
            .map_err(|_| "bash_file_test_failed")?;
        if !metadata.is_file() && !metadata.is_dir() {
            return Ok(false);
        }
        Ok(match test {
            qorkbot_bash::FileTest::Exists => true,
            qorkbot_bash::FileTest::RegularFile => metadata.is_file(),
            qorkbot_bash::FileTest::Directory => metadata.is_dir(),
            qorkbot_bash::FileTest::NonEmpty => metadata.len() > 0,
        })
    }

    fn glob(&self, pattern: &str) -> Result<Vec<String>, &'static str> {
        workspace_glob_for_shell(self.0, pattern, false, false, false)
    }

    fn glob_extglob(&self, pattern: &str) -> Result<Vec<String>, &'static str> {
        workspace_glob_for_shell(self.0, pattern, true, false, false)
    }

    fn glob_dotglob(&self, pattern: &str) -> Result<Vec<String>, &'static str> {
        workspace_glob_for_shell(self.0, pattern, false, true, false)
    }

    fn glob_extglob_dotglob(&self, pattern: &str) -> Result<Vec<String>, &'static str> {
        workspace_glob_for_shell(self.0, pattern, true, true, false)
    }

    fn glob_with_options(
        &self,
        pattern: &str,
        options: qorkbot_bash::GlobOptions,
    ) -> Result<Vec<String>, &'static str> {
        workspace_glob_for_shell(
            self.0,
            pattern,
            options.extglob,
            options.dotglob,
            options.nocase,
        )
    }
}

fn dispatch_bash(mut message: ProtocolMessage<Value>, root: &str) -> ProtocolMessage<Value> {
    let Some(args) = message
        .envelope
        .payload
        .get("arguments")
        .and_then(Value::as_object)
    else {
        return error_reply(message, "invalid_tool_request");
    };
    let Some(source) = args.get("command").and_then(Value::as_str).filter(|s| {
        !s.trim().is_empty()
            && s.len() <= 8192
            && !s.contains('\0')
            && args
                .keys()
                .all(|key| matches!(key.as_str(), "command" | "mode"))
    }) else {
        return error_reply(message, "invalid_tool_request");
    };
    let Some(deadline) = message
        .envelope
        .payload
        .pointer("/authorization/executionDeadlineAt")
        .and_then(Value::as_u64)
    else {
        return error_reply(message, "invalid_launch_authorization");
    };
    use qorkbot_bash::Host;
    let enabled = std::env::args_os()
        .nth(1)
        .is_some_and(|a| a == "--bash-overlay")
        && root == WORKSPACE_ROOT;
    let host = BashWorkspace(root, deadline, enabled, Default::default());
    let result = match (enabled, args.get("mode")) {
        (false, None) => qorkbot_bash::execute(source, &host),
        (true, Some(Value::String(mode))) if mode == "process" => {
            qorkbot_bash::execute(source, &host)
        }
        (true, Some(Value::String(mode))) if mode == "gnu" => host.external(
            &[
                "/usr/bin/bash".into(),
                "--noprofile".into(),
                "--norc".into(),
                "-c".into(),
                source.into(),
            ],
            "",
        ),
        _ => Err("bash_profile_mismatch"),
    };
    match result {
        Ok((stdout, status)) => {
            message.message_type = MessageType::ExecutionResult;
            message.envelope.payload = json!({"stdout": stdout, "stderr": host.3.into_inner(), "exitCode": status});
            message
        }
        Err(code) => error_reply(message, code),
    }
}

fn dispatch_read(
    mut message: ProtocolMessage<Value>,
    workspace_root: &str,
) -> ProtocolMessage<Value> {
    if message.message_type != MessageType::ExecutionLaunch {
        return error_reply(message, "engine_dispatch_unavailable");
    }
    let Some(payload) = message.envelope.payload.as_object() else {
        return error_reply(message, "invalid_tool_request");
    };
    if payload.get("tool").and_then(Value::as_str) != Some("read") {
        return error_reply(message, "tool_unavailable");
    }
    let Some(arguments) = payload.get("arguments").and_then(Value::as_object) else {
        return error_reply(message, "invalid_tool_request");
    };
    if arguments
        .keys()
        .any(|key| key != "path" && key != "maxBytes")
    {
        return error_reply(message, "invalid_tool_request");
    }
    let Some(path) = arguments.get("path").and_then(Value::as_str) else {
        return error_reply(message, "invalid_tool_request");
    };
    let requested = arguments
        .get("maxBytes")
        .and_then(Value::as_u64)
        .unwrap_or(MAX_READ_BYTES);
    if requested == 0 || requested > MAX_READ_BYTES {
        return error_reply(message, "read_limit_exceeded");
    }
    let text = match read_text(workspace_root, path, requested) {
        Ok(value) => value,
        Err(code) => return error_reply(message, code),
    };
    let bytes_read = text.len();
    message.message_type = MessageType::ExecutionResult;
    message.envelope.payload = json!({ "content": text, "bytesRead": bytes_read });
    message
}

fn dispatch_stat(
    mut message: ProtocolMessage<Value>,
    workspace_root: &str,
) -> ProtocolMessage<Value> {
    if message.message_type != MessageType::ExecutionLaunch {
        return error_reply(message, "engine_dispatch_unavailable");
    }
    let Some(payload) = message.envelope.payload.as_object() else {
        return error_reply(message, "invalid_tool_request");
    };
    if payload.get("tool").and_then(Value::as_str) != Some("stat") {
        return error_reply(message, "tool_unavailable");
    }
    let Some(arguments) = payload.get("arguments").and_then(Value::as_object) else {
        return error_reply(message, "invalid_tool_request");
    };
    if arguments.keys().any(|key| key != "path") {
        return error_reply(message, "invalid_tool_request");
    }
    let Some(path) = arguments.get("path").and_then(Value::as_str) else {
        return error_reply(message, "invalid_tool_request");
    };
    let entry = if path == "." {
        open_workspace_directory(workspace_root, path)
    } else {
        open_workspace_entry(workspace_root, path, libc::O_PATH)
    };
    let fd = match entry {
        Ok(fd) => fd,
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
            return error_reply(message, "path_denied")
        }
        Err(_) => return error_reply(message, "stat_failed"),
    };
    let metadata = match std::fs::File::from(fd).metadata() {
        Ok(metadata) => metadata,
        Err(_) => return error_reply(message, "stat_failed"),
    };
    let kind = if metadata.is_file() {
        "file"
    } else if metadata.is_dir() {
        "directory"
    } else {
        return error_reply(message, "unsupported_file_type");
    };
    message.message_type = MessageType::ExecutionResult;
    message.envelope.payload = json!({ "kind": kind, "bytes": metadata.len() });
    message
}

fn dispatch_list(
    mut message: ProtocolMessage<Value>,
    workspace_root: &str,
) -> ProtocolMessage<Value> {
    if message.message_type != MessageType::ExecutionLaunch {
        return error_reply(message, "engine_dispatch_unavailable");
    }
    let Some(payload) = message.envelope.payload.as_object() else {
        return error_reply(message, "invalid_tool_request");
    };
    if payload.get("tool").and_then(Value::as_str) != Some("list") {
        return error_reply(message, "tool_unavailable");
    }
    let Some(arguments) = payload.get("arguments").and_then(Value::as_object) else {
        return error_reply(message, "invalid_tool_request");
    };
    if arguments.keys().any(|key| key != "path") {
        return error_reply(message, "invalid_tool_request");
    }
    let Some(path) = arguments.get("path").and_then(Value::as_str) else {
        return error_reply(message, "invalid_tool_request");
    };
    let fd = match open_workspace_directory(workspace_root, path) {
        Ok(fd) => fd,
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
            return error_reply(message, "path_denied")
        }
        Err(error) if error.kind() == io::ErrorKind::NotADirectory => {
            return error_reply(message, "not_a_directory")
        }
        Err(_) => return error_reply(message, "list_failed"),
    };
    let raw_fd = fd.into_raw_fd();
    let directory = unsafe { libc::fdopendir(raw_fd) };
    if directory.is_null() {
        unsafe {
            libc::close(raw_fd);
        }
        return error_reply(message, "list_failed");
    }
    let entries = (|| -> Result<Vec<Value>, &'static str> {
        let mut entries = Vec::new();
        let mut scanned = 0usize;
        loop {
            unsafe {
                *libc::__errno_location() = 0;
            }
            let item = unsafe { libc::readdir(directory) };
            if item.is_null() {
                if io::Error::last_os_error().raw_os_error().unwrap_or(0) != 0 {
                    return Err("list_failed");
                }
                break;
            }
            let name = unsafe { std::ffi::CStr::from_ptr((*item).d_name.as_ptr()) };
            let name = name.to_str().map_err(|_| "filename_not_utf8")?;
            if name == "." || name == ".." {
                continue;
            }
            scanned += 1;
            if scanned > MAX_LIST_SCAN_ENTRIES {
                return Err("list_limit_exceeded");
            }
            let name_c = std::ffi::CString::new(name).map_err(|_| "list_failed")?;
            let mut metadata: libc::stat = unsafe { std::mem::zeroed() };
            if unsafe {
                libc::fstatat(
                    raw_fd,
                    name_c.as_ptr(),
                    &mut metadata,
                    libc::AT_SYMLINK_NOFOLLOW,
                )
            } != 0
            {
                return Err("list_failed");
            }
            let kind = match metadata.st_mode & libc::S_IFMT {
                libc::S_IFREG => "file",
                libc::S_IFDIR => "directory",
                libc::S_IFLNK => continue,
                _ => continue,
            };
            if entries.len() >= MAX_LIST_ENTRIES {
                return Err("list_limit_exceeded");
            }
            entries.push(
                json!({ "name": name, "kind": kind, "bytes": metadata.st_size.max(0) as u64 }),
            );
        }
        entries.sort_by(|left, right| {
            left.get("name")
                .and_then(Value::as_str)
                .cmp(&right.get("name").and_then(Value::as_str))
        });
        Ok(entries)
    })();
    unsafe {
        libc::closedir(directory);
    }
    let entries = match entries {
        Ok(entries) => entries,
        Err(code) => return error_reply(message, code),
    };
    message.message_type = MessageType::ExecutionResult;
    message.envelope.payload = json!({ "entries": entries });
    message
}

fn dispatch_glob(
    mut message: ProtocolMessage<Value>,
    workspace_root: &str,
) -> ProtocolMessage<Value> {
    if message.message_type != MessageType::ExecutionLaunch {
        return error_reply(message, "engine_dispatch_unavailable");
    }
    let Some(payload) = message.envelope.payload.as_object() else {
        return error_reply(message, "invalid_tool_request");
    };
    if payload.get("tool").and_then(Value::as_str) != Some("glob") {
        return error_reply(message, "tool_unavailable");
    }
    let Some(arguments) = payload.get("arguments").and_then(Value::as_object) else {
        return error_reply(message, "invalid_tool_request");
    };
    if arguments.keys().any(|key| key != "pattern") {
        return error_reply(message, "invalid_tool_request");
    }
    let Some(pattern) = arguments.get("pattern").and_then(Value::as_str) else {
        return error_reply(message, "invalid_tool_request");
    };
    let matches = match workspace_glob(workspace_root, pattern) {
        Ok(value) => value,
        Err(code) => return error_reply(message, code),
    };
    let result = json!({ "matches": matches });
    if serde_json::to_vec(&result)
        .map(|bytes| bytes.len() > 65_536)
        .unwrap_or(true)
    {
        return error_reply(message, "glob_limit_exceeded");
    }
    message.message_type = MessageType::ExecutionResult;
    message.envelope.payload = result;
    message
}

struct BoundedReader<R> {
    inner: R,
    limit: usize,
    bytes_read: usize,
}

impl<R: Read> Read for BoundedReader<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let remaining_including_overflow =
            self.limit.saturating_add(1).saturating_sub(self.bytes_read);
        if remaining_including_overflow == 0 || buffer.is_empty() {
            return Ok(0);
        }
        let length = buffer.len().min(remaining_including_overflow);
        let read = self.inner.read(&mut buffer[..length])?;
        self.bytes_read += read;
        Ok(read)
    }
}

struct GrepResultSink<'a> {
    path: &'a str,
    matches: &'a mut Vec<Value>,
    invalid_utf8: bool,
    line_too_large: bool,
    limit_reached: bool,
}

impl grep_searcher::Sink for GrepResultSink<'_> {
    type Error = io::Error;

    fn matched(
        &mut self,
        _searcher: &grep_searcher::Searcher,
        matched: &grep_searcher::SinkMatch<'_>,
    ) -> Result<bool, Self::Error> {
        let mut bytes = matched.bytes();
        if bytes.ends_with(
            b"
",
        ) {
            bytes = &bytes[..bytes.len() - 1];
        }
        if bytes.ends_with(
            b"
",
        ) {
            bytes = &bytes[..bytes.len() - 1];
        }
        if bytes.len() > MAX_GREP_LINE_BYTES {
            self.line_too_large = true;
            return Ok(false);
        }
        let text = match std::str::from_utf8(bytes) {
            Ok(text) => text,
            Err(_) => {
                self.invalid_utf8 = true;
                return Ok(false);
            }
        };
        if self.matches.len() >= MAX_GREP_MATCHES {
            self.limit_reached = true;
            return Ok(false);
        }
        let Some(line) = matched.line_number() else {
            return Err(io::Error::other("line_number_unavailable"));
        };
        self.matches
            .push(json!({ "path": self.path, "line": line, "text": text }));
        Ok(true)
    }
}

fn dispatch_grep(
    mut message: ProtocolMessage<Value>,
    workspace_root: &str,
) -> ProtocolMessage<Value> {
    if message.message_type != MessageType::ExecutionLaunch {
        return error_reply(message, "engine_dispatch_unavailable");
    }
    let Some(payload) = message.envelope.payload.as_object() else {
        return error_reply(message, "invalid_tool_request");
    };
    if payload.get("tool").and_then(Value::as_str) != Some("grep") {
        return error_reply(message, "tool_unavailable");
    }
    let Some(arguments) = payload.get("arguments").and_then(Value::as_object) else {
        return error_reply(message, "invalid_tool_request");
    };
    if arguments.keys().any(|key| key != "pattern") {
        return error_reply(message, "invalid_tool_request");
    }
    let Some(pattern) = arguments.get("pattern").and_then(Value::as_str) else {
        return error_reply(message, "invalid_tool_request");
    };
    if pattern.is_empty()
        || pattern.len() > MAX_GREP_PATTERN_BYTES
        || pattern.contains(char::from(0))
    {
        return error_reply(message, "invalid_pattern");
    }
    let matcher = match grep_regex::RegexMatcherBuilder::new().build(pattern) {
        Ok(matcher) => matcher,
        Err(_) => return error_reply(message, "invalid_pattern"),
    };
    let workspace_root_fd = match open_workspace_directory(workspace_root, ".") {
        Ok(fd) => fd,
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
            return error_reply(message, "path_denied")
        }
        Err(_) => return error_reply(message, "grep_failed"),
    };
    let walker = ignore::WalkBuilder::new(workspace_root)
        .hidden(false)
        .follow_links(false)
        .parents(false)
        .git_global(false)
        .threads(1)
        .build();
    let mut searcher = grep_searcher::SearcherBuilder::new()
        .line_number(true)
        .binary_detection(grep_searcher::BinaryDetection::quit(0))
        .build();
    let mut matches = Vec::new();
    let mut scanned = 0usize;
    let mut bytes_scanned = 0usize;
    for entry in walker {
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => return error_reply(message, "grep_failed"),
        };
        if entry.depth() == 0 {
            continue;
        }
        scanned += 1;
        if scanned > MAX_GREP_SCAN_ENTRIES {
            return error_reply(message, "grep_limit_exceeded");
        }
        let Some(file_type) = entry.file_type() else {
            return error_reply(message, "grep_failed");
        };
        if !file_type.is_file() {
            continue;
        }
        let relative = match entry.path().strip_prefix(workspace_root) {
            Ok(path) => path,
            Err(_) => return error_reply(message, "path_denied"),
        };
        let Some(relative_text) = relative.to_str() else {
            return error_reply(message, "filename_not_utf8");
        };
        let fd = match open_workspace_entry_at(&workspace_root_fd, relative_text, libc::O_RDONLY) {
            Ok(fd) => fd,
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
                return error_reply(message, "path_denied")
            }
            Err(_) => return error_reply(message, "grep_failed"),
        };
        let file = std::fs::File::from(fd);
        if !file
            .metadata()
            .map(|metadata| metadata.is_file())
            .unwrap_or(false)
        {
            continue;
        }
        let remaining = MAX_GREP_TOTAL_BYTES.saturating_sub(bytes_scanned);
        let mut reader = BoundedReader {
            inner: file,
            limit: remaining,
            bytes_read: 0,
        };
        let mut sink = GrepResultSink {
            path: relative_text,
            matches: &mut matches,
            invalid_utf8: false,
            line_too_large: false,
            limit_reached: false,
        };
        let search_result = searcher.search_reader(&matcher, &mut reader, &mut sink);
        bytes_scanned = bytes_scanned.saturating_add(reader.bytes_read);
        if search_result.is_err() {
            return error_reply(message, "grep_failed");
        }
        if sink.invalid_utf8 {
            return error_reply(message, "file_is_not_utf8");
        }
        if sink.line_too_large {
            return error_reply(message, "grep_line_limit_exceeded");
        }
        if sink.limit_reached {
            return error_reply(message, "grep_limit_exceeded");
        }
        if bytes_scanned > MAX_GREP_TOTAL_BYTES {
            return error_reply(message, "grep_limit_exceeded");
        }
    }
    matches.sort_by(|left, right| {
        let left_path = left.get("path").and_then(Value::as_str).unwrap_or_default();
        let right_path = right
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or_default();
        left_path.cmp(right_path).then_with(|| {
            left.get("line")
                .and_then(Value::as_u64)
                .cmp(&right.get("line").and_then(Value::as_u64))
        })
    });
    let result = json!({ "matches": matches });
    if serde_json::to_vec(&result)
        .map(|bytes| bytes.len() > 65_536)
        .unwrap_or(true)
    {
        return error_reply(message, "grep_limit_exceeded");
    }
    message.message_type = MessageType::ExecutionResult;
    message.envelope.payload = result;
    message
}

fn run_with_io<R: Read, W: Write>(input: R, output: W, workspace_root: &str) -> io::Result<i32> {
    let mut reader = BufReader::new(input);
    let mut writer = BufWriter::new(output);
    let mut session = EngineSession::default();
    let mut pending_mutation_launch: Option<ProtocolMessage<Value>> = None;
    write_json_line(
        &mut writer,
        &json!({ "type": "engine.ready", "protocolVersion": PROTOCOL_VERSION }),
    )?;

    loop {
        match read_frame(&mut reader)? {
            FrameRead::Eof => return Ok(0),
            FrameRead::TooLarge | FrameRead::Unterminated => return Ok(65),
            FrameRead::Complete(frame) => {
                let message = match parse_message(&frame) {
                    Ok(message) => message,
                    Err(_) => return Ok(65),
                };
                let single_execution_finished =
                    message.message_type == MessageType::ExecutionLaunch;
                let is_mutation_ack = message.message_type == MessageType::ExecutionMutationAck;
                let response = match session.admit(&message) {
                    Ok(()) if single_execution_finished => {
                        match message.envelope.payload.get("tool").and_then(Value::as_str) {
                            Some("bash") => dispatch_bash(message, workspace_root),
                            Some("read") => dispatch_read(message, workspace_root),
                            Some("stat") => dispatch_stat(message, workspace_root),
                            Some("list") => dispatch_list(message, workspace_root),
                            Some("glob") => dispatch_glob(message, workspace_root),
                            Some("grep") => dispatch_grep(message, workspace_root),
                            Some("write") | Some("edit") => {
                                match dispatch_mutation_plan(message, workspace_root) {
                                    Ok(response)
                                        if response.message_type
                                            == MessageType::ExecutionMutationPlanned =>
                                    {
                                        if let Err(code) = session.remember_mutation_plan(&response)
                                        {
                                            error_reply(response, code)
                                        } else {
                                            pending_mutation_launch = Some({
                                                let mut original: ProtocolMessage<Value> =
                                                    serde_json::from_slice(&frame)
                                                        .map_err(io::Error::other)?;
                                                // Supervisor replaces the transport request ID with the consumed authorization ID.
                                                original.envelope.request_id =
                                                    response.envelope.request_id.clone();
                                                original
                                            });
                                            response
                                        }
                                    }
                                    Ok(response) => response,
                                    Err((code, message)) => error_reply(message, code),
                                }
                            }
                            _ => error_reply(message, "tool_unavailable"),
                        }
                    }
                    Ok(()) if is_mutation_ack => {
                        let Some(launch) = pending_mutation_launch.as_ref() else {
                            return Ok(65);
                        };
                        match dispatch_mutation_ack(message, launch, workspace_root) {
                            Ok(response) => {
                                if session.finish_mutation(&response).is_err() {
                                    return Ok(65);
                                }
                                pending_mutation_launch = None;
                                response
                            }
                            Err((code, message)) => error_reply(message, code),
                        }
                    }
                    Ok(()) => error_reply(message, "unsupported_execution_operation"),
                    Err(code) => error_reply(message, code),
                };
                if response.message_type == MessageType::ExecutionMutationApplied {
                    mutation_test_crash("before_applied_response_write");
                }
                let is_mutation_plan =
                    response.message_type == MessageType::ExecutionMutationPlanned;
                write_json_line(
                    &mut writer,
                    &serde_json::to_value(response).map_err(io::Error::other)?,
                )?;
                if is_mutation_plan {
                    mutation_test_crash("after_plan_response_before_ack");
                }
                // This Engine belongs to exactly one isolated resource group and one launch.
                // A planned mutation stays alive only for its one durable ACK and applied reply.
                if single_execution_finished && pending_mutation_launch.is_none() {
                    return Ok(0);
                }
                if is_mutation_ack {
                    return Ok(0);
                }
            }
        }
    }
}

fn run() -> io::Result<i32> {
    run_with_io(io::stdin().lock(), io::stdout().lock(), WORKSPACE_ROOT)
}

fn main() {
    let code = match run() {
        Ok(code) => code,
        Err(_) => 70,
    };
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn bash_uses_the_same_workspace_boundary() {
        let root = mutation_workspace("bash");
        std::fs::write(root.join("one.txt"), "hello\n").unwrap();
        std::os::unix::fs::symlink("one.txt", root.join("link")).unwrap();
        let host = BashWorkspace(root.to_str().unwrap(), u64::MAX, false, Default::default());
        assert_eq!(
            qorkbot_bash::execute("echo late", &BashWorkspace(host.0, 0, false, Default::default())),
            Err("bash_timeout")
        );
        assert_eq!(
            qorkbot_bash::execute("echo *.txt; cat < one.txt | wc -l", &host),
            Ok(("one.txt\n1\n".into(), 0))
        );
        assert_eq!(
            qorkbot_bash::execute(
                "items=(one 'two words'); x=abcabc; printf '<%s>\\n' \"${items[@]}\"; echo \"${x#a*c}\"; echo \"${x//b/X}\"",
                &host
            ),
            Ok(("<one>\n<two words>\nabc\naXcaXc\n".into(), 0))
        );
        assert_eq!(
            qorkbot_bash::execute(
                "[[ -f one.txt && -s one.txt ]] && echo file; [[ -d . ]] && echo dir; [[ -e missing ]] || echo missing",
                &host
            ),
            Ok(("file\ndir\nmissing\n".into(), 0))
        );
        for source in [
            "cat link",
            "cat ../file",
            "cat /etc/passwd",
            "echo x > one.txt",
            "/bin/echo x",
        ] {
            assert!(qorkbot_bash::execute(source, &host).is_err(), "{source}");
        }
        assert_eq!(
            qorkbot_bash::execute("[[ -f link ]]", &host),
            Err("path_denied")
        );
        assert_eq!(
            std::fs::read_to_string(root.join("one.txt")).unwrap(),
            "hello\n"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    fn mutation_workspace(label: &str) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!(
            "qorkbot-engine-mutation-{label}-{}-{}",
            std::process::id(),
            MUTATION_TEMP_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir(&path).unwrap();
        path
    }

    fn mutation_launch(path: &str, content: &str) -> ProtocolMessage<Value> {
        let mut launch: ProtocolMessage<Value> = serde_json::from_str(include_str!(
            "../../../protocol-fixtures/execution.launch.json"
        ))
        .unwrap();
        launch.envelope.request_id = "authorization-1".into();
        launch.envelope.payload["tool"] = json!("write");
        launch.envelope.payload["arguments"] = json!({ "path": path, "content": content });
        launch
    }

    fn mutation_ack(
        launch: &ProtocolMessage<Value>,
        plan: &ProtocolMessage<Value>,
    ) -> ProtocolMessage<Value> {
        let mut ack = launch.clone();
        ack.message_type = MessageType::ExecutionMutationAck;
        ack.envelope.request_id = "mutation-ack-test".into();
        ack.envelope.payload = json!({ "planDigest": mutation_plan_digest(plan).unwrap() });
        ack
    }

    #[test]
    fn reads_exact_limit_and_detects_oversized_frames_without_buffering_them() {
        let mut exact = vec![b'x'; MAX_FRAME_BYTES - 1];
        exact.push(b'\n');
        assert!(matches!(
            read_frame(&mut Cursor::new(exact)),
            Ok(FrameRead::Complete(_))
        ));

        let mut oversized = vec![b'x'; MAX_FRAME_BYTES + 32];
        oversized.push(b'\n');
        let mut reader = Cursor::new(oversized);
        assert!(matches!(read_frame(&mut reader), Ok(FrameRead::TooLarge)));
        assert!(matches!(read_frame(&mut reader), Ok(FrameRead::Eof)));
    }

    #[test]
    fn rejects_unterminated_frames_and_serializes_fail_closed_responses() {
        assert!(matches!(
            read_frame(&mut Cursor::new(b"{}")),
            Ok(FrameRead::Unterminated)
        ));
        let request: ProtocolMessage<Value> = serde_json::from_str(include_str!(
            "../../../protocol-fixtures/execution.prepare.json"
        ))
        .unwrap();
        let response = error_reply(request, "engine_dispatch_unavailable");
        assert_eq!(response.message_type, MessageType::ExecutionError);
        assert_eq!(response.envelope.execution_id, "execution-1");
        assert_eq!(
            response.envelope.payload,
            json!({ "code": "engine_dispatch_unavailable" })
        );
    }

    #[test]
    fn requires_a_single_matching_mutation_ack_for_the_pending_plan() {
        let launch_value: Value = serde_json::from_str(include_str!(
            "../../../protocol-fixtures/execution.launch.json"
        ))
        .unwrap();
        let mut launch = parse_message(&serde_json::to_vec(&launch_value).unwrap()).unwrap();
        launch.envelope.request_id = "authorization-1".into();
        let planned_value: Value = serde_json::from_str(include_str!(
            "../../../protocol-fixtures/execution.mutation_planned.json"
        ))
        .unwrap();
        let planned = parse_message(&serde_json::to_vec(&planned_value).unwrap()).unwrap();
        let ack_value: Value = serde_json::from_str(include_str!(
            "../../../protocol-fixtures/execution.mutation_ack.json"
        ))
        .unwrap();
        let ack = parse_message(&serde_json::to_vec(&ack_value).unwrap()).unwrap();
        let applied_value: Value = serde_json::from_str(include_str!(
            "../../../protocol-fixtures/execution.mutation_applied.json"
        ))
        .unwrap();
        let applied = parse_message(&serde_json::to_vec(&applied_value).unwrap()).unwrap();

        let mut session = EngineSession::default();
        session.admit(&launch).unwrap();
        session.remember_mutation_plan(&planned).unwrap();
        session.admit(&ack).unwrap();

        let mut replay = ack.clone();
        replay.envelope.request_id = "mutation-ack-replay".into();
        assert_eq!(session.admit(&replay), Err("mutation_ack_replayed"));
        session.finish_mutation(&applied).unwrap();

        let mut wrong = EngineSession::default();
        wrong.admit(&launch).unwrap();
        wrong.remember_mutation_plan(&planned).unwrap();
        let mut wrong_ack = ack.clone();
        wrong_ack.envelope.request_id = "mutation-ack-wrong".into();
        wrong_ack.envelope.payload["planDigest"] = json!("f".repeat(64));
        assert_eq!(wrong.admit(&wrong_ack), Err("mutation_ack_digest_mismatch"));

        let mut absent = EngineSession::default();
        absent.admit(&launch).unwrap();
        let mut early_ack = ack;
        early_ack.envelope.request_id = "mutation-ack-early".into();
        assert_eq!(absent.admit(&early_ack), Err("mutation_ack_without_plan"));
    }

    fn read_request(path: &str, max_bytes: Option<u64>) -> ProtocolMessage<Value> {
        let mut request: ProtocolMessage<Value> = serde_json::from_str(include_str!(
            "../../../protocol-fixtures/execution.launch.json"
        ))
        .unwrap();
        request.envelope.payload = match max_bytes {
            Some(max_bytes) => {
                json!({ "tool": "read", "arguments": { "path": path, "maxBytes": max_bytes } })
            }
            None => json!({ "tool": "read", "arguments": { "path": path } }),
        };
        request
    }

    fn test_directory(name: &str) -> std::path::PathBuf {
        let path =
            std::env::temp_dir().join(format!("qorkbot-engine-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn reads_only_bounded_utf8_files_beneath_workspace_root() {
        let root = test_directory("read");
        std::fs::write(root.join("hello.txt"), "hello").unwrap();
        let response = dispatch_read(read_request("hello.txt", None), root.to_str().unwrap());
        assert_eq!(response.message_type, MessageType::ExecutionResult);
        assert_eq!(
            response.envelope.payload,
            json!({ "content": "hello", "bytesRead": 5 })
        );
        let too_large = dispatch_read(read_request("hello.txt", Some(4)), root.to_str().unwrap());
        assert_eq!(
            too_large.envelope.payload,
            json!({ "code": "read_limit_exceeded" })
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn stats_only_workspace_files_and_directories_without_following_symlinks() {
        let root = test_directory("stat");
        std::fs::write(root.join("hello.txt"), "hello").unwrap();
        std::fs::create_dir(root.join("folder")).unwrap();
        let outside = root.parent().unwrap().join(format!(
            "qorkbot-engine-stat-outside-{}",
            std::process::id()
        ));
        std::fs::write(&outside, "secret").unwrap();
        std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();

        let make_request = |path: &str, extra: bool| {
            let mut request: ProtocolMessage<Value> = serde_json::from_str(include_str!(
                "../../../protocol-fixtures/execution.launch.json"
            ))
            .unwrap();
            request.envelope.payload = if extra {
                json!({ "tool": "stat", "arguments": { "path": path, "followSymlinks": true } })
            } else {
                json!({ "tool": "stat", "arguments": { "path": path } })
            };
            request
        };
        let workspace = dispatch_stat(make_request(".", false), root.to_str().unwrap());
        assert_eq!(workspace.envelope.payload["kind"], "directory");
        let file = dispatch_stat(make_request("hello.txt", false), root.to_str().unwrap());
        assert_eq!(file.envelope.payload, json!({ "kind": "file", "bytes": 5 }));
        let directory = dispatch_stat(make_request("folder", false), root.to_str().unwrap());
        let folder_bytes = std::fs::metadata(root.join("folder")).unwrap().len();
        assert_eq!(
            directory.envelope.payload,
            json!({ "kind": "directory", "bytes": folder_bytes })
        );
        for path in ["../secret", "/etc/passwd", "link"] {
            assert_ne!(
                dispatch_stat(make_request(path, false), root.to_str().unwrap()).message_type,
                MessageType::ExecutionResult
            );
        }
        assert_eq!(
            dispatch_stat(make_request("hello.txt", true), root.to_str().unwrap())
                .envelope
                .payload,
            json!({ "code": "invalid_tool_request" })
        );
        let _ = std::fs::remove_file(outside);
        let _ = std::fs::remove_dir_all(root);
    }

    fn grep_request(pattern: &str) -> ProtocolMessage<Value> {
        let mut request: ProtocolMessage<Value> = serde_json::from_str(include_str!(
            "../../../protocol-fixtures/execution.launch.json"
        ))
        .unwrap();
        request.envelope.payload = json!({ "tool": "grep", "arguments": { "pattern": pattern } });
        request
    }

    #[test]
    fn searches_bounded_workspace_text_with_regex_and_rejects_bad_patterns() {
        let root = test_directory("grep");
        std::fs::create_dir(root.join("src")).unwrap();
        std::fs::write(root.join("readme.txt"), "Alpha 123\nno match\nAlpha 456\n").unwrap();
        std::fs::write(root.join("src/lib.rs"), "alpha 789\n").unwrap();
        std::fs::write(root.join(".ignore"), "ignored.txt\n").unwrap();
        std::fs::write(root.join("ignored.txt"), "Alpha 999\n").unwrap();
        std::fs::write(root.join("binary.dat"), b"binaryOnly\n\0binaryOnly\n").unwrap();
        let outside = root.parent().unwrap().join(format!(
            "qorkbot-engine-grep-outside-{}",
            std::process::id()
        ));
        std::fs::write(&outside, "secretMatch\n").unwrap();
        std::os::unix::fs::symlink(&outside, root.join("linked.txt")).unwrap();

        let response = dispatch_grep(grep_request("Alpha [0-9]+"), root.to_str().unwrap());
        assert_eq!(response.message_type, MessageType::ExecutionResult);
        assert_eq!(
            response.envelope.payload["matches"],
            json!([
                { "path": "readme.txt", "line": 1, "text": "Alpha 123" },
                { "path": "readme.txt", "line": 3, "text": "Alpha 456" },
            ])
        );
        assert_eq!(
            dispatch_grep(grep_request("alpha [0-9]+"), root.to_str().unwrap())
                .envelope
                .payload["matches"],
            json!([{ "path": "src/lib.rs", "line": 1, "text": "alpha 789" }])
        );
        assert_eq!(
            dispatch_grep(grep_request("binaryOnly"), root.to_str().unwrap())
                .envelope
                .payload["matches"],
            json!([])
        );
        for pattern in ["", "[", "a\0b"] {
            assert_eq!(
                dispatch_grep(grep_request(pattern), root.to_str().unwrap())
                    .envelope
                    .payload,
                json!({ "code": "invalid_pattern" })
            );
        }
        let oversized_pattern = "a".repeat(MAX_GREP_PATTERN_BYTES + 1);
        assert_eq!(
            dispatch_grep(grep_request(&oversized_pattern), root.to_str().unwrap())
                .envelope
                .payload,
            json!({ "code": "invalid_pattern" })
        );
        let _ = std::fs::remove_file(outside);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn bounds_grep_matches_line_size_and_total_scanned_bytes() {
        let root = test_directory("grep-limits");
        let mut many_lines = Vec::new();
        for _ in 0..=MAX_GREP_MATCHES {
            many_lines.extend_from_slice(b"hit\n");
        }
        std::fs::write(root.join("many.txt"), many_lines).unwrap();
        assert_eq!(
            dispatch_grep(grep_request("hit"), root.to_str().unwrap())
                .envelope
                .payload,
            json!({ "code": "grep_limit_exceeded" })
        );

        let long_line = vec![b'x'; MAX_GREP_LINE_BYTES + 1];
        std::fs::write(root.join("long.txt"), &long_line).unwrap();
        assert_eq!(
            dispatch_grep(grep_request("x"), root.to_str().unwrap())
                .envelope
                .payload,
            json!({ "code": "grep_line_limit_exceeded" })
        );

        let total = test_directory("grep-total-limit");
        std::fs::write(
            total.join("large.txt"),
            vec![b'a'; MAX_GREP_TOTAL_BYTES + 1],
        )
        .unwrap();
        assert_eq!(
            dispatch_grep(grep_request("not-present"), total.to_str().unwrap())
                .envelope
                .payload,
            json!({ "code": "grep_limit_exceeded" })
        );
        let scan = test_directory("grep-scan-limit");
        for index in 0..=MAX_GREP_SCAN_ENTRIES {
            std::fs::write(scan.join(format!("item-{index:04}.skip")), b"").unwrap();
        }
        assert_eq!(
            dispatch_grep(grep_request("not-present"), scan.to_str().unwrap())
                .envelope
                .payload,
            json!({ "code": "grep_limit_exceeded" })
        );
        let _ = std::fs::remove_dir_all(scan);
        let _ = std::fs::remove_dir_all(total);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn mutation_crash_boundary_subprocess() {
        let stages = [
            "after_plan_response_before_ack",
            "after_ack_before_temp_create",
            "after_temp_sync_before_replace",
            "after_replace_before_directory_sync",
            "after_directory_sync_before_applied",
            "before_applied_response_write",
        ];
        if let Ok(stage) = std::env::var("QORKBOT_TEST_MUTATION_CRASH") {
            assert!(stages.contains(&stage.as_str()));
            let root = std::env::var("QORKBOT_TEST_MUTATION_ROOT").unwrap();
            let output_path = std::env::var("QORKBOT_TEST_MUTATION_OUTPUT").unwrap();
            let launch = mutation_launch("notes.txt", "after\n");
            let plan = dispatch_mutation_plan(launch.clone(), &root).unwrap();
            let ack = mutation_ack(&launch, &plan);
            let mut input = serde_json::to_vec(&launch).unwrap();
            input.push(b'\n');
            if stage != "after_plan_response_before_ack" {
                input.extend(serde_json::to_vec(&ack).unwrap());
                input.push(b'\n');
            }
            let output = std::fs::File::create(output_path).unwrap();
            let _ = run_with_io(Cursor::new(input), output, &root).unwrap();
            panic!("mutation crash failpoint did not terminate the child");
        }

        for stage in stages {
            let root = mutation_workspace("crash-window");
            let target = root.join("notes.txt");
            std::fs::write(&target, b"before\n").unwrap();
            let output_path = root.with_extension(format!("{stage}.jsonl"));
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "tests::mutation_crash_boundary_subprocess",
                    "--nocapture",
                ])
                .env("QORKBOT_TEST_MUTATION_CRASH", stage)
                .env("QORKBOT_TEST_MUTATION_ROOT", &root)
                .env("QORKBOT_TEST_MUTATION_OUTPUT", &output_path)
                .env(
                    "QORKBOT_MUTATION_NAMESPACE",
                    "0123456789abcdef0123456789abcdef",
                )
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .unwrap();
            use std::os::unix::process::ExitStatusExt;
            assert_eq!(status.signal(), Some(libc::SIGKILL), "stage {stage}");
            let expected = if matches!(
                stage,
                "after_plan_response_before_ack"
                    | "after_ack_before_temp_create"
                    | "after_temp_sync_before_replace"
            ) {
                b"before\n".as_slice()
            } else {
                b"after\n".as_slice()
            };
            assert_eq!(std::fs::read(&target).unwrap(), expected, "stage {stage}");
            let output = std::fs::read_to_string(&output_path).unwrap();
            let frames = output.lines().collect::<Vec<_>>();
            assert_eq!(frames.len(), 2, "stage {stage}: {output}");
            assert!(
                frames[0].contains("engine.ready"),
                "stage {stage}: {output}"
            );
            assert!(
                frames[1].contains("execution.mutation_planned"),
                "stage {stage}: {output}"
            );
            assert!(
                !output.contains("execution.mutation_applied"),
                "stage {stage}: {output}"
            );
            let has_temp = std::fs::read_dir(&root).unwrap().any(|entry| {
                entry
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".qorkbot-mutation-")
            });
            assert_eq!(
                has_temp,
                stage == "after_temp_sync_before_replace",
                "stage {stage}: mutation temp cleanup"
            );
            let _ = std::fs::remove_file(output_path);
            std::fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn plans_then_atomically_replaces_a_regular_file_only_after_matching_ack() {
        let root = mutation_workspace("apply");
        let target = root.join("notes.txt");
        std::fs::write(&target, b"before\n").unwrap();
        let launch = mutation_launch("notes.txt", "after\n");
        let plan = dispatch_mutation_plan(launch.clone(), root.to_str().unwrap()).unwrap();
        assert_eq!(plan.message_type, MessageType::ExecutionMutationPlanned);
        assert_eq!(std::fs::read(&target).unwrap(), b"before\n");
        let ack = mutation_ack(&launch, &plan);
        let applied = dispatch_mutation_ack(ack, &launch, root.to_str().unwrap()).unwrap();
        assert_eq!(applied.message_type, MessageType::ExecutionMutationApplied);
        assert_eq!(applied.envelope.payload["receipt"]["appliedMarker"], true);
        assert_eq!(std::fs::read(&target).unwrap(), b"after\n");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn engine_session_waits_for_durable_ack_before_atomic_replace_then_exits() {
        let root = mutation_workspace("session");
        let target = root.join("notes.txt");
        std::fs::write(&target, b"before\n").unwrap();
        let launch = mutation_launch("notes.txt", "after\n");
        let plan = dispatch_mutation_plan(launch.clone(), root.to_str().unwrap()).unwrap();
        let ack = mutation_ack(&launch, &plan);
        let mut input = serde_json::to_vec(&launch).unwrap();
        input.push(b'\n');
        input.extend(serde_json::to_vec(&ack).unwrap());
        input.push(b'\n');
        let mut output = Vec::new();
        assert_eq!(
            run_with_io(input.as_slice(), &mut output, root.to_str().unwrap()).unwrap(),
            0
        );
        let lines = output
            .split(|byte| *byte == b'\n')
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>();
        assert_eq!(lines.len(), 3);
        let ready: Value = serde_json::from_slice(lines[0]).unwrap();
        assert_eq!(ready["type"], "engine.ready");
        let planned = parse_message(lines[1]).unwrap();
        let applied = parse_message(lines[2]).unwrap();
        assert_eq!(planned.message_type, MessageType::ExecutionMutationPlanned);
        assert_eq!(applied.message_type, MessageType::ExecutionMutationApplied);
        assert_eq!(std::fs::read(&target).unwrap(), b"after\n");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn recognizes_content_noop_without_creating_a_plan_or_replacing_the_inode() {
        let root = mutation_workspace("noop");
        let target = root.join("notes.txt");
        std::fs::write(&target, b"same\n").unwrap();
        let before = std::fs::metadata(&target).unwrap();
        let result = dispatch_mutation_plan(
            mutation_launch("notes.txt", "same\n"),
            root.to_str().unwrap(),
        )
        .unwrap();
        let after = std::fs::metadata(&target).unwrap();
        assert_eq!(result.message_type, MessageType::ExecutionResult);
        assert_eq!(result.envelope.payload["noOp"], true);
        assert_eq!(before.ino(), after.ino());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_external_target_changes_after_plan_without_overwriting_them() {
        let root = mutation_workspace("external");
        let target = root.join("notes.txt");
        std::fs::write(&target, b"before\n").unwrap();
        let launch = mutation_launch("notes.txt", "desired\n");
        let plan = dispatch_mutation_plan(launch.clone(), root.to_str().unwrap()).unwrap();
        std::fs::write(&target, b"external\n").unwrap();
        let ack = mutation_ack(&launch, &plan);
        assert_eq!(
            dispatch_mutation_ack(ack, &launch, root.to_str().unwrap())
                .unwrap_err()
                .0,
            "mutation_target_changed"
        );
        assert_eq!(std::fs::read(&target).unwrap(), b"external\n");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn detects_same_bytes_metadata_drift_between_plan_and_ack() {
        use std::os::unix::fs::PermissionsExt;
        let root = mutation_workspace("metadata-drift");
        let target = root.join("notes.txt");
        std::fs::write(&target, b"before\n").unwrap();
        let launch = mutation_launch("notes.txt", "desired\n");
        let plan = dispatch_mutation_plan(launch.clone(), root.to_str().unwrap()).unwrap();
        let original_mode = std::fs::metadata(&target).unwrap().mode();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600)).unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(original_mode)).unwrap();
        let ack = mutation_ack(&launch, &plan);
        assert_eq!(
            dispatch_mutation_ack(ack, &launch, root.to_str().unwrap())
                .unwrap_err()
                .0,
            "mutation_target_changed"
        );
        assert_eq!(std::fs::read(&target).unwrap(), b"before\n");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn refuses_symlink_targets_before_planning() {
        use std::os::unix::fs::symlink;
        let root = mutation_workspace("symlink");
        std::fs::write(root.join("real.txt"), b"before\n").unwrap();
        symlink("real.txt", root.join("link.txt")).unwrap();
        let result = dispatch_mutation_plan(
            mutation_launch("link.txt", "after\n"),
            root.to_str().unwrap(),
        );
        assert!(result.is_err());
        assert_eq!(std::fs::read(root.join("real.txt")).unwrap(), b"before\n");
        std::fs::remove_dir_all(root).unwrap();
    }

    fn glob_request(pattern: &str) -> ProtocolMessage<Value> {
        let mut request: ProtocolMessage<Value> = serde_json::from_str(include_str!(
            "../../../protocol-fixtures/execution.launch.json"
        ))
        .unwrap();
        request.envelope.payload = json!({ "tool": "glob", "arguments": { "pattern": pattern } });
        request
    }

    #[test]
    fn matches_workspace_globs_without_following_symlinks_and_with_bounded_results() {
        let root = test_directory("glob");
        std::fs::write(root.join("main.rs"), "root").unwrap();
        std::fs::create_dir(root.join("src")).unwrap();
        std::fs::write(root.join("src/lib.rs"), "nested").unwrap();
        std::fs::write(root.join("src/readme.md"), "docs").unwrap();
        std::fs::write(root.join(".hidden.rs"), "hidden").unwrap();
        std::fs::write(root.join(".ignore"), "ignored.txt\n").unwrap();
        std::fs::write(root.join("ignored.txt"), "ignored").unwrap();
        let outside = root.parent().unwrap().join(format!(
            "qorkbot-engine-glob-outside-{}",
            std::process::id()
        ));
        std::fs::write(&outside, "secret").unwrap();
        std::os::unix::fs::symlink(&outside, root.join("linked.rs")).unwrap();

        let nested = dispatch_glob(glob_request("**/*.rs"), root.to_str().unwrap());
        assert_eq!(nested.message_type, MessageType::ExecutionResult);
        assert_eq!(
            nested.envelope.payload["matches"],
            json!([".hidden.rs", "main.rs", "src/lib.rs"])
        );
        let root_only = dispatch_glob(glob_request("*.rs"), root.to_str().unwrap());
        assert_eq!(
            root_only.envelope.payload["matches"],
            json!([".hidden.rs", "main.rs"])
        );
        for pattern in ["../*.rs", "/etc/*", "", "["] {
            assert_eq!(
                dispatch_glob(glob_request(pattern), root.to_str().unwrap())
                    .envelope
                    .payload,
                json!({ "code": "invalid_pattern" })
            );
        }
        assert_eq!(
            dispatch_glob(glob_request("*.txt"), root.to_str().unwrap())
                .envelope
                .payload,
            json!({ "matches": [] })
        );

        let oversized = test_directory("glob-overflow");
        for index in 0..=MAX_GLOB_MATCHES {
            std::fs::write(oversized.join(format!("file-{index:03}.txt")), "x").unwrap();
        }
        assert_eq!(
            dispatch_glob(glob_request("*.txt"), oversized.to_str().unwrap())
                .envelope
                .payload,
            json!({ "code": "glob_limit_exceeded" })
        );
        let scan_limited = test_directory("glob-scan-overflow");
        for index in 0..=MAX_GLOB_SCAN_ENTRIES {
            std::fs::write(scan_limited.join(format!("item-{index:04}.skip")), "x").unwrap();
        }
        assert_eq!(
            dispatch_glob(glob_request("*.rs"), scan_limited.to_str().unwrap())
                .envelope
                .payload,
            json!({ "code": "glob_limit_exceeded" })
        );
        let _ = std::fs::remove_dir_all(scan_limited);
        let _ = std::fs::remove_file(outside);
        let _ = std::fs::remove_dir_all(oversized);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn lists_sorted_bounded_directories_without_following_symlinks() {
        let root = test_directory("list");
        std::fs::write(root.join("z.txt"), "last").unwrap();
        std::fs::write(root.join("a.txt"), "first").unwrap();
        std::fs::create_dir(root.join("folder")).unwrap();
        let outside = root.parent().unwrap().join(format!(
            "qorkbot-engine-list-outside-{}",
            std::process::id()
        ));
        std::fs::write(&outside, "secret").unwrap();
        std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
        let make_request = |path: &str| {
            let mut request: ProtocolMessage<Value> = serde_json::from_str(include_str!(
                "../../../protocol-fixtures/execution.launch.json"
            ))
            .unwrap();
            request.envelope.payload = json!({ "tool": "list", "arguments": { "path": path } });
            request
        };
        let response = dispatch_list(make_request("."), root.to_str().unwrap());
        assert_eq!(response.message_type, MessageType::ExecutionResult);
        assert_eq!(
            response.envelope.payload["entries"],
            json!([
                { "name": "a.txt", "kind": "file", "bytes": 5 },
                { "name": "folder", "kind": "directory", "bytes": std::fs::metadata(root.join("folder")).unwrap().len() },
                { "name": "z.txt", "kind": "file", "bytes": 4 },
            ])
        );
        assert_eq!(
            dispatch_list(make_request("a.txt"), root.to_str().unwrap())
                .envelope
                .payload,
            json!({ "code": "not_a_directory" })
        );
        assert_eq!(
            dispatch_list(make_request("../"), root.to_str().unwrap())
                .envelope
                .payload,
            json!({ "code": "path_denied" })
        );
        let oversized = test_directory("list-overflow");
        for index in 0..=MAX_LIST_ENTRIES {
            std::fs::write(oversized.join(format!("entry-{index:03}")), "x").unwrap();
        }
        assert_eq!(
            dispatch_list(make_request("."), oversized.to_str().unwrap())
                .envelope
                .payload,
            json!({ "code": "list_limit_exceeded" })
        );
        let _ = std::fs::remove_file(outside);
        let _ = std::fs::remove_dir_all(oversized);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn denies_parent_paths_absolute_paths_and_symlinks() {
        let root = test_directory("paths");
        let outside = root
            .parent()
            .unwrap()
            .join(format!("qorkbot-engine-outside-{}", std::process::id()));
        std::fs::write(&outside, "secret").unwrap();
        std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
        for path in ["../secret", "/etc/passwd", "link"] {
            let response = dispatch_read(read_request(path, None), root.to_str().unwrap());
            assert_ne!(
                response.message_type,
                MessageType::ExecutionResult,
                "accepted {path}"
            );
        }
        let _ = std::fs::remove_file(outside);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn binds_each_engine_process_to_one_execution_and_one_launch_attempt() {
        let launch: ProtocolMessage<Value> = serde_json::from_str(include_str!(
            "../../../protocol-fixtures/execution.launch.json"
        ))
        .unwrap();
        let mut session = EngineSession::default();
        session.admit(&launch).unwrap();

        let mut replay = launch.clone();
        assert_eq!(session.admit(&replay).unwrap_err(), "duplicate_request");
        replay.envelope.request_id = "new-request-id".into();
        assert_eq!(
            session.admit(&replay).unwrap_err(),
            "launch_authorization_already_used"
        );

        let mut switched = launch;
        switched.envelope.request_id = "switched-execution-request".into();
        switched.envelope.bot_id = "different-bot".into();
        assert_eq!(
            session.admit(&switched).unwrap_err(),
            "execution_identity_mismatch"
        );
    }
}
