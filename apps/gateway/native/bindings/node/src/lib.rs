use napi::Error;
use napi_derive::napi;
use qorkbot_sandbox::SandboxExecutionProfile;

#[napi]
pub fn validate_sandbox_profile(profile_json: String) -> napi::Result<String> {
    let profile = SandboxExecutionProfile::parse_and_validate(&profile_json)
        .map_err(|error| Error::from_reason(error.to_string()))?;
    let canonical_profile = serde_json::to_string(&profile)
        .map_err(|_| Error::from_reason("profile_serialization_failed"))?;
    let digest = profile
        .digest()
        .map_err(|error| Error::from_reason(error.to_string()))?;
    serde_json::to_string(&serde_json::json!({
        "profile": serde_json::from_str::<serde_json::Value>(&canonical_profile)
            .map_err(|_| Error::from_reason("profile_serialization_failed"))?,
        "profileDigest": digest,
        "enforcement": "unavailable",
    }))
    .map_err(|_| Error::from_reason("profile_serialization_failed"))
}

#[napi]
pub fn native_backend_status() -> String {
    "unavailable".to_owned()
}

#[napi]
pub fn cleanup_mutation_temp(
    workspace_root: String,
    target_relative_path: String,
    namespace: String,
) -> napi::Result<bool> {
    qorkbot_sandbox::cleanup_mutation_temp(&workspace_root, &target_relative_path, &namespace)
        .map_err(|error| Error::from_reason(error))
}
