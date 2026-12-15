pub mod core;

#[cfg(not(test))]
mod napi_bindings {
    use crate::core;
    use napi_derive::napi;

    #[napi]
    pub fn warden_fast_version() -> String {
        env!("CARGO_PKG_VERSION").to_string()
    }

    #[napi]
    pub fn sha256_hex(input: String) -> String {
        core::sha256_hex_bytes(input.as_bytes())
    }

    #[napi]
    pub fn bus_message_hash(msg_json: String) -> napi::Result<String> {
        let msg: core::BusMessage = serde_json::from_str(&msg_json)
            .map_err(|e| napi::Error::from_reason(format!("invalid message json: {e}")))?;
        Ok(core::message_content_hash(&msg))
    }

    #[napi]
    pub fn bus_scan_summary(
        bus_dir: String,
        since_ms: Option<f64>,
        limit: u32,
        recipient: Option<String>,
    ) -> napi::Result<String> {
        let since_i64 = since_ms.and_then(|v| {
            if v.is_finite() && v > 0.0 {
                Some(v as i64)
            } else {
                None
            }
        });
        let res = core::bus_scan_summary(&bus_dir, since_i64, limit as usize, recipient.as_deref());
        serde_json::to_string(&res)
            .map_err(|e| napi::Error::from_reason(format!("serialize error: {e}")))
    }

    #[napi]
    pub fn bus_verify_and_compact(
        bus_dir: String,
        max_messages: u32,
        max_bytes: f64,
        dry_run: bool,
    ) -> napi::Result<String> {
        let bytes = if max_bytes.is_finite() && max_bytes > 0.0 {
            max_bytes as u64
        } else {
            0
        };
        let res = core::bus_verify_and_compact(&bus_dir, max_messages as usize, bytes, dry_run);
        serde_json::to_string(&res)
            .map_err(|e| napi::Error::from_reason(format!("serialize error: {e}")))
    }

    #[napi]
    pub fn vm_telemetry_linux(top_n: u32, mount_path: Option<String>) -> napi::Result<String> {
        let res = core::read_vm_telemetry(top_n as usize, mount_path.as_deref());
        serde_json::to_string(&res)
            .map_err(|e| napi::Error::from_reason(format!("serialize error: {e}")))
    }
}
