//! Recover a durable snapshot owned by an interrupted capture journal.

use super::{AutomaticRuntimeError, MAX_CAPTURE_BYTES, MAX_FILES_PER_RECONCILE};
use crate::native_edit_safety::protected_capture::remove_immutable_file;
use crate::sync::automatic::{AutomaticStorageArea, AutomaticStorageLayout, ContentDigest, SnapshotRecord, TargetSession};
use std::io::ErrorKind;
use std::path::Path;

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum PendingCaptureRecovery {
    Recovered(SnapshotRecord),
    Aborted { retained_unverified: bool },
}

pub(super) fn recover_pending_snapshot(
    layout: &AutomaticStorageLayout,
    session: &TargetSession,
) -> Result<PendingCaptureRecovery, AutomaticRuntimeError> {
    let Some(pending) = session.pending_capture.as_ref() else {
        return Ok(PendingCaptureRecovery::Aborted {
            retained_unverified: false,
        });
    };
    let Some(expected_bytes) = pending.expected_bytes else {
        return Ok(PendingCaptureRecovery::Aborted {
            retained_unverified: false,
        });
    };
    let prefix = pending.sealed_prefix()?;
    let directory = layout.validate_private_path(
        AutomaticStorageArea::Snapshots,
        &layout.target_snapshot_directory(&session.identity)?,
    )?;
    let mut matching = None;
    match std::fs::read_dir(&directory) {
        Ok(entries) => {
            for (index, entry) in entries.enumerate() {
                if index >= MAX_FILES_PER_RECONCILE {
                    return Err(AutomaticRuntimeError::Rejected(
                        "The capture's snapshot directory exceeds the recovery limit.".into(),
                    ));
                }
                let name = entry?.file_name();
                let Some(name) = name.to_str() else { continue };
                let Some(digest) = name.strip_prefix(&prefix) else { continue };
                if matching.is_some() {
                    return Err(AutomaticRuntimeError::Rejected(
                        "More than one snapshot matches the interrupted capture.".into(),
                    ));
                }
                let digest = digest
                    .strip_suffix(".snapshot")
                    .ok_or_else(|| AutomaticRuntimeError::Rejected("The interrupted capture's snapshot name is invalid.".into()))?;
                let record =
                    SnapshotRecord::from_protected_capture(pending, ContentDigest::parse(format!("sha256:{digest}"))?, expected_bytes)?;
                if record.relative_filename != name {
                    return Err(AutomaticRuntimeError::Rejected(
                        "The interrupted capture's snapshot name is not canonical.".into(),
                    ));
                }
                matching = Some(record);
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }

    if let Some(record) = matching {
        let path = layout.snapshot_path(&session.identity, &record)?;
        let (digest, size) = sealed_file_digest(&path, expected_bytes.min(MAX_CAPTURE_BYTES))?;
        if size != expected_bytes || digest != record.content_digest {
            return Err(AutomaticRuntimeError::Rejected(
                "The interrupted capture's snapshot did not pass integrity verification.".into(),
            ));
        }
        return Ok(PendingCaptureRecovery::Recovered(record));
    }

    let basename = pending.staging_basename()?;
    let partial_path = layout.partial_path(&session.identity, &basename)?;
    match inspect_partial_capture(&partial_path, expected_bytes.min(MAX_CAPTURE_BYTES))? {
        PartialInspection::NotFound => Ok(PendingCaptureRecovery::Aborted {
            retained_unverified: false,
        }),
        PartialInspection::ReadOnly { byte_len, digest } => {
            if byte_len != expected_bytes {
                return Err(AutomaticRuntimeError::Rejected(
                    "The sealed partial capture size does not match the journaled byte length.".into(),
                ));
            }
            let record = SnapshotRecord::from_protected_capture(pending, digest, expected_bytes)?;
            layout.ensure_target_directories(&session.identity)?;
            let destination = layout.snapshot_path(&session.identity, &record)?;
            promote_file_without_overwrite(&partial_path, &destination)?;
            Ok(PendingCaptureRecovery::Recovered(record))
        }
        PartialInspection::Writable { byte_len } if byte_len != expected_bytes || expected_bytes == 0 => {
            // Incomplete or empty writable partial never passed oplock.finish_capture().
            let validated = layout.validate_private_path(AutomaticStorageArea::Partials, &partial_path)?;
            let metadata = std::fs::symlink_metadata(&validated)?;
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                return Err(AutomaticRuntimeError::Rejected(
                    "The interrupted partial capture is not a safe regular file.".into(),
                ));
            }
            remove_immutable_file(&validated)?;
            Ok(PendingCaptureRecovery::Aborted {
                retained_unverified: false,
            })
        }
        PartialInspection::Writable { .. } => {
            // Ambiguous writable full-size partial: durably retain as *.unverified
            // before pending_capture is cleared, and never queue it for upload.
            let unverified_name = basename
                .strip_suffix(".partial")
                .map(|stem| format!("{stem}.unverified"))
                .ok_or_else(|| AutomaticRuntimeError::Rejected("The partial capture filename is invalid.".into()))?;
            let unverified_path = layout.partial_path(&session.identity, &unverified_name)?;
            promote_file_without_overwrite(&partial_path, &unverified_path)?;
            Ok(PendingCaptureRecovery::Aborted {
                retained_unverified: true,
            })
        }
    }
}

enum PartialInspection {
    NotFound,
    ReadOnly { byte_len: u64, digest: ContentDigest },
    Writable { byte_len: u64 },
}

fn promote_file_without_overwrite(source: &Path, destination: &Path) -> Result<(), AutomaticRuntimeError> {
    #[cfg(windows)]
    {
        crate::native_edit_safety::protected_capture::rename_snapshot_write_through(source, destination)?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        if destination.try_exists()? {
            return Err(std::io::Error::new(ErrorKind::AlreadyExists, "destination already exists").into());
        }
        std::fs::rename(source, destination)?;
        Ok(())
    }
}

#[cfg(windows)]
fn open_protected_file(path: &Path) -> Result<(std::fs::File, crate::native_edit_safety::file_identity::FileState), AutomaticRuntimeError> {
    use crate::native_edit_safety::file_identity::windows::{
        expected_resolved_path, final_path, open_regular_file, path_matches, RegularFileError, DELETE_GUARD_SHARE_MODE,
    };
    use windows::Win32::Storage::FileSystem::FILE_GENERIC_READ;

    let invalid = || AutomaticRuntimeError::Rejected("The interrupted capture is not one protected snapshot at its managed path.".into());
    let parent = path.parent().ok_or_else(invalid)?;
    let relative = Path::new(path.file_name().ok_or_else(invalid)?);
    let expected = expected_resolved_path(parent, relative)?;
    let (file, initial) = open_regular_file(path, FILE_GENERIC_READ.0, DELETE_GUARD_SHARE_MODE).map_err(|error| match error {
        RegularFileError::Io(error) => AutomaticRuntimeError::Io(error),
        _ => invalid(),
    })?;
    if !path_matches(&final_path(&file)?, &expected) {
        return Err(invalid());
    }
    Ok((file, initial))
}

#[cfg(windows)]
fn inspect_partial_capture(path: &Path, limit: u64) -> Result<PartialInspection, AutomaticRuntimeError> {
    use crate::native_edit_safety::file_identity::windows::{attributes, inspect_regular_file};
    use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_READONLY;

    let (mut file, initial) = match open_protected_file(path) {
        Ok(opened) => opened,
        Err(AutomaticRuntimeError::Io(error)) if error.kind() == ErrorKind::NotFound => return Ok(PartialInspection::NotFound),
        Err(error) => return Err(error),
    };
    let is_read_only = attributes(&file)?.FileAttributes & FILE_ATTRIBUTE_READONLY.0 != 0;
    if !is_read_only {
        return Ok(PartialInspection::Writable {
            byte_len: initial.byte_len,
        });
    }
    if initial.byte_len > limit {
        return Err(AutomaticRuntimeError::Rejected(
            "The sealed partial capture exceeds the expected byte length.".into(),
        ));
    }
    let (digest, byte_len) = crate::sync::automatic::digest_open_file_bounded(&mut file, path, limit)?;
    if !inspect_regular_file(&file).is_ok_and(|state| state == initial) || byte_len != initial.byte_len {
        return Err(AutomaticRuntimeError::Rejected(
            "The sealed partial capture changed during verification.".into(),
        ));
    }
    Ok(PartialInspection::ReadOnly { byte_len, digest })
}

#[cfg(windows)]
fn sealed_file_digest(path: &Path, limit: u64) -> Result<(ContentDigest, u64), AutomaticRuntimeError> {
    use crate::native_edit_safety::file_identity::windows::{attributes, inspect_regular_file};
    use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_READONLY;

    let (mut file, initial) = open_protected_file(path)?;
    if attributes(&file)?.FileAttributes & FILE_ATTRIBUTE_READONLY.0 == 0 {
        return Err(AutomaticRuntimeError::Rejected(
            "The interrupted capture was not sealed as a read-only snapshot.".into(),
        ));
    }
    let result = crate::sync::automatic::digest_open_file_bounded(&mut file, path, limit)?;
    if !inspect_regular_file(&file).is_ok_and(|state| state == initial) {
        return Err(AutomaticRuntimeError::Rejected(
            "The protected snapshot changed during verification.".into(),
        ));
    }
    Ok(result)
}

#[cfg(all(test, not(windows)))]
fn inspect_partial_capture(path: &Path, limit: u64) -> Result<PartialInspection, AutomaticRuntimeError> {
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(PartialInspection::NotFound),
        Err(error) => return Err(error.into()),
    };
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(AutomaticRuntimeError::Rejected(
            "The interrupted partial capture is not a regular file.".into(),
        ));
    }
    if !metadata.permissions().readonly() {
        return Ok(PartialInspection::Writable { byte_len: metadata.len() });
    }
    if metadata.len() > limit {
        return Err(AutomaticRuntimeError::Rejected(
            "The sealed partial capture exceeds the expected byte length.".into(),
        ));
    }
    let (digest, byte_len) = crate::sync::automatic::digest_file_bounded(path, limit)?;
    Ok(PartialInspection::ReadOnly { byte_len, digest })
}

#[cfg(all(test, not(windows)))]
fn sealed_file_digest(path: &Path, limit: u64) -> Result<(ContentDigest, u64), AutomaticRuntimeError> {
    Ok(crate::sync::automatic::digest_file_bounded(path, limit)?)
}
