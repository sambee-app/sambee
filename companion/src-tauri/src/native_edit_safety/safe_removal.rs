use std::io;
use std::path::Path;
use thiserror::Error;

use super::FileIdentity;
use crate::native_edit_safety::protected_capture::CapturedFile;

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

    pub fn from_capture(capture: &CapturedFile) -> Self {
        Self::new(capture.file_identity(), capture.sha256, capture.byte_len)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RemovedFile {
    pub byte_len: u64,
    pub sha256: [u8; 32],
}

#[derive(Debug, Error)]
pub enum SafeRemovalError {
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

/// Atomically replaces only the still-unchanged selected file.
///
/// The destination is opened without write sharing and fully verified before
/// `ReplaceFileW` is called. Both paths must remain on the same volume.
pub fn replace_confirmed_file(
    private_workspace: &Path,
    selected_relative_path: &Path,
    replacement_path: &Path,
    expectation: RemovalExpectation,
) -> Result<RemovedFile, SafeRemovalError> {
    #[cfg(windows)]
    {
        windows_impl::replace_confirmed_file(private_workspace, selected_relative_path, replacement_path, expectation)
    }
    #[cfg(not(windows))]
    {
        let _ = (private_workspace, selected_relative_path, replacement_path, expectation);
        Err(SafeRemovalError::UnsupportedPlatform)
    }
}

#[cfg(windows)]
mod windows_impl {
    use super::{RemovalExpectation, RemovedFile, SafeRemovalError};
    use crate::native_edit_safety::file_identity::{
        resolve_relative_path,
        windows::{
            expected_resolved_path, final_path, inspect_regular_file, open_regular_file, path_matches, RegularFileError,
            DELETE_GUARD_SHARE_MODE,
        },
    };
    use crate::native_edit_safety::WIN32_ERROR_CODE_MASK;
    use sha2::{Digest, Sha256};
    use std::io::Read;
    use std::mem::size_of;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::AsRawHandle;
    use std::path::Path;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{ERROR_SHARING_VIOLATION, HANDLE};
    use windows::Win32::Storage::FileSystem::{
        FileDispositionInfoEx, ReplaceFileW, SetFileInformationByHandle, DELETE, FILE_DISPOSITION_FLAG_DELETE, FILE_DISPOSITION_INFO_EX,
        FILE_GENERIC_READ, REPLACEFILE_WRITE_THROUGH,
    };

    const READ_CHUNK_BYTES: usize = 64 * 1024;

    pub(super) fn remove_confirmed_file(
        private_workspace: &Path,
        selected_relative_path: &Path,
        expectation: RemovalExpectation,
    ) -> Result<RemovedFile, SafeRemovalError> {
        let selected_path = resolve_relative_path(private_workspace, selected_relative_path).map_err(|error| {
            use crate::native_edit_safety::file_identity::RelativePathError;
            match error {
                RelativePathError::WorkspaceNotAbsolute => SafeRemovalError::WorkspaceNotAbsolute,
                RelativePathError::Empty | RelativePathError::NotOrdinary => SafeRemovalError::InvalidRelativePath,
            }
        })?;
        let expected_path =
            expected_resolved_path(private_workspace, selected_relative_path).map_err(|_| SafeRemovalError::RedirectedPath)?;

        let (mut file, initial) = open_regular_file(&selected_path, FILE_GENERIC_READ.0 | DELETE.0, DELETE_GUARD_SHARE_MODE)
            .map_err(classify_regular_file_error)?;
        let actual_path = final_path(&file).map_err(SafeRemovalError::ReadIo)?;
        if !path_matches(&actual_path, &expected_path) {
            return Err(SafeRemovalError::RedirectedPath);
        }
        if initial.identity != expectation.identity {
            return Err(SafeRemovalError::IdentityChanged);
        }
        if initial.byte_len != expectation.byte_len {
            return Err(SafeRemovalError::ContentChanged);
        }

        let mut hasher = Sha256::new();
        let mut remaining = initial.byte_len;
        let mut buffer = vec![0_u8; READ_CHUNK_BYTES];
        while remaining != 0 {
            let length = remaining.min(buffer.len() as u64) as usize;
            file.read_exact(&mut buffer[..length]).map_err(SafeRemovalError::ReadIo)?;
            hasher.update(&buffer[..length]);
            remaining -= length as u64;
        }
        let digest: [u8; 32] = hasher.finalize().into();
        if digest != expectation.sha256 {
            return Err(SafeRemovalError::ContentChanged);
        }

        let final_state = inspect_regular_file(&file).map_err(classify_regular_file_error)?;
        if final_state.identity != expectation.identity
            || final_state.byte_len != expectation.byte_len
            || final_state.last_write_time != initial.last_write_time
        {
            return Err(SafeRemovalError::ContentChanged);
        }
        let final_path = final_path(&file).map_err(SafeRemovalError::ReadIo)?;
        if !path_matches(&final_path, &expected_path) {
            return Err(SafeRemovalError::RedirectedPath);
        }

        let disposition = FILE_DISPOSITION_INFO_EX {
            Flags: FILE_DISPOSITION_FLAG_DELETE,
        };
        unsafe {
            SetFileInformationByHandle(
                HANDLE(file.as_raw_handle()),
                FileDispositionInfoEx,
                std::ptr::from_ref(&disposition).cast(),
                size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
            )
        }
        .map_err(|error| SafeRemovalError::RemoveFailed {
            code: (error.code().0 as u32) & WIN32_ERROR_CODE_MASK,
        })?;
        drop(file);

        match std::fs::symlink_metadata(&selected_path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(RemovedFile {
                byte_len: expectation.byte_len,
                sha256: digest,
            }),
            _ => Err(SafeRemovalError::RemovalVerificationFailed),
        }
    }

    pub(super) fn replace_confirmed_file(
        private_workspace: &Path,
        selected_relative_path: &Path,
        replacement_path: &Path,
        expectation: RemovalExpectation,
    ) -> Result<RemovedFile, SafeRemovalError> {
        let selected_path = resolve_relative_path(private_workspace, selected_relative_path).map_err(|error| {
            use crate::native_edit_safety::file_identity::RelativePathError;
            match error {
                RelativePathError::WorkspaceNotAbsolute => SafeRemovalError::WorkspaceNotAbsolute,
                RelativePathError::Empty | RelativePathError::NotOrdinary => SafeRemovalError::InvalidRelativePath,
            }
        })?;
        if !replacement_path.is_absolute() {
            return Err(SafeRemovalError::InvalidRelativePath);
        }
        let replacement_metadata = std::fs::symlink_metadata(replacement_path).map_err(SafeRemovalError::ReadIo)?;
        if replacement_metadata.file_type().is_symlink() || !replacement_metadata.is_file() {
            return Err(SafeRemovalError::NotRegularFile);
        }

        let expected_path =
            expected_resolved_path(private_workspace, selected_relative_path).map_err(|_| SafeRemovalError::RedirectedPath)?;
        let (mut file, initial) = open_regular_file(&selected_path, FILE_GENERIC_READ.0 | DELETE.0, DELETE_GUARD_SHARE_MODE)
            .map_err(classify_regular_file_error)?;
        if initial.identity != expectation.identity || initial.byte_len != expectation.byte_len {
            return Err(SafeRemovalError::ContentChanged);
        }
        let actual_path = final_path(&file).map_err(SafeRemovalError::ReadIo)?;
        if !path_matches(&actual_path, &expected_path) {
            return Err(SafeRemovalError::RedirectedPath);
        }

        let digest = hash_exact_file(&mut file, initial.byte_len)?;
        if digest != expectation.sha256 {
            return Err(SafeRemovalError::ContentChanged);
        }
        let final_state = inspect_regular_file(&file).map_err(classify_regular_file_error)?;
        if final_state.identity != expectation.identity
            || final_state.byte_len != expectation.byte_len
            || final_state.last_write_time != initial.last_write_time
        {
            return Err(SafeRemovalError::ContentChanged);
        }

        let mut selected_wide = selected_path.as_os_str().encode_wide().collect::<Vec<_>>();
        selected_wide.push(0);
        let mut replacement_wide = replacement_path.as_os_str().encode_wide().collect::<Vec<_>>();
        replacement_wide.push(0);
        drop(file);
        unsafe {
            ReplaceFileW(
                PCWSTR(selected_wide.as_ptr()),
                PCWSTR(replacement_wide.as_ptr()),
                PWSTR::null(),
                REPLACEFILE_WRITE_THROUGH,
                None,
                None,
            )
        }
        .map_err(|error| SafeRemovalError::RemoveFailed {
            code: (error.code().0 as u32) & WIN32_ERROR_CODE_MASK,
        })?;

        let replaced = std::fs::symlink_metadata(&selected_path).map_err(SafeRemovalError::ReadIo)?;
        if replaced.file_type().is_symlink() || !replaced.is_file() || replaced.len() != replacement_metadata.len() {
            return Err(SafeRemovalError::RemovalVerificationFailed);
        }
        Ok(RemovedFile {
            byte_len: expectation.byte_len,
            sha256: digest,
        })
    }

    fn hash_exact_file(file: &mut std::fs::File, byte_len: u64) -> Result<[u8; 32], SafeRemovalError> {
        let mut hasher = Sha256::new();
        let mut remaining = byte_len;
        let mut buffer = [0_u8; READ_CHUNK_BYTES];
        while remaining != 0 {
            let length = remaining.min(buffer.len() as u64) as usize;
            file.read_exact(&mut buffer[..length]).map_err(SafeRemovalError::ReadIo)?;
            hasher.update(&buffer[..length]);
            remaining -= length as u64;
        }
        Ok(hasher.finalize().into())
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
            limits: CaptureLimits::default(),
        })
        .unwrap();
        let sibling = workspace.path().join("selected/backup.docx");
        std::fs::write(&sibling, b"keep").unwrap();

        let removed = remove_confirmed_file(
            workspace.path(),
            Path::new("selected/document.bin"),
            RemovalExpectation::from_capture(&capture),
        )
        .unwrap();
        assert_eq!(removed.byte_len, capture.byte_len);
        assert!(!selected.exists());
        assert!(sibling.is_file());
    }
}
