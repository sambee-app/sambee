//! Shared limits, requests, and records for reading the notes of a folder.

use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

use super::directory_index::validate_directory_path;
use super::timestamp::UtcTimestamp;

const CONTRACT: &str = include_str!("../../../../shared/note-scan/contract.json");
const VERSION: u8 = 1;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Limits {
    pub entries: usize,
    pub notes: usize,
    pub read_notes: usize,
    pub note_bytes: u64,
    pub list_batch_files: usize,
    pub named_folders: usize,
    pub concurrent_requests: usize,
    pub update_seconds: u64,
    // The browser checks this limit. A note of the maximum size always fits.
    #[serde(rename = "stream_record_bytes")]
    _stream_record_bytes: usize,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Contract {
    version: u8,
    pub vault_folder: String,
    note_extension: String,
    pub limits: Limits,
}

pub(super) fn contract() -> &'static Contract {
    static CONTRACT_DATA: OnceLock<Contract> = OnceLock::new();
    let contract = CONTRACT_DATA.get_or_init(|| serde_json::from_str(CONTRACT).expect("Embedded note scan contract must be valid"));
    assert_eq!(contract.version, VERSION, "Unsupported note scan contract version");
    contract
}

pub(super) fn is_note(path: &str) -> bool {
    path.to_lowercase().ends_with(&contract().note_extension)
}

/// `path` is a note or a base. The scope is the vault around it, or its folder.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ListRequest {
    version: u8,
    pub path: String,
    pub require_vault: bool,
}

impl ListRequest {
    pub(super) fn validate(&self) -> Result<(), &'static str> {
        validate_version(self.version)?;
        validate_path(&self.path)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ReadRequest {
    version: u8,
    pub paths: Vec<String>,
}

impl ReadRequest {
    pub(super) fn validate(&self) -> Result<(), &'static str> {
        validate_version(self.version)?;
        if self.paths.is_empty() || self.paths.len() > contract().limits.read_notes {
            return Err("The number of notes in the request is not valid. Update Sambee and try again.");
        }
        for path in &self.paths {
            validate_path(path)?;
            let folder = path.rsplit_once('/').map_or("", |(folder, _)| folder);
            if !is_note(path) || folder.split('/').any(|component| component.starts_with('.')) {
                return Err("Only Markdown files outside hidden folders can be read as notes.");
            }
        }
        let distinct: std::collections::HashSet<_> = self.paths.iter().collect();
        if distinct.len() != self.paths.len() {
            return Err("Each note can be in a request only one time.");
        }
        Ok(())
    }
}

fn validate_version(version: u8) -> Result<(), &'static str> {
    if version == VERSION {
        Ok(())
    } else {
        Err("This version of the request is not supported. Update Sambee Companion and try again.")
    }
}

fn validate_path(path: &str) -> Result<(), &'static str> {
    if path.is_empty() || validate_directory_path(path).is_err() {
        return Err("The path of a file is not valid. Open the folder again and retry.");
    }
    Ok(())
}

/// The facts that decide if a note changed. A listing and a read give equal values for an unchanged file.
#[derive(Serialize)]
pub(super) struct Facts {
    pub size: Option<u64>,
    pub created_at: Option<UtcTimestamp>,
    pub modified_at: Option<UtcTimestamp>,
}

#[derive(Serialize)]
pub(super) struct ListedFile {
    pub path: String,
    #[serde(flatten)]
    pub facts: Facts,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum EndReason {
    Complete,
    Partial,
    NoVault,
    EntryLimit,
    NoteLimit,
    TimeLimit,
    AccessDenied,
    NotFound,
    AccessLost,
    SourceFailure,
    #[cfg_attr(any(target_os = "linux", windows), allow(dead_code))]
    PlatformUnsupported,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum NoteError {
    NotFound,
    AccessDenied,
    TooLarge,
    NotUtf8,
    Unreadable,
}

/// Folders that the listing could not read. Only the first names are sent, together with the full number.
#[derive(Default, Serialize)]
pub(super) struct SkippedFolders {
    pub denied_folders: Vec<String>,
    pub denied_folder_count: usize,
    pub failed_folders: Vec<String>,
    pub failed_folder_count: usize,
    pub unsafe_name_count: usize,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(super) enum Record {
    Waiting,
    Scope {
        version: u8,
        path: String,
        vault: bool,
    },
    Files {
        files: Vec<ListedFile>,
    },
    Note {
        path: String,
        text: String,
        #[serde(flatten)]
        facts: Facts,
    },
    NoteError {
        path: String,
        error: NoteError,
        #[serde(flatten)]
        facts: Option<Facts>,
    },
    End {
        reason: EndReason,
        path: Option<String>,
        #[serde(flatten)]
        skipped: Option<SkippedFolders>,
    },
}

impl Record {
    pub(super) fn scope(path: String, vault: bool) -> Self {
        Self::Scope {
            version: VERSION,
            path,
            vault,
        }
    }

    pub(super) fn end(reason: EndReason) -> Self {
        Self::End {
            reason,
            path: None,
            skipped: None,
        }
    }
}
