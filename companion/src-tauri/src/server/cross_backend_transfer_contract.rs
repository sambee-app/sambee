//! Shared contract constants, strict wire message parsing, and handle-derived source fingerprints
//! for cross-backend streaming transfers.

use std::fs::{File, Metadata};
use std::path::Path;
use std::sync::LazyLock;

use serde::Deserialize;
use serde_json::Value;

use super::target_resolution::TargetResolutionPolicy;
use super::timestamp::UtcTimestamp;

const CONTRACT_JSON: &str = include_str!("../../../../shared/cross-backend-transfer/contract.json");

pub const SOURCE_FINGERPRINT_HEADER: &str = "x-sambee-source-fingerprint";
pub const SOURCE_CHANGED_CODE: &str = "source_changed";
pub const MUTATION_UNCERTAIN_CODE: &str = "mutation_uncertain";
pub const INVALID_REQUEST_CODE: &str = "invalid_request";

#[derive(Debug, Deserialize)]
struct ContractDocument {
    version: u32,
    limits: ContractLimits,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[allow(dead_code)]
pub struct ContractLimits {
    pub max_binary_block_bytes: usize,
    pub max_control_message_bytes: usize,
    pub ticket_ttl_seconds: u64,
    pub max_pending_tickets: usize,
    pub max_active_transfers_per_share: usize,
    pub inactivity_timeout_seconds: u64,
    pub max_queued_write_blocks: usize,
    pub max_safe_integer: u64,
}

static LIMITS: LazyLock<ContractLimits> = LazyLock::new(|| {
    let document: ContractDocument =
        serde_json::from_str(CONTRACT_JSON).expect("shared/cross-backend-transfer/contract.json must be valid JSON");
    assert_eq!(document.version, 1, "unsupported cross-backend transfer contract version");
    assert!(document.limits.max_binary_block_bytes > 0);
    assert!(document.limits.max_control_message_bytes > 0);
    assert!(document.limits.ticket_ttl_seconds > 0);
    assert!(document.limits.max_pending_tickets > 0);
    assert!(document.limits.inactivity_timeout_seconds > 0);
    document.limits
});

pub fn contract_limits() -> ContractLimits {
    *LIMITS
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StartControlMessage {
    Start {
        path: String,
        expected_size: u64,
        source_modified_at: Option<UtcTimestamp>,
        target_resolution_policy: TargetResolutionPolicy,
    },
    Cancel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamingControlMessage {
    Finish { bytes_sent: u64 },
    Cancel,
}

fn decode_control_object(raw_text: &str) -> Result<serde_json::Map<String, Value>, String> {
    let limits = contract_limits();
    if raw_text.len() > limits.max_control_message_bytes {
        return Err(format!("Control message exceeds {} bytes", limits.max_control_message_bytes));
    }
    let parsed: Value = serde_json::from_str(raw_text).map_err(|_| "Control message must be valid JSON".to_string())?;
    match parsed {
        Value::Object(map) => Ok(map),
        _ => Err("Control message must be a JSON object".to_string()),
    }
}

fn parse_exact_u64(value: Option<&Value>, field: &str) -> Result<u64, String> {
    let Some(raw) = value else {
        return Err(format!("Field '{field}' is required"));
    };
    let Some(number) = raw.as_number() else {
        return Err(format!("Field '{field}' must be an exact non-negative integer"));
    };
    if number.is_f64() && !number.is_u64() {
        return Err(format!("Field '{field}' must be an exact non-negative integer"));
    }
    number
        .as_u64()
        .ok_or_else(|| format!("Field '{field}' must be an exact non-negative integer"))
}

pub fn parse_start_message(raw_text: &str) -> Result<StartControlMessage, String> {
    let map = decode_control_object(raw_text)?;
    let msg_type = map.get("type").and_then(Value::as_str);
    match msg_type {
        Some("cancel") => {
            if map.len() != 1 {
                return Err("Unexpected fields in cancel message".to_string());
            }
            Ok(StartControlMessage::Cancel)
        }
        Some("start") => {
            for key in map.keys() {
                if !matches!(
                    key.as_str(),
                    "type" | "path" | "expected_size" | "source_modified_at" | "target_resolution_policy"
                ) {
                    return Err(format!("Unexpected field '{key}' in start message"));
                }
            }
            let path = map
                .get("path")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| "Field 'path' must be a nonempty string".to_string())?
                .to_string();
            let expected_size = parse_exact_u64(map.get("expected_size"), "expected_size")?;
            let source_modified_at = match map.get("source_modified_at") {
                None | Some(Value::Null) => None,
                Some(Value::String(raw)) if !raw.is_empty() => Some(
                    UtcTimestamp::parse_zero_offset(raw)
                        .map_err(|_| "Field 'source_modified_at' must be a valid RFC 3339 UTC timestamp".to_string())?,
                ),
                _ => return Err("Field 'source_modified_at' must be an RFC 3339 UTC string or null".to_string()),
            };
            let target_resolution_policy = match map.get("target_resolution_policy") {
                None => TargetResolutionPolicy::Ask,
                Some(Value::String(raw)) if raw == "ask" => TargetResolutionPolicy::Ask,
                Some(Value::String(raw)) if raw == "skip" => TargetResolutionPolicy::Skip,
                Some(Value::String(raw)) if raw == "replace" => TargetResolutionPolicy::Replace,
                Some(Value::String(raw)) if raw == "replace_older" => TargetResolutionPolicy::ReplaceOlder,
                _ => return Err("Field 'target_resolution_policy' is invalid".to_string()),
            };
            Ok(StartControlMessage::Start {
                path,
                expected_size,
                source_modified_at,
                target_resolution_policy,
            })
        }
        _ => Err("First transfer message must have type 'start'".to_string()),
    }
}

pub fn parse_streaming_control_message(raw_text: &str) -> Result<StreamingControlMessage, String> {
    let map = decode_control_object(raw_text)?;
    match map.get("type").and_then(Value::as_str) {
        Some("cancel") => {
            if map.len() != 1 {
                return Err("Unexpected fields in cancel message".to_string());
            }
            Ok(StreamingControlMessage::Cancel)
        }
        Some("finish") => {
            for key in map.keys() {
                if !matches!(key.as_str(), "type" | "bytes_sent") {
                    return Err(format!("Unexpected field '{key}' in finish message"));
                }
            }
            let bytes_sent = parse_exact_u64(map.get("bytes_sent"), "bytes_sent")?;
            Ok(StreamingControlMessage::Finish { bytes_sent })
        }
        other => Err(format!("Unexpected control message type during transfer: {other:?}")),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocalSourceFingerprint {
    #[cfg(unix)]
    Unix { dev: u64, ino: u64, size: u64, mtime_ns: i128 },
    #[cfg(windows)]
    Windows {
        volume_serial: u64,
        file_id: [u8; 16],
        size: u64,
        last_write_time: u64,
    },
}

#[derive(Debug)]
pub enum VerifiedDeleteError {
    InvalidFingerprint(String),
    NotFound,
    AccessDenied,
    NotAFile,
    SourceChanged,
    #[cfg_attr(not(unix), allow(dead_code))]
    MutationUncertain(String),
    Io(std::io::Error),
}

#[cfg(unix)]
pub fn fingerprint_from_opened_file(_file: &File, metadata: &Metadata) -> Result<String, std::io::Error> {
    use std::os::unix::fs::MetadataExt;
    let mtime_ns = (metadata.mtime() as i128) * 1_000_000_000 + (metadata.mtime_nsec() as i128);
    Ok(format!(
        "v1:unix:{}:{}:{}:{mtime_ns}",
        metadata.dev(),
        metadata.ino(),
        metadata.len()
    ))
}

#[cfg(unix)]
pub fn parse_local_source_fingerprint(raw: &str) -> Result<LocalSourceFingerprint, VerifiedDeleteError> {
    let Some(rest) = raw.strip_prefix("v1:unix:") else {
        return Err(VerifiedDeleteError::InvalidFingerprint(
            "Invalid local source fingerprint".to_string(),
        ));
    };
    let parts: Vec<&str> = rest.split(':').collect();
    if parts.len() != 4 {
        return Err(VerifiedDeleteError::InvalidFingerprint(
            "Invalid local source fingerprint".to_string(),
        ));
    }
    let dev = parts[0]
        .parse::<u64>()
        .map_err(|_| VerifiedDeleteError::InvalidFingerprint("Invalid device id in fingerprint".to_string()))?;
    let ino = parts[1]
        .parse::<u64>()
        .map_err(|_| VerifiedDeleteError::InvalidFingerprint("Invalid inode in fingerprint".to_string()))?;
    let size = parts[2]
        .parse::<u64>()
        .map_err(|_| VerifiedDeleteError::InvalidFingerprint("Invalid size in fingerprint".to_string()))?;
    let mtime_ns = parts[3]
        .parse::<i128>()
        .map_err(|_| VerifiedDeleteError::InvalidFingerprint("Invalid timestamp in fingerprint".to_string()))?;
    Ok(LocalSourceFingerprint::Unix { dev, ino, size, mtime_ns })
}

#[cfg(unix)]
fn renameat_noreplace(parent_fd: std::os::fd::RawFd, old_name: &std::ffi::CStr, new_name: &std::ffi::CStr) -> std::io::Result<()> {
    #[cfg(target_os = "linux")]
    let rc = unsafe { libc::renameat2(parent_fd, old_name.as_ptr(), parent_fd, new_name.as_ptr(), libc::RENAME_NOREPLACE) };
    #[cfg(target_os = "macos")]
    let rc = unsafe { libc::renameatx_np(parent_fd, old_name.as_ptr(), parent_fd, new_name.as_ptr(), libc::RENAME_EXCL) };
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    let rc = {
        let _ = (parent_fd, old_name, new_name);
        return Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "No-replace renameat is unsupported on this platform",
        ));
    };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(unix)]
fn stat_matches_unix_fingerprint(
    stat_buf: &libc::stat,
    expected_dev: u64,
    expected_ino: u64,
    expected_size: u64,
    expected_mtime_ns: i128,
) -> Result<(), VerifiedDeleteError> {
    if (stat_buf.st_mode & libc::S_IFMT) != libc::S_IFREG {
        return Err(VerifiedDeleteError::NotAFile);
    }
    #[allow(clippy::unnecessary_cast)]
    let current_dev = stat_buf.st_dev as u64;
    #[allow(clippy::unnecessary_cast)]
    let current_ino = stat_buf.st_ino as u64;
    let current_size = u64::try_from(stat_buf.st_size).unwrap_or(0);
    let current_mtime_ns = (stat_buf.st_mtime as i128) * 1_000_000_000 + (stat_buf.st_mtime_nsec as i128);
    if (current_dev, current_ino, current_size, current_mtime_ns) != (expected_dev, expected_ino, expected_size, expected_mtime_ns) {
        return Err(VerifiedDeleteError::SourceChanged);
    }
    Ok(())
}

#[cfg(unix)]
pub fn remove_verified_regular_file(target: &Path, fingerprint: &str) -> Result<(), VerifiedDeleteError> {
    remove_verified_regular_file_with_hooks(
        target,
        fingerprint,
        || {},
        || {},
        |parent_fd, name| {
            let rc = unsafe { libc::unlinkat(parent_fd, name.as_ptr(), 0) };
            if rc == 0 {
                Ok(())
            } else {
                Err(std::io::Error::last_os_error())
            }
        },
    )
}

#[cfg(unix)]
fn remove_verified_regular_file_with_hooks(
    target: &Path,
    fingerprint: &str,
    after_precheck: impl FnOnce(),
    after_quarantine: impl FnOnce(),
    unlink_fn: impl FnOnce(std::os::fd::RawFd, &std::ffi::CStr) -> std::io::Result<()>,
) -> Result<(), VerifiedDeleteError> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;

    let LocalSourceFingerprint::Unix {
        dev: expected_dev,
        ino: expected_ino,
        size: expected_size,
        mtime_ns: expected_mtime_ns,
    } = parse_local_source_fingerprint(fingerprint)?;

    let parent = target
        .parent()
        .ok_or_else(|| VerifiedDeleteError::Io(std::io::Error::new(std::io::ErrorKind::InvalidInput, "Target has no parent")))?;
    let file_name = target
        .file_name()
        .ok_or_else(|| VerifiedDeleteError::Io(std::io::Error::new(std::io::ErrorKind::InvalidInput, "Target has no filename")))?;

    let parent_cstr = CString::new(parent.as_os_str().as_bytes())
        .map_err(|_| VerifiedDeleteError::Io(std::io::Error::new(std::io::ErrorKind::InvalidInput, "Invalid parent path")))?;
    let name_cstr = CString::new(file_name.as_bytes())
        .map_err(|_| VerifiedDeleteError::Io(std::io::Error::new(std::io::ErrorKind::InvalidInput, "Invalid filename")))?;

    let raw_parent_fd = unsafe {
        libc::open(
            parent_cstr.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if raw_parent_fd < 0 {
        return Err(map_unix_errno(std::io::Error::last_os_error()));
    }
    let parent_fd = unsafe { OwnedFd::from_raw_fd(raw_parent_fd) };

    // 1. Fast-fail before any directory mutation if the entry already changed or is not a regular file.
    let mut stat_buf: libc::stat = unsafe { std::mem::zeroed() };
    let stat_rc = unsafe { libc::fstatat(parent_fd.as_raw_fd(), name_cstr.as_ptr(), &mut stat_buf, libc::AT_SYMLINK_NOFOLLOW) };
    if stat_rc != 0 {
        return Err(map_unix_errno(std::io::Error::last_os_error()));
    }
    stat_matches_unix_fingerprint(&stat_buf, expected_dev, expected_ino, expected_size, expected_mtime_ns)?;

    after_precheck();

    // 2. Move the entry to a private sibling in the same directory so unlinkat can never delete a concurrent replacement at `name`.
    let quarantine_string = format!(".sambee-del-{}", uuid::Uuid::new_v4());
    let quarantine_cstr = CString::new(quarantine_string.as_bytes())
        .map_err(|_| VerifiedDeleteError::Io(std::io::Error::new(std::io::ErrorKind::InvalidInput, "Invalid quarantine name")))?;
    renameat_noreplace(parent_fd.as_raw_fd(), &name_cstr, &quarantine_cstr).map_err(map_unix_errno)?;

    after_quarantine();

    // 3. Re-verify the quarantined entry; delete only if it still matches, otherwise restore it without deleting.
    let mut quarantined_stat: libc::stat = unsafe { std::mem::zeroed() };
    let q_rc = unsafe {
        libc::fstatat(
            parent_fd.as_raw_fd(),
            quarantine_cstr.as_ptr(),
            &mut quarantined_stat,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if q_rc != 0 {
        return Err(VerifiedDeleteError::MutationUncertain(
            "Could not verify the source file before deletion. Check the source folder.".to_string(),
        ));
    }

    if let Err(mismatch_err) =
        stat_matches_unix_fingerprint(&quarantined_stat, expected_dev, expected_ino, expected_size, expected_mtime_ns)
    {
        return match renameat_noreplace(parent_fd.as_raw_fd(), &quarantine_cstr, &name_cstr) {
            Ok(()) => Err(mismatch_err),
            Err(_) => Err(VerifiedDeleteError::MutationUncertain(
                "The source file changed during move cleanup and could not be restored automatically. Check the source folder.".to_string(),
            )),
        };
    }

    if let Err(unlink_err) = unlink_fn(parent_fd.as_raw_fd(), &quarantine_cstr) {
        return match renameat_noreplace(parent_fd.as_raw_fd(), &quarantine_cstr, &name_cstr) {
            Ok(()) => Err(map_unix_errno(unlink_err)),
            Err(_) => Err(VerifiedDeleteError::MutationUncertain(
                "The source file could not be removed or restored automatically. Check the source folder.".to_string(),
            )),
        };
    }
    Ok(())
}

#[cfg(unix)]
fn map_unix_errno(error: std::io::Error) -> VerifiedDeleteError {
    match error.raw_os_error() {
        Some(libc::ENOENT) => VerifiedDeleteError::NotFound,
        Some(libc::EACCES | libc::EPERM) => VerifiedDeleteError::AccessDenied,
        Some(libc::EISDIR | libc::ENOTDIR | libc::ELOOP) => VerifiedDeleteError::NotAFile,
        _ => VerifiedDeleteError::Io(error),
    }
}

#[cfg(windows)]
fn query_windows_handle_identity(handle: windows::Win32::Foundation::HANDLE) -> Result<(u64, [u8; 16], u32, u64, u64), std::io::Error> {
    use std::mem::size_of;
    use windows::Win32::Storage::FileSystem::{
        FileIdInfo, GetFileInformationByHandle, GetFileInformationByHandleEx, BY_HANDLE_FILE_INFORMATION, FILE_ID_INFO,
    };

    let mut basic = BY_HANDLE_FILE_INFORMATION::default();
    unsafe { GetFileInformationByHandle(handle, &mut basic) }.map_err(|e| std::io::Error::from_raw_os_error(e.code().0))?;

    let size = ((basic.nFileSizeHigh as u64) << 32) | (basic.nFileSizeLow as u64);
    let last_write_time = ((basic.ftLastWriteTime.dwHighDateTime as u64) << 32) | (basic.ftLastWriteTime.dwLowDateTime as u64);

    let mut id_info = FILE_ID_INFO::default();
    let ex_ok = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileIdInfo,
            (&mut id_info as *mut FILE_ID_INFO).cast(),
            size_of::<FILE_ID_INFO>() as u32,
        )
    }
    .is_ok();

    if ex_ok {
        Ok((
            id_info.VolumeSerialNumber,
            id_info.FileId.Identifier,
            basic.dwFileAttributes,
            size,
            last_write_time,
        ))
    } else {
        let mut legacy_id = [0u8; 16];
        let legacy_index = ((basic.nFileIndexHigh as u64) << 32) | (basic.nFileIndexLow as u64);
        legacy_id[..8].copy_from_slice(&legacy_index.to_le_bytes());
        Ok((
            basic.dwVolumeSerialNumber as u64,
            legacy_id,
            basic.dwFileAttributes,
            size,
            last_write_time,
        ))
    }
}

#[cfg(windows)]
pub fn fingerprint_from_opened_file(file: &File, _metadata: &Metadata) -> Result<String, std::io::Error> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;

    let handle = HANDLE(file.as_raw_handle());
    let (volume_serial, file_id, _attrs, size, last_write_time) = query_windows_handle_identity(handle)?;
    Ok(format!(
        "v1:win:{volume_serial:016x}:{}:{size}:{last_write_time}",
        hex::encode(file_id)
    ))
}

#[cfg(windows)]
pub fn parse_local_source_fingerprint(raw: &str) -> Result<LocalSourceFingerprint, VerifiedDeleteError> {
    let Some(rest) = raw.strip_prefix("v1:win:") else {
        return Err(VerifiedDeleteError::InvalidFingerprint(
            "Invalid local source fingerprint".to_string(),
        ));
    };
    let parts: Vec<&str> = rest.split(':').collect();
    if parts.len() != 4 {
        return Err(VerifiedDeleteError::InvalidFingerprint(
            "Invalid local source fingerprint".to_string(),
        ));
    }
    let volume_serial = u64::from_str_radix(parts[0], 16)
        .map_err(|_| VerifiedDeleteError::InvalidFingerprint("Invalid volume serial in fingerprint".to_string()))?;
    let id_bytes =
        hex::decode(parts[1]).map_err(|_| VerifiedDeleteError::InvalidFingerprint("Invalid file id in fingerprint".to_string()))?;
    let file_id: [u8; 16] = id_bytes
        .try_into()
        .map_err(|_| VerifiedDeleteError::InvalidFingerprint("Invalid file id length in fingerprint".to_string()))?;
    let size = parts[2]
        .parse::<u64>()
        .map_err(|_| VerifiedDeleteError::InvalidFingerprint("Invalid size in fingerprint".to_string()))?;
    let last_write_time = parts[3]
        .parse::<u64>()
        .map_err(|_| VerifiedDeleteError::InvalidFingerprint("Invalid timestamp in fingerprint".to_string()))?;
    Ok(LocalSourceFingerprint::Windows {
        volume_serial,
        file_id,
        size,
        last_write_time,
    })
}

#[cfg(windows)]
pub fn remove_verified_regular_file(target: &Path, fingerprint: &str) -> Result<(), VerifiedDeleteError> {
    use std::mem::size_of;
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{
        CloseHandle, ERROR_ACCESS_DENIED, ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, ERROR_SHARING_VIOLATION, HANDLE,
    };
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, FileDispositionInfo, SetFileInformationByHandle, DELETE, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_DISPOSITION_INFO, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE,
        FILE_SHARE_READ, OPEN_EXISTING,
    };

    let LocalSourceFingerprint::Windows {
        volume_serial: expected_vol,
        file_id: expected_id,
        size: expected_size,
        last_write_time: expected_mtime,
    } = parse_local_source_fingerprint(fingerprint)?;

    let wide: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
    let handle = unsafe {
        CreateFileW(
            PCWSTR(wide.as_ptr()),
            DELETE.0 | FILE_READ_ATTRIBUTES.0,
            FILE_SHARE_READ | FILE_SHARE_DELETE,
            None,
            OPEN_EXISTING,
            // Open directories and reparse points themselves so their attributes can be rejected.
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            None,
        )
    }
    .map_err(|error| {
        let code = error.code().0 as u32 & 0xFFFF;
        if code == ERROR_FILE_NOT_FOUND.0 || code == ERROR_PATH_NOT_FOUND.0 {
            VerifiedDeleteError::NotFound
        } else if code == ERROR_SHARING_VIOLATION.0 {
            VerifiedDeleteError::SourceChanged
        } else if code == ERROR_ACCESS_DENIED.0 {
            VerifiedDeleteError::AccessDenied
        } else {
            VerifiedDeleteError::Io(std::io::Error::from_raw_os_error(error.code().0))
        }
    })?;

    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
    let _guard = HandleGuard(handle);

    let (vol, file_id, attrs, size, last_write_time) = query_windows_handle_identity(handle).map_err(VerifiedDeleteError::Io)?;
    if (attrs & FILE_ATTRIBUTE_DIRECTORY.0) != 0 || (attrs & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0 {
        return Err(VerifiedDeleteError::NotAFile);
    }
    if (vol, file_id, size, last_write_time) != (expected_vol, expected_id, expected_size, expected_mtime) {
        return Err(VerifiedDeleteError::SourceChanged);
    }

    let disposition = FILE_DISPOSITION_INFO { DeleteFile: true };
    unsafe {
        SetFileInformationByHandle(
            handle,
            FileDispositionInfo,
            (&disposition as *const FILE_DISPOSITION_INFO).cast(),
            size_of::<FILE_DISPOSITION_INFO>() as u32,
        )
    }
    .map_err(|error| VerifiedDeleteError::Io(std::io::Error::from_raw_os_error(error.code().0)))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURES_JSON: &str = include_str!("../../../../shared/cross-backend-transfer/fixtures.json");

    #[test]
    fn shared_contract_limits_and_fixtures_validate() {
        let limits = contract_limits();
        assert_eq!(limits.max_binary_block_bytes, 1_048_576);
        assert_eq!(limits.max_control_message_bytes, 16_384);
        assert_eq!(limits.ticket_ttl_seconds, 30);
        assert_eq!(limits.inactivity_timeout_seconds, 180);

        let fixtures: Value = serde_json::from_str(FIXTURES_JSON).expect("valid fixtures JSON");
        let cases = fixtures["protocol_cases"].as_array().unwrap();

        let over_4gib = cases.iter().find(|c| c["id"] == "over_4gib_size_metadata").unwrap();
        let expected_size = over_4gib["expected_size"].as_u64().unwrap();
        assert_eq!(expected_size, 4_294_967_313);
        let parsed = parse_start_message(
            &serde_json::json!({
                "type": "start",
                "path": "huge.bin",
                "expected_size": expected_size,
            })
            .to_string(),
        )
        .unwrap();
        assert!(matches!(
            parsed,
            StartControlMessage::Start {
                expected_size: 4_294_967_313,
                ..
            }
        ));

        let imprecise = cases.iter().find(|c| c["id"] == "imprecise_expected_size_rejected").unwrap();
        for bad in imprecise["invalid_expected_sizes"].as_array().unwrap() {
            let msg = serde_json::json!({
                "type": "start",
                "path": "a.bin",
                "expected_size": bad,
            })
            .to_string();
            assert!(parse_start_message(&msg).is_err(), "expected {bad} to be rejected");
        }

        // Oversized control frame rejected.
        let oversized = "x".repeat(limits.max_control_message_bytes + 1);
        assert!(parse_start_message(&oversized).is_err());

        // Strict finish parsing.
        assert_eq!(
            parse_streaming_control_message(r#"{"type":"finish","bytes_sent":0}"#).unwrap(),
            StreamingControlMessage::Finish { bytes_sent: 0 }
        );
        assert!(parse_streaming_control_message(r#"{"type":"finish"}"#).is_err());
        assert!(parse_streaming_control_message(r#"{"type":"finish","bytes_sent":1.5}"#).is_err());
    }

    #[test]
    fn verified_delete_enforces_handle_fingerprint_and_rejects_races() {
        let dir = tempfile::tempdir().unwrap();

        // 1. Matching regular file is removed.
        let target = dir.path().join("ok.txt");
        std::fs::write(&target, b"hello").unwrap();
        let file = File::open(&target).unwrap();
        let meta = file.metadata().unwrap();
        let fp = fingerprint_from_opened_file(&file, &meta).unwrap();
        drop(file);
        remove_verified_regular_file(&target, &fp).unwrap();
        assert!(!target.exists());

        // 2. Modified file is retained with SourceChanged.
        let modified = dir.path().join("modified.txt");
        std::fs::write(&modified, b"v1").unwrap();
        let file = File::open(&modified).unwrap();
        let meta = file.metadata().unwrap();
        let fp_v1 = fingerprint_from_opened_file(&file, &meta).unwrap();
        drop(file);
        std::fs::write(&modified, b"v2-longer").unwrap();
        assert!(matches!(
            remove_verified_regular_file(&modified, &fp_v1),
            Err(VerifiedDeleteError::SourceChanged)
        ));
        assert!(modified.exists());

        // 3. Replaced by a different file (different inode, same content/size) is retained with SourceChanged.
        let replaced = dir.path().join("replaced.txt");
        std::fs::write(&replaced, b"same").unwrap();
        let file = File::open(&replaced).unwrap();
        let meta = file.metadata().unwrap();
        let fp_orig = fingerprint_from_opened_file(&file, &meta).unwrap();
        drop(file);
        let temp_replacement = dir.path().join("replacement.tmp");
        std::fs::write(&temp_replacement, b"same").unwrap();
        std::fs::rename(&temp_replacement, &replaced).unwrap();
        assert!(matches!(
            remove_verified_regular_file(&replaced, &fp_orig),
            Err(VerifiedDeleteError::SourceChanged)
        ));
        assert!(replaced.exists());

        // 4. Replaced by a directory is retained with NotAFile.
        let dir_target = dir.path().join("became-dir");
        std::fs::write(&dir_target, b"file").unwrap();
        let file = File::open(&dir_target).unwrap();
        let meta = file.metadata().unwrap();
        let fp_dir = fingerprint_from_opened_file(&file, &meta).unwrap();
        drop(file);
        std::fs::remove_file(&dir_target).unwrap();
        std::fs::create_dir(&dir_target).unwrap();
        let result = remove_verified_regular_file(&dir_target, &fp_dir);
        assert!(matches!(result, Err(VerifiedDeleteError::NotAFile)), "{result:?}");
        assert!(dir_target.is_dir());

        // 5. Replaced by a symlink is rejected with NotAFile without deleting link or target.
        #[cfg(unix)]
        {
            let real_target = dir.path().join("real.txt");
            std::fs::write(&real_target, b"precious").unwrap();
            let link_path = dir.path().join("link.txt");
            std::os::unix::fs::symlink(&real_target, &link_path).unwrap();
            assert!(matches!(
                remove_verified_regular_file(&link_path, &fp_dir),
                Err(VerifiedDeleteError::NotAFile)
            ));
            assert!(link_path.symlink_metadata().is_ok());
            assert!(real_target.exists());
        }

        // 6. Malformed fingerprint rejected with InvalidFingerprint.
        assert!(matches!(
            remove_verified_regular_file(&modified, "not-a-valid-fp"),
            Err(VerifiedDeleteError::InvalidFingerprint(_))
        ));
    }

    #[cfg(windows)]
    #[test]
    fn windows_verified_delete_rejects_directory_junction_without_following_it() {
        let dir = tempfile::tempdir().unwrap();
        let original = dir.path().join("original.txt");
        std::fs::write(&original, b"original").unwrap();
        let file = File::open(&original).unwrap();
        let fingerprint = fingerprint_from_opened_file(&file, &file.metadata().unwrap()).unwrap();
        drop(file);

        let target = dir.path().join("target");
        std::fs::create_dir(&target).unwrap();
        let contents = target.join("contents.txt");
        std::fs::write(&contents, b"keep").unwrap();
        let junction = dir.path().join("junction");
        let output = std::process::Command::new("cmd")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(&junction)
            .arg(&target)
            .output()
            .unwrap();
        assert!(output.status.success(), "mklink failed: {output:?}");

        let result = remove_verified_regular_file(&junction, &fingerprint);
        assert!(matches!(result, Err(VerifiedDeleteError::NotAFile)), "{result:?}");
        assert!(junction.symlink_metadata().is_ok());
        assert_eq!(std::fs::read(&contents).unwrap(), b"keep");
    }

    #[cfg(unix)]
    #[test]
    fn unix_verified_delete_quarantine_protects_concurrent_replacement() {
        let dir = tempfile::tempdir().unwrap();

        // Case A: another process atomically replaces `target` after initial fstatat and before quarantine rename.
        // The replacement must be restored at `target`, no quarantine file remains, and SourceChanged is returned.
        let target = dir.path().join("raced.txt");
        std::fs::write(&target, b"original").unwrap();
        let file = File::open(&target).unwrap();
        let meta = file.metadata().unwrap();
        let fp = fingerprint_from_opened_file(&file, &meta).unwrap();
        drop(file);

        let replacement = dir.path().join("replacement.tmp");
        let target_clone = target.clone();
        let real_unlink = |parent_fd: std::os::fd::RawFd, name: &std::ffi::CStr| {
            let rc = unsafe { libc::unlinkat(parent_fd, name.as_ptr(), 0) };
            if rc == 0 {
                Ok(())
            } else {
                Err(std::io::Error::last_os_error())
            }
        };
        let err = remove_verified_regular_file_with_hooks(
            &target,
            &fp,
            || {
                std::fs::write(&replacement, b"new-content").unwrap();
                std::fs::rename(&replacement, &target_clone).unwrap();
            },
            || {},
            real_unlink,
        )
        .unwrap_err();
        assert!(matches!(err, VerifiedDeleteError::SourceChanged));
        assert_eq!(std::fs::read(&target).unwrap(), b"new-content");
        let leftover: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().starts_with(".sambee-del-"))
            .collect();
        assert!(leftover.is_empty());

        // Case B: replacement happens before quarantine AND a third file appears at `target` before restore.
        // Neither file may be deleted; MutationUncertain must be returned.
        let target2 = dir.path().join("double-raced.txt");
        std::fs::write(&target2, b"original-2").unwrap();
        let file2 = File::open(&target2).unwrap();
        let meta2 = file2.metadata().unwrap();
        let fp2 = fingerprint_from_opened_file(&file2, &meta2).unwrap();
        drop(file2);

        let rep2_tmp = dir.path().join("rep2.tmp");
        let t2_a = target2.clone();
        let t2_b = target2.clone();
        let err2 = remove_verified_regular_file_with_hooks(
            &target2,
            &fp2,
            || {
                std::fs::write(&rep2_tmp, b"replacement-v1").unwrap();
                std::fs::rename(&rep2_tmp, &t2_a).unwrap();
            },
            || {
                std::fs::write(&t2_b, b"replacement-v2").unwrap();
            },
            real_unlink,
        )
        .unwrap_err();
        assert!(matches!(err2, VerifiedDeleteError::MutationUncertain(_)));
        assert_eq!(std::fs::read(&target2).unwrap(), b"replacement-v2");
        let quarantined: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().starts_with(".sambee-del-"))
            .collect();
        assert_eq!(quarantined.len(), 1);
        assert_eq!(std::fs::read(quarantined[0].path()).unwrap(), b"replacement-v1");
        std::fs::remove_file(quarantined[0].path()).unwrap();

        // Case C: unlink fails with EACCES -> original filename is restored and AccessDenied is returned.
        let target3 = dir.path().join("unlink-denied.txt");
        std::fs::write(&target3, b"keep-me").unwrap();
        let file3 = File::open(&target3).unwrap();
        let meta3 = file3.metadata().unwrap();
        let fp3 = fingerprint_from_opened_file(&file3, &meta3).unwrap();
        drop(file3);

        let err3 = remove_verified_regular_file_with_hooks(
            &target3,
            &fp3,
            || {},
            || {},
            |_, _| Err(std::io::Error::from_raw_os_error(libc::EACCES)),
        )
        .unwrap_err();
        assert!(matches!(err3, VerifiedDeleteError::AccessDenied));
        assert_eq!(std::fs::read(&target3).unwrap(), b"keep-me");
        let leftover3: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().starts_with(".sambee-del-"))
            .collect();
        assert!(leftover3.is_empty());

        // Case D: unlink fails with EACCES AND another file took `target` so restore fails -> MutationUncertain, zero data lost.
        let target4 = dir.path().join("unlink-denied-raced.txt");
        std::fs::write(&target4, b"original-4").unwrap();
        let file4 = File::open(&target4).unwrap();
        let meta4 = file4.metadata().unwrap();
        let fp4 = fingerprint_from_opened_file(&file4, &meta4).unwrap();
        drop(file4);
        let t4_clone = target4.clone();
        let err4 = remove_verified_regular_file_with_hooks(
            &target4,
            &fp4,
            || {},
            || {
                std::fs::write(&t4_clone, b"newcomer-4").unwrap();
            },
            |_, _| Err(std::io::Error::from_raw_os_error(libc::EACCES)),
        )
        .unwrap_err();
        assert!(matches!(err4, VerifiedDeleteError::MutationUncertain(_)));
        assert_eq!(std::fs::read(&target4).unwrap(), b"newcomer-4");
        let leftover4: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().starts_with(".sambee-del-"))
            .collect();
        assert_eq!(leftover4.len(), 1);
        assert_eq!(std::fs::read(leftover4[0].path()).unwrap(), b"original-4");
    }
}
