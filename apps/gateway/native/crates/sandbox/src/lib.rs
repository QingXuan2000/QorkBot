use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::ffi::CString;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

const MAX_MEMORY_BYTES: u64 = 512 * 1024 * 1024;
const MAX_PROCESSES: u32 = 64;
const MAX_CPU_QUOTA_PERCENT: u32 = 100;
const MAX_DURATION_MS: u64 = 120_000;
const MAX_OPEN_FILES: u32 = 256;
const MAX_SINGLE_FILE_BYTES: u64 = 128 * 1024 * 1024;
const MAX_TEMPORARY_DIRECTORY_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SandboxExecutionProfile {
    pub version: u32,
    pub filesystem: FilesystemProfile,
    pub process: ProcessProfile,
    pub network: NetworkProfile,
    pub resources: ResourceProfile,
    pub environment: EnvironmentProfile,
    pub output: OutputProfile,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FilesystemProfile {
    pub workspace_root: String,
    pub readable_roots: Vec<String>,
    pub writable_roots: Vec<String>,
    pub runtime_roots: Vec<String>,
    pub private_temporary_directory: bool,
    pub max_temporary_directory_bytes: u64,
    pub allow_external_filesystem: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProcessProfile {
    pub allow_process_execution: bool,
    pub no_new_privileges: bool,
    pub isolated_pid_namespace: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NetworkProfile {
    pub mode: String,
    pub independent_namespace: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResourceProfile {
    pub max_memory_bytes: u64,
    pub max_processes: u32,
    pub cpu_quota_percent: u32,
    pub max_duration_ms: u64,
    pub max_open_files: u32,
    pub max_single_file_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnvironmentProfile {
    pub inherit_host_environment: bool,
    pub allowed_variables: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OutputProfile {
    pub max_stdout_bytes: u64,
    pub max_stderr_bytes: u64,
    pub max_result_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProfileError(pub &'static str);

impl std::fmt::Display for ProfileError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.0)
    }
}

impl std::error::Error for ProfileError {}

/// Remove the unique temporary file left by a killed mutation Engine.
/// The caller must first prove that the execution cgroup is empty.
pub fn cleanup_mutation_temp(
    workspace_root: &str,
    target_relative_path: &str,
    namespace: &str,
) -> Result<bool, &'static str> {
    if namespace.len() != 32 || !namespace.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("mutation_namespace_invalid");
    }
    let components = target_relative_path.split('/').collect::<Vec<_>>();
    if components.is_empty()
        || components
            .iter()
            .any(|part| part.is_empty() || *part == "." || *part == ".." || part.contains('\0'))
    {
        return Err("mutation_path_invalid");
    }
    let root = CString::new(workspace_root).map_err(|_| "workspace_path_invalid")?;
    let root_fd = unsafe {
        libc::open(
            root.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
        )
    };
    if root_fd < 0 {
        return Err("workspace_unavailable");
    }
    let mut parent = unsafe { OwnedFd::from_raw_fd(root_fd) };
    for component in &components[..components.len() - 1] {
        let name = CString::new(component.as_bytes()).map_err(|_| "mutation_path_invalid")?;
        let fd = unsafe {
            libc::openat(
                parent.as_raw_fd(),
                name.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
            )
        };
        if fd < 0 {
            return Err("mutation_parent_unavailable");
        }
        parent = unsafe { OwnedFd::from_raw_fd(fd) };
    }
    let temp_name = CString::new(format!(".qorkbot-mutation-{namespace}"))
        .map_err(|_| "mutation_namespace_invalid")?;
    let mut metadata = unsafe { std::mem::zeroed::<libc::stat>() };
    if unsafe {
        libc::fstatat(
            parent.as_raw_fd(),
            temp_name.as_ptr(),
            &mut metadata,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    } != 0
    {
        if std::io::Error::last_os_error().kind() == std::io::ErrorKind::NotFound {
            return Ok(false);
        }
        return Err("mutation_temp_inspection_failed");
    }
    if metadata.st_mode & libc::S_IFMT != libc::S_IFREG
        || metadata.st_uid != unsafe { libc::geteuid() }
    {
        return Err("mutation_temp_identity_mismatch");
    }
    if unsafe { libc::unlinkat(parent.as_raw_fd(), temp_name.as_ptr(), 0) } != 0 {
        return Err("mutation_temp_cleanup_failed");
    }
    Ok(true)
}

impl SandboxExecutionProfile {
    pub fn parse_and_validate(input: &str) -> Result<Self, ProfileError> {
        let profile: Self =
            serde_json::from_str(input).map_err(|_| ProfileError("invalid_profile"))?;
        profile.validate()?;
        Ok(profile)
    }

    pub fn validate(&self) -> Result<(), ProfileError> {
        if self.version != 1 {
            return Err(ProfileError("unsupported_profile_version"));
        }
        if !is_absolute_path(&self.filesystem.workspace_root)
            || self
                .filesystem
                .readable_roots
                .iter()
                .any(|root| !is_absolute_path(root))
            || self
                .filesystem
                .writable_roots
                .iter()
                .any(|root| !is_absolute_path(root))
            || self
                .filesystem
                .runtime_roots
                .iter()
                .any(|root| !is_absolute_path(root))
        {
            return Err(ProfileError("profile_paths_must_be_absolute"));
        }
        if !self.filesystem.private_temporary_directory
            || self.filesystem.allow_external_filesystem
            || self.filesystem.max_temporary_directory_bytes == 0
            || self.filesystem.max_temporary_directory_bytes > MAX_TEMPORARY_DIRECTORY_BYTES
        {
            return Err(ProfileError("filesystem_profile_not_isolated"));
        }
        if !self.process.no_new_privileges || !self.process.isolated_pid_namespace {
            return Err(ProfileError("required_process_isolation_missing"));
        }
        let isolated = self.network.mode == "none" && self.network.independent_namespace;
        let shared = self.network.mode == "full" && !self.network.independent_namespace;
        if !isolated && !shared {
            return Err(ProfileError("network_profile_not_isolated"));
        }
        let r = &self.resources;
        if r.max_memory_bytes == 0
            || r.max_memory_bytes > MAX_MEMORY_BYTES
            || r.max_processes == 0
            || r.max_processes > MAX_PROCESSES
            || r.cpu_quota_percent == 0
            || r.cpu_quota_percent > MAX_CPU_QUOTA_PERCENT
            || r.max_duration_ms == 0
            || r.max_duration_ms > MAX_DURATION_MS
            || r.max_open_files == 0
            || r.max_open_files > MAX_OPEN_FILES
            || r.max_single_file_bytes == 0
            || r.max_single_file_bytes > MAX_SINGLE_FILE_BYTES
        {
            return Err(ProfileError("resource_profile_out_of_bounds"));
        }
        if self.environment.inherit_host_environment {
            return Err(ProfileError("host_environment_inheritance_forbidden"));
        }
        if self
            .environment
            .allowed_variables
            .keys()
            .any(|key| !is_environment_key(key))
        {
            return Err(ProfileError("invalid_environment_variable_name"));
        }
        if self.output.max_stdout_bytes == 0
            || self.output.max_stderr_bytes == 0
            || self.output.max_result_bytes == 0
            || self.output.max_result_bytes
                > self
                    .output
                    .max_stdout_bytes
                    .saturating_add(self.output.max_stderr_bytes)
        {
            return Err(ProfileError("output_profile_out_of_bounds"));
        }
        Ok(())
    }

    pub fn digest(&self) -> Result<String, ProfileError> {
        let canonical = serde_json::to_vec(self).map_err(|_| ProfileError("invalid_profile"))?;
        let mut hasher = Sha256::new();
        hasher.update(canonical);
        Ok(format!("{:x}", hasher.finalize()))
    }
}

fn is_absolute_path(path: &str) -> bool {
    path.starts_with('/') && !path.trim().is_empty() && !path.contains('\0')
}

#[cfg(test)]
mod mutation_temp_tests {
    use super::cleanup_mutation_temp;

    fn root(label: &str) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!(
            "qorkbot-mutation-cleanup-{label}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn removes_only_the_execution_scoped_temp_file() {
        let root = root("exact");
        let target = root.join("nested");
        std::fs::create_dir(&target).unwrap();
        std::fs::write(
            target.join(".qorkbot-mutation-0123456789abcdef0123456789abcdef"),
            b"partial",
        )
        .unwrap();
        std::fs::write(
            target.join(".qorkbot-mutation-fedcba9876543210fedcba9876543210"),
            b"other",
        )
        .unwrap();
        assert!(cleanup_mutation_temp(
            root.to_str().unwrap(),
            "nested/file.txt",
            "0123456789abcdef0123456789abcdef"
        )
        .unwrap());
        assert!(!target
            .join(".qorkbot-mutation-0123456789abcdef0123456789abcdef")
            .exists());
        assert!(target
            .join(".qorkbot-mutation-fedcba9876543210fedcba9876543210")
            .exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn refuses_to_follow_a_symlinked_target_parent() {
        let root = root("symlink");
        let outside = root.with_extension("outside");
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(
            outside.join(".qorkbot-mutation-0123456789abcdef0123456789abcdef"),
            b"keep",
        )
        .unwrap();
        std::os::unix::fs::symlink(&outside, root.join("linked")).unwrap();
        assert_eq!(
            cleanup_mutation_temp(
                root.to_str().unwrap(),
                "linked/file.txt",
                "0123456789abcdef0123456789abcdef"
            ),
            Err("mutation_parent_unavailable")
        );
        assert!(outside
            .join(".qorkbot-mutation-0123456789abcdef0123456789abcdef")
            .exists());
        std::fs::remove_dir_all(root).unwrap();
        std::fs::remove_dir_all(outside).unwrap();
    }
}

fn is_environment_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 128
        && key.bytes().enumerate().all(|(index, byte)| {
            byte == b'_' || byte.is_ascii_alphabetic() || (index > 0 && byte.is_ascii_digit())
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_profile() -> SandboxExecutionProfile {
        SandboxExecutionProfile {
            version: 1,
            filesystem: FilesystemProfile {
                workspace_root: "/workspace/bot".into(),
                readable_roots: vec!["/workspace/bot".into()],
                writable_roots: vec![],
                runtime_roots: vec!["/usr".into()],
                private_temporary_directory: true,
                max_temporary_directory_bytes: 8 * 1024 * 1024,
                allow_external_filesystem: false,
            },
            process: ProcessProfile {
                allow_process_execution: false,
                no_new_privileges: true,
                isolated_pid_namespace: true,
            },
            network: NetworkProfile {
                mode: "none".into(),
                independent_namespace: true,
            },
            resources: ResourceProfile {
                max_memory_bytes: 64 * 1024 * 1024,
                max_processes: 8,
                cpu_quota_percent: 50,
                max_duration_ms: 10_000,
                max_open_files: 64,
                max_single_file_bytes: 1024 * 1024,
            },
            environment: EnvironmentProfile {
                inherit_host_environment: false,
                allowed_variables: BTreeMap::new(),
            },
            output: OutputProfile {
                max_stdout_bytes: 4096,
                max_stderr_bytes: 4096,
                max_result_bytes: 8192,
            },
        }
    }

    #[test]
    fn accepts_a_bounded_profile_and_produces_a_stable_digest() {
        let profile = valid_profile();
        profile.validate().unwrap();
        assert_eq!(profile.digest().unwrap(), profile.digest().unwrap());
        assert_eq!(profile.digest().unwrap().len(), 64);
    }

    #[test]
    fn rejects_policy_expansion_and_invalid_paths() {
        let mut profile = valid_profile();
        profile.network.mode = "full".into();
        assert_eq!(
            profile.validate().unwrap_err().0,
            "network_profile_not_isolated"
        );
        profile.network.independent_namespace = false;
        profile.validate().unwrap();
        profile = valid_profile();
        profile.network.mode = "restricted".into();
        assert_eq!(
            profile.validate().unwrap_err().0,
            "network_profile_not_isolated"
        );
        profile = valid_profile();
        profile.filesystem.workspace_root = "relative".into();
        assert_eq!(
            profile.validate().unwrap_err().0,
            "profile_paths_must_be_absolute"
        );
        profile = valid_profile();
        profile.filesystem.max_temporary_directory_bytes = MAX_TEMPORARY_DIRECTORY_BYTES + 1;
        assert_eq!(
            profile.validate().unwrap_err().0,
            "filesystem_profile_not_isolated"
        );
        profile = valid_profile();
        profile.filesystem.max_temporary_directory_bytes = 0;
        assert_eq!(
            profile.validate().unwrap_err().0,
            "filesystem_profile_not_isolated"
        );
        profile = valid_profile();
        profile.resources.max_memory_bytes = MAX_MEMORY_BYTES + 1;
        assert_eq!(
            profile.validate().unwrap_err().0,
            "resource_profile_out_of_bounds"
        );
    }

    #[test]
    fn rejects_unknown_profile_fields_and_inherited_environment() {
        let mut profile = valid_profile();
        profile.environment.inherit_host_environment = true;
        assert_eq!(
            profile.validate().unwrap_err().0,
            "host_environment_inheritance_forbidden"
        );
        assert_eq!(
            SandboxExecutionProfile::parse_and_validate("{\"version\":1,\"unexpected\":true}")
                .unwrap_err()
                .0,
            "invalid_profile"
        );
    }

    #[test]
    fn accepts_the_shared_read_only_profile_fixture_and_stable_digest() {
        let profile = SandboxExecutionProfile::parse_and_validate(include_str!(
            "../../../protocol-fixtures/read-only-sandbox-profile.json"
        ))
        .unwrap();
        assert_eq!(profile.filesystem.writable_roots.len(), 0);
        assert_eq!(profile.network.mode, "none");
        assert_eq!(profile.resources.max_single_file_bytes, 65_536);
        assert_eq!(profile.digest().unwrap().len(), 64);
    }
}
