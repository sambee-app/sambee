use std::io;
use std::path::Path;
use thiserror::Error;

use super::FileIdentity;

/// A previously verified identity and content digest for a working file.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RemovalExpectation {
    pub identity: FileIdentity,
    pub sha256: [u8; 32],
    pub byte_len: u64,
}

impl RemovalExpectation {
    pub fn new(identity: FileIdentity, sha256: [u8; 32], byte_len: u64) -> Self {
        Self {
            identity,
            sha256,
            byte_len,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RemovedFile {
    pub byte_len: u64,
    pub sha256: [u8; 32],
}

#[derive(Debug, Error)]
pub enum SafeRemovalError {
    #[cfg_attr(windows, allow(dead_code))]
    #[error("safe file removal is unavailable on this platform")]
    UnsupportedPlatform,
    #[error("the private workspace path must be absolute")]
    WorkspaceNotAbsolute,
    #[error("the selected path is not an ordinary relative path")]
    InvalidRelativePath,
    #[error("the selected name is redirected or no longer follows the private workspace path")]
    RedirectedPath,
    #[error("the selected path is not a regular file")]
    NotRegularFile,
    #[error("the selected file is in use or cannot be exclusively acquired for removal")]
    FileInUse,
    #[error("the selected file identity differs from the confirmed file")]
    IdentityChanged,
    #[error("the selected file contents differ from the confirmed file")]
    ContentChanged,
    #[error("safe file removal was cancelled before deletion")]
    Cancelled,
    #[error("safe removal could not read the selected file")]
    ReadIo(#[source] io::Error),
    #[error("Windows could not remove the selected file")]
    RemoveFailed { code: u32 },
    #[error("Windows did not remove the confirmed file name")]
    RemovalVerificationFailed,
}

/// Removes only the still-unchanged file and never traverses or removes siblings.
pub fn remove_confirmed_file(
    private_workspace: &Path,
    selected_relative_path: &Path,
    expectation: RemovalExpectation,
) -> Result<RemovedFile, SafeRemovalError> {
    #[cfg(windows)]
    {
        windows_impl::remove_confirmed_file(private_workspace, selected_relative_path, expectation)
    }
    #[cfg(not(windows))]
    {
        let _ = (private_workspace, selected_relative_path, expectation);
        Err(SafeRemovalError::UnsupportedPlatform)
    }
}

/// Outcome of a single-pass digest-verified removal attempt together with the
/// exact number of bytes hashed before completion or failure.
#[derive(Debug)]
pub struct DigestRemovalAttempt {
    pub result: Result<RemovedFile, SafeRemovalError>,
    pub bytes_hashed: u64,
}

/// Removes a regular file inside `private_workspace` in a single open + SHA-256
/// pass, verifying path identity and content digest against `expected_sha256`.
#[allow(dead_code)]
pub fn remove_file_matching_digest(
    private_workspace: &Path,
    selected_relative_path: &Path,
    expected_sha256: [u8; 32],
) -> Result<RemovedFile, SafeRemovalError> {
    remove_file_matching_digest_with_guard(private_workspace, selected_relative_path, expected_sha256, |perform_delete| {
        perform_delete()
    })
    .result
}

/// Removes a regular file inside `private_workspace` in a single open + SHA-256
/// pass, delegating the final attribute-clear and delete disposition step to
/// `execute_delete` so callers can hold policy/authority locks across deletion.
pub fn remove_file_matching_digest_with_guard(
    private_workspace: &Path,
    selected_relative_path: &Path,
    expected_sha256: [u8; 32],
    execute_delete: impl FnOnce(&mut dyn FnMut() -> Result<RemovedFile, SafeRemovalError>) -> Result<RemovedFile, SafeRemovalError>,
) -> DigestRemovalAttempt {
    #[cfg(windows)]
    {
        windows_impl::remove_file_matching_digest_with_guard(
            private_workspace,
            selected_relative_path,
            expected_sha256,
            execute_delete,
        )
    }
    #[cfg(all(not(windows), test))]
    {
        test_non_windows_impl::remove_file_matching_digest_with_guard(
            private_workspace,
            selected_relative_path,
            expected_sha256,
            execute_delete,
        )
    }
    #[cfg(all(not(windows), not(test)))]
    {
        let _ = (private_workspace, selected_relative_path, expected_sha256, execute_delete);
        DigestRemovalAttempt {
            result: Err(SafeRemovalError::UnsupportedPlatform),
            bytes_hashed: 0,
        }
    }
}

#[cfg(all(not(windows), test))]
mod test_non_windows_impl {
    use super::{DigestRemovalAttempt, RemovedFile, SafeRemovalError};
    use crate::native_edit_safety::file_identity::{resolve_relative_path, RelativePathError};
    use sha2::{Digest, Sha256};
    use std::io::Read;
    use std::path::Path;

    pub(super) fn remove_file_matching_digest_with_guard(
        private_workspace: &Path,
        selected_relative_path: &Path,
        expected_sha256: [u8; 32],
        execute_delete: impl FnOnce(&mut dyn FnMut() -> Result<RemovedFile, SafeRemovalError>) -> Result<RemovedFile, SafeRemovalError>,
    ) -> DigestRemovalAttempt {
        let mut bytes_hashed = 0_u64;
        let result = (|| {
            let selected_path = resolve_relative_path(private_workspace, selected_relative_path).map_err(|error| match error {
                RelativePathError::WorkspaceNotAbsolute => SafeRemovalError::WorkspaceNotAbsolute,
                RelativePathError::Empty | RelativePathError::NotOrdinary => SafeRemovalError::InvalidRelativePath,
            })?;
            let metadata = std::fs::symlink_metadata(&selected_path).map_err(SafeRemovalError::ReadIo)?;
            if metadata.file_type().is_symlink() {
                return Err(SafeRemovalError::RedirectedPath);
            }
            if !metadata.is_file() {
                return Err(SafeRemovalError::NotRegularFile);
            }
            let mut file = std::fs::File::open(&selected_path).map_err(SafeRemovalError::ReadIo)?;
            let mut hasher = Sha256::new();
            let mut buffer = [0_u8; 64 * 1024];
            loop {
                let read = file.read(&mut buffer).map_err(SafeRemovalError::ReadIo)?;
                if read == 0 {
                    break;
                }
                hasher.update(&buffer[..read]);
                bytes_hashed = bytes_hashed.saturating_add(read as u64);
            }
            let digest: [u8; 32] = hasher.finalize().into();
            if digest != expected_sha256 {
                return Err(SafeRemovalError::ContentChanged);
            }
            drop(file);
            let mut perform_delete = || {
                std::fs::remove_file(&selected_path).map_err(SafeRemovalError::ReadIo)?;
                Ok(RemovedFile {
                    byte_len: bytes_hashed,
                    sha256: digest,
                })
            };
            execute_delete(&mut perform_delete)
        })();
        DigestRemovalAttempt { result, bytes_hashed }
    }
}

#[cfg(windows)]
mod windows_impl {
    use super::{DigestRemovalAttempt, RemovalExpectation, RemovedFile, SafeRemovalError};
    use crate::native_edit_safety::file_identity::{
        resolve_relative_path,
        windows::{
            attributes, expected_resolved_path, final_path, inspect_regular_file, open_regular_file, path_matches, set_attributes,
            RegularFileError, DELETE_GUARD_SHARE_MODE,
        },
    };
    use crate::native_edit_safety::{FileIdentity, WIN32_ERROR_CODE_MASK};
    use sha2::{Digest, Sha256};
    use std::io::Read;
    use std::mem::size_of;
    use std::os::windows::io::AsRawHandle;
    use std::path::Path;
    use windows::Win32::Foundation::{ERROR_SHARING_VIOLATION, HANDLE};
    use windows::Win32::Storage::FileSystem::{
        FileDispositionInfoEx, SetFileInformationByHandle, DELETE, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_READONLY,
        FILE_DISPOSITION_FLAG_DELETE, FILE_DISPOSITION_INFO_EX, FILE_GENERIC_READ, FILE_READ_ATTRIBUTES, FILE_WRITE_ATTRIBUTES,
    };

    const READ_CHUNK_BYTES: usize = 64 * 1024;

    pub(super) fn remove_confirmed_file(
        private_workspace: &Path,
        selected_relative_path: &Path,
        expectation: RemovalExpectation,
    ) -> Result<RemovedFile, SafeRemovalError> {
        remove_file_checked(
            private_workspace,
            selected_relative_path,
            Some((expectation.identity, expectation.byte_len)),
            expectation.sha256,
            |perform_delete| perform_delete(),
        )
        .result
    }

    pub(super) fn remove_file_matching_digest_with_guard(
        private_workspace: &Path,
        selected_relative_path: &Path,
        expected_sha256: [u8; 32],
        execute_delete: impl FnOnce(&mut dyn FnMut() -> Result<RemovedFile, SafeRemovalError>) -> Result<RemovedFile, SafeRemovalError>,
    ) -> DigestRemovalAttempt {
        remove_file_checked(private_workspace, selected_relative_path, None, expected_sha256, execute_delete)
    }

    fn remove_file_checked(
        private_workspace: &Path,
        selected_relative_path: &Path,
        expected_identity_and_len: Option<(FileIdentity, u64)>,
        expected_sha256: [u8; 32],
        execute_delete: impl FnOnce(&mut dyn FnMut() -> Result<RemovedFile, SafeRemovalError>) -> Result<RemovedFile, SafeRemovalError>,
    ) -> DigestRemovalAttempt {
        let mut bytes_hashed = 0_u64;
        let result = (|| {
            let selected_path = resolve_relative_path(private_workspace, selected_relative_path).map_err(|error| {
                use crate::native_edit_safety::file_identity::RelativePathError;
                match error {
                    RelativePathError::WorkspaceNotAbsolute => SafeRemovalError::WorkspaceNotAbsolute,
                    RelativePathError::Empty | RelativePathError::NotOrdinary => SafeRemovalError::InvalidRelativePath,
                }
            })?;
            let expected_path =
                expected_resolved_path(private_workspace, selected_relative_path).map_err(|_| SafeRemovalError::RedirectedPath)?;

            let (mut file, initial) = open_regular_file(
                &selected_path,
                FILE_GENERIC_READ.0 | DELETE.0 | FILE_READ_ATTRIBUTES.0 | FILE_WRITE_ATTRIBUTES.0,
                DELETE_GUARD_SHARE_MODE,
            )
            .map_err(classify_regular_file_error)?;
            let actual_path = final_path(&file).map_err(SafeRemovalError::ReadIo)?;
            if !path_matches(&actual_path, &expected_path) {
                return Err(SafeRemovalError::RedirectedPath);
            }
            if let Some((expected_identity, expected_len)) = expected_identity_and_len {
                if initial.identity != expected_identity {
                    return Err(SafeRemovalError::IdentityChanged);
                }
                if initial.byte_len != expected_len {
                    return Err(SafeRemovalError::ContentChanged);
                }
            }

            let mut hasher = Sha256::new();
            let mut remaining = initial.byte_len;
            let mut buffer = vec![0_u8; READ_CHUNK_BYTES];
            while remaining != 0 {
                let length = remaining.min(buffer.len() as u64) as usize;
                file.read_exact(&mut buffer[..length]).map_err(SafeRemovalError::ReadIo)?;
                hasher.update(&buffer[..length]);
                bytes_hashed = bytes_hashed.saturating_add(length as u64);
                remaining -= length as u64;
            }
            let digest: [u8; 32] = hasher.finalize().into();
            if digest != expected_sha256 {
                return Err(SafeRemovalError::ContentChanged);
            }

            let final_state = inspect_regular_file(&file).map_err(classify_regular_file_error)?;
            if final_state.identity != initial.identity
                || final_state.byte_len != initial.byte_len
                || final_state.last_write_time != initial.last_write_time
            {
                return Err(SafeRemovalError::ContentChanged);
            }
            let final_path = final_path(&file).map_err(SafeRemovalError::ReadIo)?;
            if !path_matches(&final_path, &expected_path) {
                return Err(SafeRemovalError::RedirectedPath);
            }

            let mut file = Some(file);
            let mut perform_delete = || -> Result<RemovedFile, SafeRemovalError> {
                let file = file.take().ok_or(SafeRemovalError::RemovalVerificationFailed)?;
                let current_attributes = attributes(&file).map_err(SafeRemovalError::ReadIo)?.FileAttributes;
                let read_only = current_attributes & FILE_ATTRIBUTE_READONLY.0 != 0;
                if read_only {
                    let writable = current_attributes & !FILE_ATTRIBUTE_READONLY.0;
                    let next_attributes = if writable == 0 { FILE_ATTRIBUTE_NORMAL.0 } else { writable };
                    set_attributes(&file, next_attributes).map_err(SafeRemovalError::ReadIo)?;
                }

                let disposition = FILE_DISPOSITION_INFO_EX {
                    Flags: FILE_DISPOSITION_FLAG_DELETE,
                };
                let disposition_result = unsafe {
                    SetFileInformationByHandle(
                        HANDLE(file.as_raw_handle()),
                        FileDispositionInfoEx,
                        std::ptr::from_ref(&disposition).cast(),
                        size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
                    )
                };
                if let Err(error) = disposition_result {
                    if read_only {
                        let _ = set_attributes(&file, current_attributes);
                    }
                    return Err(SafeRemovalError::RemoveFailed {
                        code: (error.code().0 as u32) & WIN32_ERROR_CODE_MASK,
                    });
                }
                drop(file);

                match std::fs::symlink_metadata(&selected_path) {
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(RemovedFile {
                        byte_len: initial.byte_len,
                        sha256: digest,
                    }),
                    _ => Err(SafeRemovalError::RemovalVerificationFailed),
                }
            };
            execute_delete(&mut perform_delete)
        })();
        DigestRemovalAttempt { result, bytes_hashed }
    }

    fn classify_regular_file_error(error: RegularFileError) -> SafeRemovalError {
        match error {
            RegularFileError::ReparsePoint => SafeRemovalError::RedirectedPath,
            RegularFileError::NotRegular => SafeRemovalError::NotRegularFile,
            RegularFileError::Io(error) if error.raw_os_error().unwrap_or(0) as u32 == ERROR_SHARING_VIOLATION.0 => {
                SafeRemovalError::FileInUse
            }
            RegularFileError::Io(error) => SafeRemovalError::ReadIo(error),
        }
    }
}

#[cfg(test)]
mod tests {
    #[cfg(not(windows))]
    use super::SafeRemovalError;
    use super::{remove_confirmed_file, RemovalExpectation};
    #[cfg(windows)]
    use crate::native_edit_safety::protected_capture::{capture_protected_file, CaptureLimits, CaptureRequest};
    #[cfg(not(windows))]
    use crate::native_edit_safety::FileIdentity;
    use std::path::Path;

    #[cfg(not(windows))]
    #[test]
    fn non_windows_removal_reports_unsupported() {
        assert!(matches!(
            remove_confirmed_file(
                Path::new("/private"),
                Path::new("selected/file"),
                RemovalExpectation::new(
                    FileIdentity {
                        volume_serial_number: 1,
                        file_id: [2; 16],
                    },
                    [3; 32],
                    4,
                ),
            ),
            Err(SafeRemovalError::UnsupportedPlatform)
        ));
    }

    #[cfg(windows)]
    #[test]
    fn removes_only_the_exact_confirmed_file() {
        let workspace = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(workspace.path().join("selected")).unwrap();
        std::fs::create_dir_all(workspace.path().join("snapshots")).unwrap();
        let selected = workspace.path().join("selected/document.bin");
        std::fs::write(&selected, b"confirmed bytes").unwrap();
        let capture = capture_protected_file(CaptureRequest {
            private_workspace: workspace.path(),
            selected_relative_path: Path::new("selected/document.bin"),
            staging_directory_relative_path: Path::new("snapshots"),
            staging_basename: None,
            limits: CaptureLimits::default(),
        })
        .unwrap();
        let sibling = workspace.path().join("selected/backup.docx");
        std::fs::write(&sibling, b"keep").unwrap();

        let removed = remove_confirmed_file(
            workspace.path(),
            Path::new("selected/document.bin"),
            RemovalExpectation::new(capture.file_identity(), capture.sha256, capture.byte_len),
        )
        .unwrap();
        assert_eq!(removed.byte_len, capture.byte_len);
        assert!(!selected.exists());
        assert!(sibling.is_file());
    }

    #[cfg(windows)]
    #[test]
    fn removes_read_only_confirmed_file() {
        let workspace = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(workspace.path().join("selected")).unwrap();
        std::fs::create_dir_all(workspace.path().join("snapshots")).unwrap();
        let selected = workspace.path().join("selected/readonly.bin");
        std::fs::write(&selected, b"confirmed readonly").unwrap();
        let mut permissions = std::fs::metadata(&selected).unwrap().permissions();
        permissions.set_readonly(true);
        std::fs::set_permissions(&selected, permissions).unwrap();
        let capture = capture_protected_file(CaptureRequest {
            private_workspace: workspace.path(),
            selected_relative_path: Path::new("selected/readonly.bin"),
            staging_directory_relative_path: Path::new("snapshots"),
            staging_basename: None,
            limits: CaptureLimits::default(),
        })
        .unwrap();

        let removed = remove_confirmed_file(
            workspace.path(),
            Path::new("selected/readonly.bin"),
            RemovalExpectation::new(capture.file_identity(), capture.sha256, capture.byte_len),
        )
        .unwrap();
        assert_eq!(removed.byte_len, capture.byte_len);
        assert!(!selected.exists());
    }
}
