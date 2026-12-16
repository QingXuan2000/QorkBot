use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::time::{SystemTime, UNIX_EPOCH};

pub const PROTOCOL_VERSION: u32 = 1;
pub const MAX_FRAME_BYTES: usize = 1_048_576;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionPurpose {
    ToolAttempt,
    Reconciliation,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionEnvelope<T> {
    pub protocol_version: u32,
    pub request_id: String,
    pub execution_id: String,
    pub worker_identity: String,
    pub bot_id: String,
    pub run_id: String,
    pub tool_call_id: String,
    pub purpose: ExecutionPurpose,
    pub permission_profile_id: String,
    pub permission_digest: String,
    pub sandbox_profile_digest: String,
    pub payload: T,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum MessageType {
    #[serde(rename = "execution.prepare")]
    ExecutionPrepare,
    #[serde(rename = "execution.prepared")]
    ExecutionPrepared,
    #[serde(rename = "execution.launch")]
    ExecutionLaunch,
    #[serde(rename = "execution.launch_consumed")]
    ExecutionLaunchConsumed,
    #[serde(rename = "execution.started")]
    ExecutionStarted,
    #[serde(rename = "execution.output")]
    ExecutionOutput,
    #[serde(rename = "execution.mutation_planned")]
    ExecutionMutationPlanned,
    #[serde(rename = "execution.mutation_ack")]
    ExecutionMutationAck,
    #[serde(rename = "execution.mutation_applied")]
    ExecutionMutationApplied,
    #[serde(rename = "execution.result")]
    ExecutionResult,
    #[serde(rename = "execution.revoke")]
    ExecutionRevoke,
    #[serde(rename = "execution.revoke_ack")]
    ExecutionRevokeAck,
    #[serde(rename = "execution.stop")]
    ExecutionStop,
    #[serde(rename = "execution.stop_evidence")]
    ExecutionStopEvidence,
    #[serde(rename = "execution.receipt_available")]
    ExecutionReceiptAvailable,
    #[serde(rename = "execution.commit_ack")]
    ExecutionCommitAck,
    #[serde(rename = "execution.error")]
    ExecutionError,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProtocolMessage<T> {
    #[serde(rename = "type")]
    pub message_type: MessageType,
    #[serde(flatten)]
    pub envelope: ExecutionEnvelope<T>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProtocolError {
    FrameTooLarge,
    InvalidJson,
    InvalidEnvelope,
    UnsupportedVersion,
    InvalidIdentity,
    InvalidDigest,
    InvalidAuthorization,
    InvalidMutationPayload,
}

impl std::fmt::Display for ProtocolError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::FrameTooLarge => "frame_too_large",
            Self::InvalidJson => "invalid_json",
            Self::InvalidEnvelope => "invalid_envelope",
            Self::UnsupportedVersion => "unsupported_protocol_version",
            Self::InvalidIdentity => "invalid_identity",
            Self::InvalidDigest => "invalid_digest",
            Self::InvalidAuthorization => "invalid_launch_authorization",
            Self::InvalidMutationPayload => "invalid_mutation_payload",
        })
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConsumedLaunchAuthorization {
    version: u32,
    execution_id: String,
    request_id: String,
    worker_identity: String,
    request_digest: String,
    permission_digest: String,
    sandbox_profile_digest: String,
    latest_start_at: u64,
    execution_deadline_at: u64,
    status: String,
    issued_at: u64,
    consumed_at: u64,
}

fn validate_launch_authorization(
    envelope: &ExecutionEnvelope<serde_json::Value>,
) -> Result<(), ProtocolError> {
    let authorization = envelope
        .payload
        .get("authorization")
        .cloned()
        .ok_or(ProtocolError::InvalidAuthorization)?;
    let authorization: ConsumedLaunchAuthorization =
        serde_json::from_value(authorization).map_err(|_| ProtocolError::InvalidAuthorization)?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| ProtocolError::InvalidAuthorization)?
        .as_millis() as u64;
    if authorization.version != 1
        || authorization.execution_id != envelope.execution_id
        || authorization.worker_identity != envelope.worker_identity
        || !is_sha256(&authorization.request_digest)
        || authorization.permission_digest != envelope.permission_digest
        || authorization.sandbox_profile_digest != envelope.sandbox_profile_digest
        || authorization.status != "consumed"
        || authorization.issued_at > authorization.consumed_at
        || authorization.consumed_at > now
        || authorization.latest_start_at < authorization.consumed_at
        || authorization.latest_start_at < now
        || authorization.execution_deadline_at <= authorization.consumed_at
        || authorization.execution_deadline_at <= authorization.latest_start_at
        || authorization.execution_deadline_at <= now
        || authorization.request_id.is_empty()
        || authorization.request_id.len() > 256
        || authorization.request_id.contains('\0')
    {
        return Err(ProtocolError::InvalidAuthorization);
    }
    Ok(())
}

pub fn parse_message(input: &[u8]) -> Result<ProtocolMessage<serde_json::Value>, ProtocolError> {
    if input.len() > MAX_FRAME_BYTES {
        return Err(ProtocolError::FrameTooLarge);
    }
    let message: ProtocolMessage<serde_json::Value> =
        serde_json::from_slice(input).map_err(|_| ProtocolError::InvalidJson)?;
    let envelope = &message.envelope;
    if envelope.protocol_version != PROTOCOL_VERSION {
        return Err(ProtocolError::UnsupportedVersion);
    }
    if [
        envelope.request_id.as_str(),
        envelope.execution_id.as_str(),
        envelope.worker_identity.as_str(),
        envelope.bot_id.as_str(),
        envelope.run_id.as_str(),
        envelope.tool_call_id.as_str(),
        envelope.permission_profile_id.as_str(),
    ]
    .iter()
    .any(|value| value.is_empty() || value.len() > 256 || value.contains('\0'))
    {
        return Err(ProtocolError::InvalidIdentity);
    }
    if !is_sha256(&envelope.permission_digest) || !is_sha256(&envelope.sandbox_profile_digest) {
        return Err(ProtocolError::InvalidDigest);
    }
    if message.message_type == MessageType::ExecutionLaunch {
        validate_launch_authorization(&message.envelope)?;
    }
    match message.message_type {
        MessageType::ExecutionMutationPlanned => {
            mutation_plan_digest(&message)?;
        }
        MessageType::ExecutionMutationAck => {
            mutation_ack_digest(&message)?;
        }
        MessageType::ExecutionMutationApplied => {
            validate_mutation_applied(&message)?;
        }
        _ => {}
    }
    Ok(message)
}

fn exact_keys(value: &Value, expected: &[&str]) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    object.len() == expected.len() && expected.iter().all(|key| object.contains_key(*key))
}

fn valid_relative_path(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 4096
        && !value.starts_with('/')
        && !value.contains('\\')
        && !value.contains('\0')
        && value
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != "..")
}

fn canonical_json(value: &Value) -> Result<String, ProtocolError> {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {
            serde_json::to_string(value).map_err(|_| ProtocolError::InvalidMutationPayload)
        }
        Value::Array(values) => {
            let parts = values
                .iter()
                .map(canonical_json)
                .collect::<Result<Vec<_>, _>>()?;
            Ok(format!("[{}]", parts.join(",")))
        }
        Value::Object(object) => {
            let ordered = object.iter().collect::<BTreeMap<_, _>>();
            let mut parts = Vec::with_capacity(ordered.len());
            for (key, value) in ordered {
                parts.push(format!(
                    "{}:{}",
                    serde_json::to_string(key)
                        .map_err(|_| ProtocolError::InvalidMutationPayload)?,
                    canonical_json(value)?
                ));
            }
            Ok(format!("{{{}}}", parts.join(",")))
        }
    }
}

/// Computes the same digest as the Gateway's durable Mutation Plan command.
pub fn mutation_plan_digest(message: &ProtocolMessage<Value>) -> Result<String, ProtocolError> {
    if message.message_type != MessageType::ExecutionMutationPlanned {
        return Err(ProtocolError::InvalidMutationPayload);
    }
    let payload = &message.envelope.payload;
    if !exact_keys(
        payload,
        &[
            "tool",
            "relativePath",
            "targetIdentityDigest",
            "beforeContentDigest",
            "beforeMetadataDigest",
            "afterContentDigest",
            "afterMetadataDigest",
            "protocolVersion",
        ],
    ) {
        return Err(ProtocolError::InvalidMutationPayload);
    }
    let tool = payload
        .get("tool")
        .and_then(Value::as_str)
        .ok_or(ProtocolError::InvalidMutationPayload)?;
    let relative_path = payload
        .get("relativePath")
        .and_then(Value::as_str)
        .ok_or(ProtocolError::InvalidMutationPayload)?;
    let target_identity = payload
        .get("targetIdentityDigest")
        .and_then(Value::as_str)
        .ok_or(ProtocolError::InvalidMutationPayload)?;
    let before_content = payload
        .get("beforeContentDigest")
        .and_then(Value::as_str)
        .ok_or(ProtocolError::InvalidMutationPayload)?;
    let before_metadata = payload
        .get("beforeMetadataDigest")
        .ok_or(ProtocolError::InvalidMutationPayload)?;
    let after_content = payload
        .get("afterContentDigest")
        .and_then(Value::as_str)
        .ok_or(ProtocolError::InvalidMutationPayload)?;
    let after_metadata = payload
        .get("afterMetadataDigest")
        .ok_or(ProtocolError::InvalidMutationPayload)?;
    let protocol_version = payload
        .get("protocolVersion")
        .and_then(Value::as_u64)
        .ok_or(ProtocolError::InvalidMutationPayload)?;
    if !["write", "edit"].contains(&tool)
        || !valid_relative_path(relative_path)
        || !is_sha256(target_identity)
        || !is_sha256(after_content)
        || protocol_version == 0
        || (before_content != "absent" && !is_sha256(before_content))
        || [before_metadata, after_metadata].iter().any(|value| {
            !value.is_null() && value.as_str().map(|digest| is_sha256(digest)) != Some(true)
        })
    {
        return Err(ProtocolError::InvalidMutationPayload);
    }
    let digest_payload = json!({
        "executionId": message.envelope.execution_id,
        "requestId": message.envelope.request_id,
        "toolCallId": message.envelope.tool_call_id,
        "botId": message.envelope.bot_id,
        "tool": tool,
        "relativePath": relative_path,
        "targetIdentityDigest": target_identity,
        "beforeContentDigest": before_content,
        "beforeMetadataDigest": before_metadata,
        "afterContentDigest": after_content,
        "afterMetadataDigest": after_metadata,
        "protocolVersion": protocol_version,
    });
    let canonical = canonical_json(&digest_payload)?;
    Ok(format!("{:x}", Sha256::digest(canonical.as_bytes())))
}

pub fn mutation_ack_digest(message: &ProtocolMessage<Value>) -> Result<&str, ProtocolError> {
    if message.message_type != MessageType::ExecutionMutationAck
        || !exact_keys(&message.envelope.payload, &["planDigest"])
    {
        return Err(ProtocolError::InvalidMutationPayload);
    }
    let digest = message
        .envelope
        .payload
        .get("planDigest")
        .and_then(Value::as_str)
        .ok_or(ProtocolError::InvalidMutationPayload)?;
    if !is_sha256(digest) {
        return Err(ProtocolError::InvalidMutationPayload);
    }
    Ok(digest)
}

fn validate_mutation_applied(message: &ProtocolMessage<Value>) -> Result<(), ProtocolError> {
    let payload = &message.envelope.payload;
    if !exact_keys(payload, &["planDigest", "receipt"])
        || !payload
            .get("planDigest")
            .and_then(Value::as_str)
            .map(is_sha256)
            .unwrap_or(false)
        || !payload
            .get("receipt")
            .map(Value::is_object)
            .unwrap_or(false)
    {
        return Err(ProtocolError::InvalidMutationPayload);
    }
    Ok(())
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message() -> serde_json::Value {
        serde_json::from_str(include_str!(
            "../../../protocol-fixtures/execution.prepare.json"
        ))
        .unwrap()
    }

    #[test]
    fn accepts_architecture_envelope_and_normalizes_message_type() {
        let parsed = parse_message(message().to_string().as_bytes()).unwrap();
        assert_eq!(parsed.message_type, MessageType::ExecutionPrepare);
        assert_eq!(parsed.envelope.execution_id, "execution-1");
    }

    #[test]
    fn accepts_the_shared_consumed_launch_authorization_fixture() {
        let value: serde_json::Value = serde_json::from_str(include_str!(
            "../../../protocol-fixtures/execution.launch.json"
        ))
        .unwrap();
        let parsed = parse_message(value.to_string().as_bytes()).unwrap();
        assert_eq!(parsed.message_type, MessageType::ExecutionLaunch);
    }

    #[test]
    fn validates_shared_mutation_plan_and_ack_fixtures_with_matching_digest() {
        let planned_fixture: Value = serde_json::from_str(include_str!(
            "../../../protocol-fixtures/execution.mutation_planned.json"
        ))
        .unwrap();
        let planned = parse_message(planned_fixture.to_string().as_bytes()).unwrap();
        let plan_digest = mutation_plan_digest(&planned).unwrap();
        let ack_fixture: Value = serde_json::from_str(include_str!(
            "../../../protocol-fixtures/execution.mutation_ack.json"
        ))
        .unwrap();
        let ack = parse_message(ack_fixture.to_string().as_bytes()).unwrap();
        assert_eq!(mutation_ack_digest(&ack).unwrap(), plan_digest);
        let applied_fixture: Value = serde_json::from_str(include_str!(
            "../../../protocol-fixtures/execution.mutation_applied.json"
        ))
        .unwrap();
        let applied = parse_message(applied_fixture.to_string().as_bytes()).unwrap();
        assert_eq!(
            applied.envelope.payload["planDigest"].as_str(),
            Some(plan_digest.as_str())
        );
    }

    #[test]
    fn rejects_mutation_payload_extensions_and_unsafe_paths() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../protocol-fixtures/execution.mutation_planned.json"
        ))
        .unwrap();
        let mut extended = fixture.clone();
        extended["payload"]["extra"] = json!(true);
        assert_eq!(
            parse_message(extended.to_string().as_bytes()).unwrap_err(),
            ProtocolError::InvalidMutationPayload
        );
        let mut traversal = fixture;
        traversal["payload"]["relativePath"] = json!("../outside");
        assert_eq!(
            parse_message(traversal.to_string().as_bytes()).unwrap_err(),
            ProtocolError::InvalidMutationPayload
        );
    }

    #[test]
    fn rejects_missing_or_mismatched_launch_authorization() {
        let mut value: serde_json::Value = serde_json::from_str(include_str!(
            "../../../protocol-fixtures/execution.launch.json"
        ))
        .unwrap();
        value["payload"]
            .as_object_mut()
            .unwrap()
            .remove("authorization");
        assert_eq!(
            parse_message(value.to_string().as_bytes()).unwrap_err(),
            ProtocolError::InvalidAuthorization
        );
        value = serde_json::from_str(include_str!(
            "../../../protocol-fixtures/execution.launch.json"
        ))
        .unwrap();
        value["payload"]["authorization"]["status"] = serde_json::json!("issued");
        assert_eq!(
            parse_message(value.to_string().as_bytes()).unwrap_err(),
            ProtocolError::InvalidAuthorization
        );
        value = serde_json::from_str(include_str!(
            "../../../protocol-fixtures/execution.launch.json"
        ))
        .unwrap();
        value["payload"]["authorization"]["sandboxProfileDigest"] =
            serde_json::json!("c".repeat(64));
        assert_eq!(
            parse_message(value.to_string().as_bytes()).unwrap_err(),
            ProtocolError::InvalidAuthorization
        );
        value = serde_json::from_str(include_str!(
            "../../../protocol-fixtures/execution.launch.json"
        ))
        .unwrap();
        value["payload"]["authorization"]["issuedAt"] = serde_json::json!(1_700_000_000_000u64);
        value["payload"]["authorization"]["consumedAt"] = serde_json::json!(1_700_000_001_000u64);
        value["payload"]["authorization"]["latestStartAt"] =
            serde_json::json!(1_700_000_002_000u64);
        assert_eq!(
            parse_message(value.to_string().as_bytes()).unwrap_err(),
            ProtocolError::InvalidAuthorization
        );
    }

    #[test]
    fn rejects_unsupported_versions_bad_digests_and_oversized_frames() {
        let mut value = message();
        value["protocolVersion"] = serde_json::json!(2);
        assert_eq!(
            parse_message(value.to_string().as_bytes()).unwrap_err(),
            ProtocolError::UnsupportedVersion
        );
        value = message();
        value["permissionDigest"] = serde_json::json!("bad");
        assert_eq!(
            parse_message(value.to_string().as_bytes()).unwrap_err(),
            ProtocolError::InvalidDigest
        );
        assert_eq!(
            parse_message(&vec![b'x'; MAX_FRAME_BYTES + 1]).unwrap_err(),
            ProtocolError::FrameTooLarge
        );
    }

    #[test]
    fn rejects_missing_or_unknown_envelope_fields() {
        let mut value = message();
        value.as_object_mut().unwrap().remove("workerIdentity");
        assert_eq!(
            parse_message(value.to_string().as_bytes()).unwrap_err(),
            ProtocolError::InvalidJson
        );
        value = message();
        value["unexpected"] = serde_json::json!(true);
        assert_eq!(
            parse_message(value.to_string().as_bytes()).unwrap_err(),
            ProtocolError::InvalidJson
        );
    }
}
