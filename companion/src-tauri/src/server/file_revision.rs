//! Identifies the version of a file, so that a save does not overwrite the changes of another program.

use std::fs::Metadata;
use std::io::{ErrorKind, Write};
use std::path::Path;

use super::timestamp::UtcTimestamp;

pub const FILE_REVISION_HEADER: &str = "x-sambee-file-revision";

/// Combines the modified time and the size. Clients only compare the result, and must not parse it.
pub fn file_revision(metadata: &Metadata) -> Option<String> {
    let modified = UtcTimestamp::from_system_time(metadata.modified().ok()?)?;
    Some(format!(
        "{}-{}",
        modified.as_offset_datetime().unix_timestamp_nanos(),
        metadata.len()
    ))
}

#[derive(Debug, PartialEq)]
pub enum WriteOutcome {
    Written,
    /// Another program changed the file. Nothing was written.
    Changed,
}

/// Replaces the content if the file still has the expected revision. A missing file is created.
pub fn write_if_unchanged(path: &Path, data: &[u8], expected: &str) -> std::io::Result<WriteOutcome> {
    let mut file = match std::fs::OpenOptions::new().write(true).open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            std::fs::write(path, data)?;
            return Ok(WriteOutcome::Written);
        }
        Err(error) => return Err(error),
    };
    if file_revision(&file.metadata()?).as_deref() != Some(expected) {
        return Ok(WriteOutcome::Changed);
    }
    file.write_all(data)?;
    file.set_len(data.len() as u64)?;
    Ok(WriteOutcome::Written)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime};

    #[test]
    fn writes_only_if_no_other_program_changed_the_file() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("note.md");
        let revision = || file_revision(&std::fs::metadata(&path).unwrap()).unwrap();
        let write = |data: &[u8], expected: &str| write_if_unchanged(&path, data, expected).unwrap();

        std::fs::write(&path, "a long first version").unwrap();
        assert_eq!(write(b"short", &revision()), WriteOutcome::Written);
        assert_eq!(std::fs::read(&path).unwrap(), b"short");

        // An older time is a change, too. This occurs after a restore from a backup.
        let loaded = revision();
        let file = std::fs::File::options().write(true).open(&path).unwrap();
        file.set_modified(SystemTime::now() - Duration::from_secs(3600)).unwrap();
        drop(file);
        assert_eq!(write(b"mine", &loaded), WriteOutcome::Changed);
        assert_eq!(std::fs::read(&path).unwrap(), b"short");

        std::fs::remove_file(&path).unwrap();
        assert_eq!(write(b"again", &loaded), WriteOutcome::Written);
        assert_eq!(std::fs::read(&path).unwrap(), b"again");
    }
}
