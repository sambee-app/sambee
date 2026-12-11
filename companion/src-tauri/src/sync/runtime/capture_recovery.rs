//! Recover a durable snapshot owned by an interrupted capture journal.

use super::{AutomaticRuntimeError, MAX_CAPTURE_BYTES, MAX_FILES_PER_RECONCILE};
use crate::sync::automatic::{AutomaticStorageArea, AutomaticStorageLayout, ContentDigest, SnapshotRecord, TargetSession};
use std::io::ErrorKind;
use std::path::Path;

pub(super) fn recover_pending_snapshot(
    layout: &AutomaticStorageLayout,
    session: &TargetSession,
) -> Result<Option<SnapshotRecord>, AutomaticRuntimeError> {
    let Some(pending) = session.pending_capture.as_ref() else {
        return Ok(None);
    };
    let Some(expected_bytes) = pending.expected_bytes else {
        return Ok(None);
    };
    let prefix = pending.sealed_prefix()?;
    let directory = layout.validate_private_path(
        AutomaticStorageArea::Snapshots,
        &layout.target_snapshot_directory(&session.identity)?,
    )?;
    let entries = match std::fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let mut matching = None;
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
        let record = SnapshotRecord::from_protected_capture(pending, ContentDigest::parse(format!("sha256:{digest}"))?, expected_bytes)?;
        if record.relative_filename != name {
            return Err(AutomaticRuntimeError::Rejected(
                "The interrupted capture's snapshot name is not canonical.".into(),
            ));
        }
        matching = Some(record);
    }

    if let Some(record) = &matching {
        let path = layout.snapshot_path(&session.identity, record)?;
        let (digest, size) = sealed_file_digest(&path, expected_bytes.min(MAX_CAPTURE_BYTES))?;
        if size != expected_bytes || digest != record.content_digest {
            return Err(AutomaticRuntimeError::Rejected(
                "The interrupted capture's snapshot did not pass integrity verification.".into(),
            ));
        }
    }
    Ok(matching)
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

#[cfg(windows)]
pub(super) fn reclaim_redundant_scratch(
    layout: &AutomaticStorageLayout,
    session: &TargetSession,
    working_path: Option<&Path>,
) -> Result<(), AutomaticRuntimeError> {
    use crate::native_edit_safety::file_identity::windows::inspect_regular_file;
    use crate::native_edit_safety::safe_removal::{remove_confirmed_file, RemovalExpectation};
    use crate::sync::automatic::{digest_open_file_bounded, WorkingCopyLocation};
    use std::io::Read;

    let Some(pending) = session.pending_capture.as_ref() else {
        return Ok(());
    };
    let Some(expected_bytes) = pending.expected_bytes else {
        return Ok(());
    };
    let basename = pending.staging_basename()?;
    let partial = layout.partial_path(&session.identity, &basename)?;
    let (mut scratch, initial) = match open_protected_file(&partial) {
        Ok(opened) => opened,
        Err(AutomaticRuntimeError::Io(error)) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    let Some(working_path) = working_path.filter(|_| matches!(session.working_copy_location, WorkingCopyLocation::Managed)) else {
        log::info!(
            "Kept the unconfirmed scratch file for target {} without a verified working copy",
            session.identity.stable_hash()
        );
        return Ok(());
    };
    let (mut working, original) = open_protected_file(working_path)?;
    if initial.byte_len > expected_bytes.min(MAX_CAPTURE_BYTES) || initial.byte_len > original.byte_len {
        log::info!(
            "Kept the unconfirmed scratch file for target {}; its length could not be reconciled",
            session.identity.stable_hash()
        );
        return Ok(());
    }
    let (scratch_digest, size) = digest_open_file_bounded(&mut scratch, &partial, initial.byte_len)?;
    let working_prefix = digest_open_file_bounded(&mut (&mut working).take(size), working_path, size)?;
    if size != initial.byte_len
        || working_prefix != (scratch_digest.clone(), size)
        || !inspect_regular_file(&working).is_ok_and(|state| state == original)
        || !inspect_regular_file(&scratch).is_ok_and(|state| state == initial)
    {
        log::info!(
            "Kept the unconfirmed scratch file for target {}; its bytes could not be confirmed as redundant",
            session.identity.stable_hash()
        );
        return Ok(());
    }
    let mut sha256 = [0; 32];
    hex::decode_to_slice(scratch_digest.as_str().trim_start_matches("sha256:"), &mut sha256)
        .map_err(|_| crate::sync::automatic::AutomaticSyncError::Invariant("invalid verified capture digest"))?;
    drop(scratch);
    // Keep the duplicate source protected while deleting only the same, verified scratch file.
    remove_confirmed_file(
        &layout.target_partial_directory(&session.identity)?,
        Path::new(&basename),
        RemovalExpectation::new(initial.identity, sha256, size),
    )?;
    Ok(())
}

#[cfg(all(test, not(windows)))]
fn sealed_file_digest(path: &Path, limit: u64) -> Result<(ContentDigest, u64), AutomaticRuntimeError> {
    Ok(crate::sync::automatic::digest_file_bounded(path, limit)?)
}
