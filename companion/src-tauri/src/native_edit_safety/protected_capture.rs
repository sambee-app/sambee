use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;
use thiserror::Error;

use super::file_identity::FileIdentity;

pub const DEFAULT_CAPTURE_CHUNK_BYTES: usize = 64 * 1024;
pub const MAX_CAPTURE_CHUNK_BYTES: usize = 1024 * 1024;
pub const DEFAULT_CAPTURE_MAX_BYTES: u64 = 1024 * 1024 * 1024;
pub const DEFAULT_CAPTURE_MAX_DURATION: Duration = Duration::from_secs(300);

/// Removes a private snapshot or staging file, including a read-only Windows file.
pub(crate) fn remove_immutable_file(path: &Path) -> io::Result<()> {
    #[cfg(windows)]
    let removal = super::file_identity::windows::remove_immutable_file(path);
    #[cfg(not(windows))]
    let removal = std::fs::remove_file(path);

    match removal {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

/// Publishes a flushed snapshot without overwriting a file or copying between volumes.
#[cfg(windows)]
pub(crate) fn rename_snapshot_write_through(source: &Path, destination: &Path) -> io::Result<()> {
    super::file_identity::windows::rename_file_write_through(source, destination)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CaptureLimits {
    pub chunk_bytes: usize,
    pub max_bytes: u64,
    pub max_duration: Duration,
}

impl Default for CaptureLimits {
    fn default() -> Self {
        Self {
            chunk_bytes: DEFAULT_CAPTURE_CHUNK_BYTES,
            max_bytes: DEFAULT_CAPTURE_MAX_BYTES,
            max_duration: DEFAULT_CAPTURE_MAX_DURATION,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct CaptureRequest<'a> {
    pub private_workspace: &'a Path,
    pub selected_relative_path: &'a Path,
    pub staging_directory_relative_path: &'a Path,
    pub staging_basename: Option<&'a str>,
    pub limits: CaptureLimits,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CapturedFile {
    pub staging_path: PathBuf,
    pub sha256: [u8; 32],
    pub byte_len: u64,
    identity: FileIdentity,
}

impl CapturedFile {
    #[cfg(test)]
    pub fn file_identity(&self) -> FileIdentity {
        self.identity
    }
}

#[derive(Debug, Error)]
pub enum CaptureError {
    #[cfg_attr(windows, allow(dead_code))]
    #[error("protected capture is unavailable on this platform")]
    UnsupportedPlatform,
    #[error("the private workspace path must be absolute")]
    WorkspaceNotAbsolute,
    #[error("the selected or staging path is not an ordinary relative path")]
    InvalidRelativePath,
    #[error("the private workspace, staging directory, or selected file is redirected or not ordinary")]
    RedirectedPath,
    #[error("the selected path is not a regular file")]
    NotRegularFile,
    #[error("the selected file is held by a writer")]
    WaitingForWriter,
    #[error("Windows rejected concurrent data-write sharing")]
    SharingViolation,
    #[error("the selected file exceeds the capture byte limit")]
    FileTooLarge { byte_len: u64, limit: u64 },
    #[error("the capture option values are invalid")]
    InvalidLimits,
    #[error("the capture exceeded its time limit")]
    TimedOut,
    #[error("the selected name no longer refers to the captured file")]
    ConcurrentReplacement,
    #[error("the selected file changed during capture")]
    ConcurrentWrite,
    #[error("a mapped write changed the selected file during capture")]
    MappedWriteDetected,
    #[error("Windows could not grant capture protection on this volume")]
    ProtectionUnavailable { code: u32 },
    #[error("Windows capture protection broke during the read")]
    ProtectionBroken { code: u32 },
    #[error("capture input access failed")]
    SourceIo(#[source] io::Error),
    #[error("capture staging failed")]
    StagingIo(#[source] io::Error),
    #[error("the capture staging directory does not exist")]
    StagingDirectoryMissing,
}

/// Copies one selected regular file to an immutable, durable private staging file.
///
/// This function makes no network call. On Windows, it denies concurrent data
/// writes and uses a short-lived oplock to fail closed if protection breaks.
pub fn capture_protected_file(request: CaptureRequest<'_>) -> Result<CapturedFile, CaptureError> {
    #[cfg(windows)]
    {
        let mut no_hook = |_checkpoint: CaptureCheckpoint| {};
        windows_impl::capture_protected_file(request, &mut no_hook)
    }
    #[cfg(not(windows))]
    {
        let _ = request;
        Err(CaptureError::UnsupportedPlatform)
    }
}

pub(crate) fn validate_limits(limits: CaptureLimits) -> Result<(), CaptureError> {
    if limits.chunk_bytes == 0 || limits.chunk_bytes > MAX_CAPTURE_CHUNK_BYTES || limits.max_duration.is_zero() {
        return Err(CaptureError::InvalidLimits);
    }
    Ok(())
}

pub(crate) fn classify_file_change(before: &CaptureFileState, after: &CaptureFileState) -> Option<CaptureError> {
    if before.identity != after.identity {
        return Some(CaptureError::ConcurrentReplacement);
    }
    if before.byte_len != after.byte_len || before.last_write_time != after.last_write_time {
        return Some(CaptureError::ConcurrentWrite);
    }
    None
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct CaptureFileState {
    pub(crate) identity: FileIdentity,
    pub(crate) byte_len: u64,
    pub(crate) last_write_time: (u32, u32),
}

#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum CaptureCheckpoint {
    AfterChunk(u64),
}

#[cfg(windows)]
mod windows_impl {
    use super::{
        capture_file_error, classify_file_change, CaptureCheckpoint, CaptureError, CaptureFileState, CaptureRequest, CapturedFile,
    };
    use crate::native_edit_safety::file_identity::FileState;
    use crate::native_edit_safety::file_identity::{
        resolve_relative_path,
        windows::{
            expected_resolved_path, final_path, inspect_regular_file, mark_read_only, open_capture_name_probe, open_directory,
            open_read_only_capture, path_matches, RegularFileError, CAPTURE_SHARE_MODE,
        },
    };
    use sha2::{Digest, Sha256};
    use std::fs::{File, OpenOptions};
    use std::io::{self, Read, Write};
    use std::mem::size_of;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::path::{Path, PathBuf};
    use std::ptr;
    use std::time::Instant;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{
        ERROR_FILE_NOT_FOUND, ERROR_IO_PENDING, ERROR_NOT_FOUND, ERROR_OPERATION_ABORTED, ERROR_OPLOCK_NOT_GRANTED, ERROR_PATH_NOT_FOUND,
        ERROR_SHARING_VIOLATION, GENERIC_READ, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows::Win32::Storage::FileSystem::{
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_FLAG_OVERLAPPED, FILE_FLAG_WRITE_THROUGH, FILE_SHARE_DELETE, FILE_SHARE_MODE, FILE_SHARE_READ,
        FILE_SHARE_WRITE,
    };
    use windows::Win32::System::Ioctl::{
        FSCTL_REQUEST_OPLOCK, OPLOCK_LEVEL_CACHE_HANDLE, OPLOCK_LEVEL_CACHE_READ, REQUEST_OPLOCK_CURRENT_VERSION,
        REQUEST_OPLOCK_INPUT_BUFFER, REQUEST_OPLOCK_INPUT_FLAG_REQUEST, REQUEST_OPLOCK_OUTPUT_BUFFER,
        REQUEST_OPLOCK_OUTPUT_FLAG_WRITABLE_SECTION_PRESENT,
    };
    use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};
    use windows::Win32::System::IO::{CancelIoEx, DeviceIoControl, GetOverlappedResult, OVERLAPPED};

    const MAX_STAGING_CREATE_ATTEMPTS: usize = 16;

    pub(super) fn capture_protected_file(
        request: CaptureRequest<'_>,
        checkpoint: &mut impl FnMut(CaptureCheckpoint),
    ) -> Result<CapturedFile, CaptureError> {
        super::validate_limits(request.limits)?;
        let selected_path = resolve_relative_path(request.private_workspace, request.selected_relative_path).map_err(capture_file_error)?;
        let staging_directory =
            resolve_relative_path(request.private_workspace, request.staging_directory_relative_path).map_err(capture_file_error)?;
        let expected_selected_path =
            expected_resolved_path(request.private_workspace, request.selected_relative_path).map_err(|_| CaptureError::RedirectedPath)?;
        let expected_staging_path = expected_resolved_path(request.private_workspace, request.staging_directory_relative_path)
            .map_err(|_| CaptureError::RedirectedPath)?;

        let staging_handle = open_directory(
            &staging_directory,
            FILE_SHARE_MODE(FILE_SHARE_READ.0 | FILE_SHARE_WRITE.0 | FILE_SHARE_DELETE.0),
        )
        .map_err(|error| {
            if error.kind() == io::ErrorKind::NotFound {
                CaptureError::StagingDirectoryMissing
            } else {
                CaptureError::RedirectedPath
            }
        })?;
        let staging_final = final_path(&staging_handle).map_err(CaptureError::StagingIo)?;
        if !path_matches(&staging_final, &expected_staging_path) {
            return Err(CaptureError::RedirectedPath);
        }

        let (source, initial_state) = open_read_only_capture(&selected_path).map_err(classify_source_open_error)?;
        let initial_final = final_path(&source).map_err(CaptureError::SourceIo)?;
        if !path_matches(&initial_final, &expected_selected_path) {
            return Err(CaptureError::RedirectedPath);
        }
        if initial_state.byte_len > request.limits.max_bytes {
            return Err(CaptureError::FileTooLarge {
                byte_len: initial_state.byte_len,
                limit: request.limits.max_bytes,
            });
        }
        verify_selected_name(&selected_path, &expected_selected_path, state(initial_state))?;

        let oplock = PendingOplock::open(&selected_path, initial_state.identity).map_err(classify_oplock_start_error)?;
        let mut staging = StagingFile::create(&staging_directory, request.staging_basename)?;
        let capture_result = (|| -> Result<CapturedFile, CaptureError> {
            let mut hasher = Sha256::new();
            let mut bytes_read = 0_u64;
            let mut buffer = vec![0_u8; request.limits.chunk_bytes];
            let mut source = source;
            let started = Instant::now();

            while bytes_read < initial_state.byte_len {
                if started.elapsed() > request.limits.max_duration {
                    return Err(CaptureError::TimedOut);
                }
                oplock.check()?;
                let remaining = initial_state.byte_len - bytes_read;
                let chunk_len = remaining.min(buffer.len() as u64) as usize;
                match source.read_exact(&mut buffer[..chunk_len]) {
                    Ok(()) => {}
                    Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => {
                        return Err(CaptureError::ConcurrentWrite);
                    }
                    Err(error) => return Err(CaptureError::SourceIo(error)),
                }
                staging.write_all(&buffer[..chunk_len])?;
                hasher.update(&buffer[..chunk_len]);
                bytes_read += chunk_len as u64;
                checkpoint(CaptureCheckpoint::AfterChunk(bytes_read));
                oplock.check()?;
            }

            if started.elapsed() > request.limits.max_duration {
                return Err(CaptureError::TimedOut);
            }
            let post_read_state = inspect_regular_file(&source).map_err(classify_source_open_error)?;
            if let Some(error) = classify_file_change(&state(initial_state), &state(post_read_state)) {
                return Err(error);
            }
            verify_selected_name(&selected_path, &expected_selected_path, state(initial_state))?;
            // Flush staged bytes while still writable so FILE_ATTRIBUTE_READONLY is
            // never made durable unless oplock.finish_capture() succeeds.
            staging.sync_writable()?;
            oplock.finish_capture()?;
            staging.seal_read_only()?;
            drop(source);

            let staging_path = staging.finish();

            Ok(CapturedFile {
                staging_path,
                sha256: hasher.finalize().into(),
                byte_len: bytes_read,
                identity: initial_state.identity,
            })
        })();

        match capture_result {
            Ok(capture) => {
                drop(staging_handle);
                Ok(capture)
            }
            Err(error) => {
                drop(staging_handle);
                staging.discard().map_err(CaptureError::StagingIo)?;
                Err(error)
            }
        }
    }

    #[derive(Clone, Copy, Debug, Eq, PartialEq)]
    enum PendingError {
        Code(u32),
        IdentityChanged,
        ReparsePoint,
        NotRegular,
        SynchronousBreak { writable_section: bool },
    }

    struct PendingOplock {
        file: File,
        event: OwnedHandle,
        overlapped: Box<OVERLAPPED>,
        output: Box<REQUEST_OPLOCK_OUTPUT_BUFFER>,
        pending: bool,
    }

    impl PendingOplock {
        fn open(path: &Path, identity: super::super::file_identity::FileIdentity) -> Result<Self, PendingError> {
            let file = OpenOptions::new()
                .access_mode(GENERIC_READ.0)
                .share_mode(CAPTURE_SHARE_MODE.0)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0 | FILE_FLAG_OVERLAPPED.0)
                .open(path)
                .map_err(|error| PendingError::Code(raw_error_code(&error)))?;
            let inspected = inspect_regular_file(&file).map_err(|error| match error {
                RegularFileError::Io(io_error) => PendingError::Code(raw_error_code(&io_error)),
                RegularFileError::NotRegular => PendingError::NotRegular,
                RegularFileError::ReparsePoint => PendingError::ReparsePoint,
            })?;
            if inspected.identity != identity {
                return Err(PendingError::IdentityChanged);
            }

            let raw_event = unsafe { CreateEventW(None, true, false, PCWSTR::null()) }
                .map_err(|error| PendingError::Code(windows_error_code(&error)))?;
            let event = unsafe { OwnedHandle::from_raw_handle(raw_event.0) };
            let mut overlapped = Box::new(OVERLAPPED::default());
            overlapped.hEvent = raw_event;
            let output = Box::new(REQUEST_OPLOCK_OUTPUT_BUFFER::default());
            let input = REQUEST_OPLOCK_INPUT_BUFFER {
                StructureVersion: REQUEST_OPLOCK_CURRENT_VERSION as u16,
                StructureLength: size_of::<REQUEST_OPLOCK_INPUT_BUFFER>() as u16,
                // RH can coexist with the read handle and still breaks on rename.
                RequestedOplockLevel: OPLOCK_LEVEL_CACHE_READ | OPLOCK_LEVEL_CACHE_HANDLE,
                Flags: REQUEST_OPLOCK_INPUT_FLAG_REQUEST,
            };
            let mut watch = Self {
                file,
                event,
                overlapped,
                output,
                pending: false,
            };
            let result = unsafe {
                DeviceIoControl(
                    HANDLE(watch.file.as_raw_handle()),
                    FSCTL_REQUEST_OPLOCK,
                    Some(ptr::from_ref(&input).cast()),
                    size_of::<REQUEST_OPLOCK_INPUT_BUFFER>() as u32,
                    Some(ptr::from_mut(&mut *watch.output).cast()),
                    size_of::<REQUEST_OPLOCK_OUTPUT_BUFFER>() as u32,
                    None,
                    Some(&mut *watch.overlapped),
                )
            };
            match result {
                Err(error) if windows_error_code(&error) == ERROR_IO_PENDING.0 => {
                    watch.pending = true;
                    Ok(watch)
                }
                Err(error) => Err(PendingError::Code(windows_error_code(&error))),
                Ok(()) => Err(PendingError::SynchronousBreak {
                    writable_section: watch.output.Flags & REQUEST_OPLOCK_OUTPUT_FLAG_WRITABLE_SECTION_PRESENT != 0,
                }),
            }
        }

        fn check(&self) -> Result<(), CaptureError> {
            if !self.pending {
                return Ok(());
            }
            let wait = unsafe { WaitForSingleObject(HANDLE(self.event.as_raw_handle()), 0) };
            if wait == WAIT_TIMEOUT {
                return Ok(());
            }
            if wait != WAIT_OBJECT_0 {
                return Err(CaptureError::ProtectionBroken { code: wait.0 as u32 });
            }
            let mut transferred = 0;
            match unsafe { GetOverlappedResult(HANDLE(self.file.as_raw_handle()), &*self.overlapped, &mut transferred, false) } {
                Ok(()) => Err(self.break_error()),
                Err(error) => Err(CaptureError::ProtectionBroken {
                    code: windows_error_code(&error),
                }),
            }
        }

        fn finish_capture(mut self) -> Result<(), CaptureError> {
            self.check()?;
            let cancel = unsafe {
                CancelIoEx(
                    HANDLE(self.file.as_raw_handle()),
                    Some((&*self.overlapped as *const OVERLAPPED).cast()),
                )
            };
            if let Err(error) = cancel {
                let code = windows_error_code(&error);
                if code != ERROR_NOT_FOUND.0 {
                    return Err(CaptureError::ProtectionBroken { code });
                }
            }
            let mut transferred = 0;
            let completion = unsafe { GetOverlappedResult(HANDLE(self.file.as_raw_handle()), &*self.overlapped, &mut transferred, true) };
            self.pending = false;
            match completion {
                Err(error) if windows_error_code(&error) == ERROR_OPERATION_ABORTED.0 => Ok(()),
                Ok(()) => Err(self.break_error()),
                Err(error) => Err(CaptureError::ProtectionBroken {
                    code: windows_error_code(&error),
                }),
            }
        }

        fn break_error(&self) -> CaptureError {
            if self.output.Flags & REQUEST_OPLOCK_OUTPUT_FLAG_WRITABLE_SECTION_PRESENT != 0 {
                CaptureError::MappedWriteDetected
            } else {
                CaptureError::ProtectionBroken { code: 0 }
            }
        }
    }

    impl Drop for PendingOplock {
        fn drop(&mut self) {
            if self.pending {
                let _ = unsafe {
                    CancelIoEx(
                        HANDLE(self.file.as_raw_handle()),
                        Some((&*self.overlapped as *const OVERLAPPED).cast()),
                    )
                };
                let mut transferred = 0;
                let _ = unsafe { GetOverlappedResult(HANDLE(self.file.as_raw_handle()), &*self.overlapped, &mut transferred, true) };
                self.pending = false;
            }
        }
    }

    struct StagingFile {
        file: Option<File>,
        path: PathBuf,
        committed: bool,
    }

    impl StagingFile {
        fn create(directory: &Path, basename: Option<&str>) -> Result<Self, CaptureError> {
            if let Some(basename) = basename {
                let relative = Path::new(basename);
                if relative.file_name() != Some(relative.as_os_str()) {
                    return Err(CaptureError::RedirectedPath);
                }
                let path = resolve_relative_path(directory, relative).map_err(capture_file_error)?;
                return Self::open_new(path).map_err(CaptureError::StagingIo);
            }
            for _ in 0..MAX_STAGING_CREATE_ATTEMPTS {
                let path = directory.join(format!(".sambee-capture-{}.partial", uuid::Uuid::new_v4()));
                match Self::open_new(path) {
                    Ok(staging) => return Ok(staging),
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                    Err(error) => return Err(CaptureError::StagingIo(error)),
                }
            }
            Err(CaptureError::StagingIo(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "could not allocate a unique capture staging path",
            )))
        }

        fn open_new(path: PathBuf) -> io::Result<Self> {
            let file = OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .share_mode(0)
                .custom_flags(FILE_FLAG_WRITE_THROUGH.0)
                .open(&path)?;
            Ok(Self {
                file: Some(file),
                path,
                committed: false,
            })
        }

        fn write_all(&mut self, bytes: &[u8]) -> Result<(), CaptureError> {
            self.file
                .as_mut()
                .expect("staging file remains open before durability")
                .write_all(bytes)
                .map_err(CaptureError::StagingIo)
        }

        fn sync_writable(&mut self) -> Result<(), CaptureError> {
            let file = self.file.as_mut().expect("staging file remains open before durability");
            file.sync_all().map_err(CaptureError::StagingIo)
        }

        fn seal_read_only(&mut self) -> Result<(), CaptureError> {
            let file = self.file.as_mut().expect("staging file remains open before durability");
            mark_read_only(file).map_err(CaptureError::StagingIo)?;
            // Windows flushes data and metadata through the writable file handle.
            file.sync_all().map_err(CaptureError::StagingIo)
        }

        fn finish(&mut self) -> PathBuf {
            drop(self.file.take());
            self.committed = true;
            self.path.clone()
        }

        fn discard(&mut self) -> io::Result<()> {
            drop(self.file.take());
            super::remove_immutable_file(&self.path)?;
            self.committed = true;
            Ok(())
        }
    }

    impl Drop for StagingFile {
        fn drop(&mut self) {
            if !self.committed {
                let _ = self.discard();
            }
        }
    }

    fn verify_selected_name(path: &Path, expected_path: &Path, initial: CaptureFileState) -> Result<(), CaptureError> {
        let (probe, found) = open_capture_name_probe(path).map_err(|error| match error {
            RegularFileError::ReparsePoint => CaptureError::RedirectedPath,
            RegularFileError::NotRegular => CaptureError::NotRegularFile,
            RegularFileError::Io(error) => {
                let code = raw_error_code(&error);
                if code == ERROR_SHARING_VIOLATION.0 {
                    CaptureError::SharingViolation
                } else if code == ERROR_FILE_NOT_FOUND.0 || code == ERROR_PATH_NOT_FOUND.0 {
                    CaptureError::ConcurrentReplacement
                } else {
                    CaptureError::SourceIo(error)
                }
            }
        })?;
        let found_final = final_path(&probe).map_err(CaptureError::SourceIo)?;
        if !path_matches(&found_final, expected_path) {
            return Err(CaptureError::RedirectedPath);
        }
        if found.identity != initial.identity {
            return Err(CaptureError::ConcurrentReplacement);
        }
        if let Some(error) = classify_file_change(&initial, &state(found)) {
            return Err(error);
        }
        Ok(())
    }

    fn state(value: FileState) -> CaptureFileState {
        CaptureFileState {
            identity: value.identity,
            byte_len: value.byte_len,
            last_write_time: value.last_write_time,
        }
    }

    fn classify_source_open_error(error: RegularFileError) -> CaptureError {
        match error {
            RegularFileError::ReparsePoint => CaptureError::RedirectedPath,
            RegularFileError::NotRegular => CaptureError::NotRegularFile,
            RegularFileError::Io(error) if raw_error_code(&error) == ERROR_SHARING_VIOLATION.0 => CaptureError::WaitingForWriter,
            RegularFileError::Io(error) => CaptureError::SourceIo(error),
        }
    }

    fn classify_oplock_start_error(error: PendingError) -> CaptureError {
        match error {
            PendingError::IdentityChanged => CaptureError::ConcurrentReplacement,
            PendingError::ReparsePoint => CaptureError::RedirectedPath,
            PendingError::NotRegular => CaptureError::NotRegularFile,
            PendingError::SynchronousBreak { writable_section: true } => CaptureError::MappedWriteDetected,
            PendingError::SynchronousBreak { writable_section: false } => CaptureError::ProtectionBroken { code: 0 },
            PendingError::Code(code) if code == ERROR_SHARING_VIOLATION.0 || code == ERROR_OPLOCK_NOT_GRANTED.0 => {
                CaptureError::WaitingForWriter
            }
            PendingError::Code(code) if code == ERROR_FILE_NOT_FOUND.0 || code == ERROR_PATH_NOT_FOUND.0 => {
                CaptureError::ConcurrentReplacement
            }
            PendingError::Code(code) => CaptureError::ProtectionUnavailable { code },
        }
    }

    fn raw_error_code(error: &io::Error) -> u32 {
        error.raw_os_error().unwrap_or(0) as u32
    }

    fn windows_error_code(error: &windows::core::Error) -> u32 {
        (error.code().0 as u32) & crate::native_edit_safety::WIN32_ERROR_CODE_MASK
    }

    #[cfg(test)]
    pub(super) fn capture_with_checkpoint(
        request: CaptureRequest<'_>,
        mut checkpoint: impl FnMut(CaptureCheckpoint),
    ) -> Result<CapturedFile, CaptureError> {
        capture_protected_file(request, &mut checkpoint)
    }
}

fn capture_file_error(error: super::file_identity::RelativePathError) -> CaptureError {
    match error {
        super::file_identity::RelativePathError::WorkspaceNotAbsolute => CaptureError::WorkspaceNotAbsolute,
        super::file_identity::RelativePathError::Empty | super::file_identity::RelativePathError::NotOrdinary => {
            CaptureError::InvalidRelativePath
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{classify_file_change, CaptureError, CaptureFileState, CaptureLimits};
    use crate::native_edit_safety::file_identity::FileIdentity;
    #[cfg(not(windows))]
    use std::path::Path;

    fn file_state(byte_len: u64, timestamp: u32, identity: u8) -> CaptureFileState {
        CaptureFileState {
            identity: FileIdentity {
                volume_serial_number: 1,
                file_id: [identity; 16],
            },
            byte_len,
            last_write_time: (timestamp, 0),
        }
    }

    #[test]
    fn classifies_replacement_and_in_place_change_separately() {
        let before = file_state(10, 100, 1);
        assert!(matches!(
            classify_file_change(&before, &file_state(10, 100, 2)),
            Some(CaptureError::ConcurrentReplacement)
        ));
        assert!(matches!(
            classify_file_change(&before, &file_state(10, 101, 1)),
            Some(CaptureError::ConcurrentWrite)
        ));
        assert!(classify_file_change(&before, &file_state(10, 100, 1)).is_none());
    }

    #[test]
    fn rejects_unbounded_or_zero_chunk_limits() {
        let limits = CaptureLimits {
            chunk_bytes: 0,
            ..CaptureLimits::default()
        };
        assert!(matches!(super::validate_limits(limits), Err(CaptureError::InvalidLimits)));
    }

    #[cfg(not(windows))]
    #[test]
    fn non_windows_capture_reports_unsupported() {
        assert!(matches!(
            super::capture_protected_file(super::CaptureRequest {
                private_workspace: Path::new("/workspace"),
                selected_relative_path: Path::new("file"),
                staging_directory_relative_path: Path::new("staging"),
                staging_basename: None,
                limits: CaptureLimits::default(),
            }),
            Err(CaptureError::UnsupportedPlatform)
        ));
    }

    #[test]
    fn removes_read_only_private_file_and_accepts_a_missing_file() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("snapshot");
        std::fs::write(&path, b"snapshot").unwrap();
        let mut permissions = std::fs::metadata(&path).unwrap().permissions();
        permissions.set_readonly(true);
        std::fs::set_permissions(&path, permissions).unwrap();

        super::remove_immutable_file(&path).unwrap();
        assert!(!path.exists());
        super::remove_immutable_file(&path).unwrap();
    }

    #[cfg(windows)]
    mod native {
        use super::super::{
            remove_immutable_file, rename_snapshot_write_through, windows_impl::capture_with_checkpoint, CaptureCheckpoint, CaptureError,
            CaptureLimits, CaptureRequest,
        };
        use sha2::{Digest, Sha256};
        use std::fs::{self, OpenOptions};
        use std::io::{Seek, SeekFrom, Write};
        use std::os::windows::fs::OpenOptionsExt;
        use std::path::Path;
        use std::sync::mpsc;
        use std::thread;
        use std::time::Duration;
        use windows::Win32::Storage::FileSystem::{FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE};

        fn request<'a>(workspace: &'a tempfile::TempDir, chunk_bytes: usize) -> CaptureRequest<'a> {
            CaptureRequest {
                private_workspace: workspace.path(),
                selected_relative_path: Path::new("selected/document.bin"),
                staging_directory_relative_path: Path::new("snapshots"),
                staging_basename: None,
                limits: CaptureLimits {
                    chunk_bytes,
                    max_bytes: 1024 * 1024,
                    max_duration: Duration::from_secs(10),
                },
            }
        }

        fn workspace() -> tempfile::TempDir {
            let workspace = tempfile::tempdir().unwrap();
            fs::create_dir_all(workspace.path().join("selected")).unwrap();
            fs::create_dir_all(workspace.path().join("snapshots")).unwrap();
            workspace
        }

        #[test]
        fn captures_empty_files() {
            let workspace = workspace();
            fs::write(workspace.path().join("selected/document.bin"), []).unwrap();
            let capture = super::super::capture_protected_file(request(&workspace, 1024)).unwrap();
            assert_eq!(capture.byte_len, 0);
            assert_eq!(capture.sha256, <[u8; 32]>::from(Sha256::digest([])));
            assert!(fs::metadata(&capture.staging_path).unwrap().permissions().readonly());
            remove_immutable_file(&capture.staging_path).unwrap();
        }

        #[test]
        fn rejects_a_file_that_grew_past_the_reservation_before_staging() {
            let workspace = workspace();
            let mut request = request(&workspace, 1024);
            request.limits.max_bytes = 4;
            fs::write(workspace.path().join("selected/document.bin"), b"larger").unwrap();

            assert!(matches!(
                super::super::capture_protected_file(request),
                Err(CaptureError::FileTooLarge { byte_len: 6, limit: 4 })
            ));
            assert!(fs::read_dir(workspace.path().join("snapshots")).unwrap().next().is_none());
        }

        #[test]
        fn denies_in_place_write_while_writer_is_mid_save() {
            let workspace = workspace();
            let path = workspace.path().join("selected/document.bin");
            fs::write(&path, b"old bytes").unwrap();
            let mut writer = OpenOptions::new()
                .write(true)
                .share_mode(FILE_SHARE_READ.0 | FILE_SHARE_WRITE.0)
                .open(&path)
                .unwrap();
            writer.write_all(b"partial").unwrap();
            let result = super::super::capture_protected_file(request(&workspace, 1024));
            assert!(matches!(result, Err(CaptureError::WaitingForWriter)));
            writer.seek(SeekFrom::Start(0)).unwrap();
            writer.write_all(b"complete").unwrap();
        }

        #[test]
        fn discards_capture_when_name_is_replaced_mid_read() {
            let workspace = workspace();
            let path = workspace.path().join("selected/document.bin");
            fs::write(&path, [1_u8; 4096]).unwrap();
            let new_path = path.with_extension("replacement");
            fs::write(&new_path, [2_u8; 4096]).unwrap();
            let (start_tx, start_rx) = mpsc::channel();
            let (attempted_tx, attempted_rx) = mpsc::channel();
            let replacement = thread::spawn(move || {
                start_rx.recv_timeout(Duration::from_secs(2)).unwrap();
                attempted_tx.send(()).unwrap();
                fs::rename(&path, path.with_extension("old")).unwrap();
                fs::rename(new_path, &path).unwrap();
            });
            let result = capture_with_checkpoint(request(&workspace, 32), |checkpoint| {
                if checkpoint == CaptureCheckpoint::AfterChunk(32) {
                    start_tx.send(()).unwrap();
                    attempted_rx.recv_timeout(Duration::from_secs(2)).unwrap();
                }
                thread::sleep(Duration::from_millis(1));
            });
            replacement.join().unwrap();
            assert!(matches!(
                result,
                Err(CaptureError::ProtectionBroken { .. }) | Err(CaptureError::ConcurrentReplacement)
            ));
            assert!(!fs::read_dir(workspace.path().join("snapshots")).unwrap().any(|entry| entry.is_ok()));
        }

        #[test]
        fn captures_and_publishes_immutable_bytes_while_another_reader_is_open() {
            let workspace = workspace();
            let path = workspace.path().join("selected/document.bin");
            let expected = b"one complete immutable version";
            fs::write(&path, expected).unwrap();
            let _reader = OpenOptions::new()
                .read(true)
                .share_mode(FILE_SHARE_READ.0 | FILE_SHARE_DELETE.0)
                .open(&path)
                .unwrap();
            let capture = super::super::capture_protected_file(request(&workspace, 4)).unwrap();
            assert_eq!(capture.byte_len, expected.len() as u64);
            assert_eq!(capture.sha256, <[u8; 32]>::from(Sha256::digest(expected)));
            assert!(fs::metadata(&capture.staging_path).unwrap().permissions().readonly());
            assert!(OpenOptions::new().write(true).open(&capture.staging_path).is_err());

            let destination = workspace.path().join("snapshots/published");
            fs::write(&destination, b"existing").unwrap();
            assert!(rename_snapshot_write_through(&capture.staging_path, &destination).is_err());
            assert_eq!(fs::read(&destination).unwrap(), b"existing");
            fs::remove_file(&destination).unwrap();

            rename_snapshot_write_through(&capture.staging_path, &destination).unwrap();
            assert!(!capture.staging_path.exists());
            assert_eq!(fs::read(&destination).unwrap(), expected);
            assert!(fs::metadata(&destination).unwrap().permissions().readonly());
            remove_immutable_file(&destination).unwrap();
        }

        #[test]
        fn failed_cleanup_keeps_the_snapshot_read_only_until_retry() {
            let workspace = workspace();
            fs::write(workspace.path().join("selected/document.bin"), b"snapshot").unwrap();
            let capture = super::super::capture_protected_file(request(&workspace, 4)).unwrap();
            let reader = OpenOptions::new()
                .read(true)
                .share_mode(FILE_SHARE_READ.0)
                .open(&capture.staging_path)
                .unwrap();
            assert!(remove_immutable_file(&capture.staging_path).is_err());
            assert!(fs::metadata(&capture.staging_path).unwrap().permissions().readonly());

            drop(reader);
            remove_immutable_file(&capture.staging_path).unwrap();
            assert!(!capture.staging_path.exists());
        }

        #[test]
        #[ignore = "physical editor test: requires Windows Office/LibreOffice/PDF/image editor interaction"]
        fn physical_editor_releases_handle_without_another_save() {
            let workspace = std::env::var_os("SAMBEE_PHYSICAL_WORKSPACE")
                .expect("set SAMBEE_PHYSICAL_WORKSPACE to an explicit private Windows workspace");
            let capture = super::super::capture_protected_file(CaptureRequest {
                private_workspace: Path::new(&workspace),
                selected_relative_path: Path::new("working/document"),
                staging_directory_relative_path: Path::new("snapshots"),
                staging_basename: None,
                limits: CaptureLimits::default(),
            });
            assert!(
                matches!(capture, Err(CaptureError::WaitingForWriter) | Ok(_)),
                "physical test expects either a blocked capture while the editor holds a writer or a complete capture"
            );
        }
    }
}
