use napi::Error;
use napi_derive::napi;

#[napi]
pub fn protocol_probe(protocol_version: u32, payload: String) -> napi::Result<String> {
    if protocol_version != 1 {
        return Err(Error::from_reason("unsupported_protocol_version"));
    }
    if payload.len() > 256 {
        return Err(Error::from_reason("payload_too_large"));
    }
    Ok(format!("probe-v1:{payload}"))
}
