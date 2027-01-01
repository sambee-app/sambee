//! Lists the files of a vault or folder, and reads the text of notes, for paired sites.
//!
//! The browser parses the notes. Companion sends only file facts and text. A result that is not complete always says so.

use std::cell::Cell;
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap};
use axum::response::Response;
use axum::Json;
use tokio::sync::mpsc;

use super::directory_index::IndexError;
use super::directory_traversal::{source_error, NativeIo, NativeParent, NativeRoot, TraversalIssue};
use super::errors::ApiError;
use super::filesystem_search_contract::{FolderDepth, ItemType, MAX_SAFE_JSON_INTEGER};
use super::filesystem_search_matching::NameMatcher;
use super::filesystem_search_physical::{search_physical, PhysicalSearchEvent, PhysicalSearchOptions};
use super::note_scan_admission::NoteScanAdmission;
use super::note_scan_contract::{
    contract, is_note, EndReason, Facts, ListRequest, ListedFile, NoteError, ReadRequest, Record, SkippedFolders,
};
use super::record_stream::RecordReader;
use super::timestamp::UtcTimestamp;
use super::{auth, drives, AppState};

const QUEUED_RECORDS: usize = 4;
const ADMISSION_POLL_INTERVAL: Duration = Duration::from_millis(100);
const PENDING_DIRECTORY_BYTES: usize = 1024;

#[derive(Clone)]
pub(super) struct NoteScanState {
    pairing: Arc<super::pairing::PairingState>,
    admission: NoteScanAdmission,
}

impl axum::extract::FromRef<Arc<AppState>> for NoteScanState {
    fn from_ref(state: &Arc<AppState>) -> Self {
        Self {
            pairing: state.pairing.clone(),
            admission: state.note_scan_admission.clone(),
        }
    }
}

/// Stops the worker when the client closes the response.
struct StopGuard(Arc<AtomicBool>);

impl Drop for StopGuard {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Release);
    }
}

/// Sends records until the client leaves, the site loses its pairing, or the time is over.
struct Output {
    sender: mpsc::Sender<Vec<u8>>,
    cancelled: Arc<AtomicBool>,
    pairing: Arc<super::pairing::PairingState>,
    origin: String,
    deadline: Instant,
    stopped: Cell<Option<EndReason>>,
}

impl Output {
    fn stop(&self, reason: EndReason) -> IndexError {
        self.stopped.set(Some(reason));
        IndexError::Interrupted
    }

    fn check(&self) -> Result<(), IndexError> {
        if self.cancelled.load(Ordering::Acquire) {
            Err(IndexError::Interrupted)
        } else if Instant::now() >= self.deadline {
            Err(self.stop(EndReason::TimeLimit))
        } else if !self.pairing.is_origin_paired(&self.origin) {
            Err(self.stop(EndReason::AccessLost))
        } else {
            Ok(())
        }
    }

    fn send(&self, record: &Record) -> Result<(), IndexError> {
        self.check()?;
        self.send_unchecked(record)
    }

    fn send_unchecked(&self, record: &Record) -> Result<(), IndexError> {
        let line = encode(record).map_err(|_| IndexError::Invalid("A note record could not be written."))?;
        self.sender.blocking_send(line).map_err(|_| IndexError::Interrupted)
    }
}

fn encode(record: &Record) -> Result<Vec<u8>, serde_json::Error> {
    let mut bytes = serde_json::to_vec(record)?;
    bytes.push(b'\n');
    Ok(bytes)
}

/// The reason for one file or folder, or `None` if the complete drive failed.
fn error_code(error: IndexError) -> Option<NoteError> {
    if let IndexError::Io(error) = &error {
        if matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) {
            return Some(NoteError::NotFound);
        }
    }
    match source_error(error) {
        IndexError::SourceItem(code) if code == TraversalIssue::AccessDenied.code() => Some(NoteError::AccessDenied),
        IndexError::SourceItem(_) => Some(NoteError::Unreadable),
        _ => None,
    }
}

fn end_with_path(reason: EndReason, path: &str) -> Record {
    Record::End {
        reason,
        path: Some(path.to_owned()),
        skipped: None,
    }
}

fn parent_folder(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(folder, _)| folder)
}

/// Finds the folder that denies access, so that the message can name it.
fn inaccessible_parent<'path>(source: &NativeRoot, folder: &'path str) -> &'path str {
    let ends = std::iter::once(0).chain(folder.match_indices('/').map(|(position, _)| position));
    ends.map(|end| &folder[..end])
        .find(|parent| source.open_parent_for_scan(parent).is_err())
        .unwrap_or(folder)
}

fn is_vault(source: &NativeRoot, folder: &str) -> bool {
    let marker = if folder.is_empty() {
        contract().vault_folder.clone()
    } else {
        format!("{folder}/{}", contract().vault_folder)
    };
    match source.open_parent_for_scan(&marker) {
        Ok(_) => true,
        // The folder exists, but Companion cannot list it.
        Err(error) => error_code(error) == Some(NoteError::AccessDenied),
    }
}

/// Returns the vault around the file, or its folder, or the record that ends the request.
fn find_scope(source: &NativeRoot, request: &ListRequest) -> Result<(String, bool), Option<Record>> {
    let folder = parent_folder(&request.path);
    if let Err(error) = source.open_parent_for_scan(folder) {
        return Err(error_code(error).and_then(|code| match code {
            NoteError::AccessDenied => Some(end_with_path(EndReason::AccessDenied, inaccessible_parent(source, folder))),
            NoteError::NotFound => Some(end_with_path(EndReason::NotFound, folder)),
            _ => None,
        }));
    }
    let mut candidate = folder;
    loop {
        if is_vault(source, candidate) {
            return Ok((candidate.to_owned(), true));
        }
        if candidate.is_empty() {
            break;
        }
        candidate = parent_folder(candidate);
    }
    if request.require_vault {
        Err(Some(Record::end(EndReason::NoVault)))
    } else {
        Ok((folder.to_owned(), false))
    }
}

fn known_size(size: u64) -> Option<u64> {
    Some(size).filter(|value| *value <= MAX_SAFE_JSON_INTEGER)
}

fn list(source: &NativeRoot, request: &ListRequest, output: &Output) -> Result<Record, IndexError> {
    let limits = &contract().limits;
    let (scope, vault) = match find_scope(source, request) {
        Ok(scope) => scope,
        Err(end) => return Ok(end.unwrap_or_else(|| Record::end(EndReason::SourceFailure))),
    };
    output.send(&Record::scope(scope.clone(), vault))?;
    let mut files = Vec::new();
    let mut skipped = SkippedFolders::default();
    let mut entries = 0;
    let mut notes = 0;
    let mut limit = None;
    let matcher = NameMatcher::new("*", false).map_err(IndexError::Invalid)?;
    let options = PhysicalSearchOptions {
        root: &scope,
        folder_depth: FolderDepth::Recursive,
        item_type: ItemType::All,
        search_archives: false,
        matcher: &matcher,
        skip_dot_directories: true,
        maximum_pending_bytes: limits.entries * PENDING_DIRECTORY_BYTES,
    };
    let result = search_physical(
        source,
        &options,
        || output.check(),
        |event| {
            match event {
                PhysicalSearchEvent::Directory { .. } => entries += 1,
                PhysicalSearchEvent::File { path, metadata } => {
                    entries += 1;
                    notes += usize::from(is_note(&path));
                    if entries <= limits.entries && notes <= limits.notes {
                        files.push(ListedFile {
                            path,
                            facts: Facts {
                                size: known_size(metadata.size),
                                created_at: metadata
                                    .created
                                    .and_then(|(seconds, part)| UtcTimestamp::from_unix_parts(seconds, part)),
                                modified_at: UtcTimestamp::from_unix_parts(metadata.modified_seconds, metadata.modified_nanoseconds),
                            },
                        });
                    }
                }
                PhysicalSearchEvent::Issue { path, issue } => {
                    let (names, count) = match issue {
                        TraversalIssue::AccessDenied => (&mut skipped.denied_folders, &mut skipped.denied_folder_count),
                        TraversalIssue::ScanFailed => (&mut skipped.failed_folders, &mut skipped.failed_folder_count),
                        _ => {
                            skipped.unsafe_name_count += 1;
                            return Ok(());
                        }
                    };
                    *count += 1;
                    if names.len() < limits.named_folders {
                        names.push(path);
                    }
                }
                PhysicalSearchEvent::Archive { .. } | PhysicalSearchEvent::ScannedDirectory => {}
            }
            if entries > limits.entries {
                limit = Some(EndReason::EntryLimit);
            } else if notes > limits.notes {
                limit = Some(EndReason::NoteLimit);
            }
            if limit.is_some() {
                return Err(IndexError::Interrupted);
            }
            if files.len() >= limits.list_batch_files {
                output.send(&Record::Files {
                    files: std::mem::take(&mut files),
                })?;
            }
            Ok(())
        },
    );
    if limit.is_none() {
        match &result {
            Ok(summary) if summary.queue_limit_reached => limit = Some(EndReason::EntryLimit),
            Ok(_) => {}
            Err(IndexError::Interrupted) => return Err(IndexError::Interrupted),
            Err(_) => {
                let Err(error) = result else {
                    unreachable!("The result is an error")
                };
                return match error_code(error) {
                    Some(NoteError::AccessDenied) => Ok(end_with_path(EndReason::AccessDenied, &scope)),
                    Some(NoteError::NotFound) => Ok(end_with_path(EndReason::NotFound, &scope)),
                    _ => Ok(Record::end(EndReason::SourceFailure)),
                };
            }
        }
    }
    if !files.is_empty() {
        output.send(&Record::Files { files })?;
    }
    // A folder without access is a stable result. After another error, files can be missing by accident.
    let reason = limit.unwrap_or(if skipped.failed_folder_count > 0 {
        EndReason::Partial
    } else {
        EndReason::Complete
    });
    Ok(Record::End {
        reason,
        path: Some(scope),
        skipped: Some(skipped),
    })
}

fn facts_of(metadata: &std::fs::Metadata) -> Facts {
    Facts {
        size: known_size(metadata.len()),
        created_at: metadata.created().ok().and_then(UtcTimestamp::from_system_time),
        modified_at: metadata.modified().ok().and_then(UtcTimestamp::from_system_time),
    }
}

fn read_text(parent: &NativeParent<'_>, path: &str) -> Result<Record, IndexError> {
    let maximum = contract().limits.note_bytes;
    let mut file = parent.open_search_file(path.rsplit('/').next().unwrap_or_default())?;
    // Take the facts first. If the note changes during the read, the next update finds it.
    let facts = facts_of(&file.metadata().map_err(IndexError::Io)?);
    let mut data = Vec::new();
    Read::by_ref(&mut file)
        .take(maximum + 1)
        .read_to_end(&mut data)
        .map_err(IndexError::Io)?;
    let path = path.to_owned();
    let refused = |error, facts| Record::NoteError {
        path: path.clone(),
        error,
        facts: Some(facts),
    };
    if data.len() as u64 > maximum {
        return Ok(refused(NoteError::TooLarge, facts));
    }
    Ok(match String::from_utf8(data) {
        Ok(text) => Record::Note { path, text, facts },
        Err(_) => refused(NoteError::NotUtf8, facts),
    })
}

fn read_note(parent: &NativeParent<'_>, path: String) -> Result<Record, IndexError> {
    read_text(parent, &path).or_else(|error| match error_code(error) {
        Some(error) => Ok(Record::NoteError { path, error, facts: None }),
        None => Err(IndexError::Invalid("The drive stopped during a read. Reconnect it and try again.")),
    })
}

fn read(source: &NativeRoot, request: ReadRequest, output: &Output) -> Result<Record, IndexError> {
    let mut paths = request.paths;
    // Notes in the same folder share the open parent folder.
    paths.sort_by(|left, right| parent_folder(left).cmp(parent_folder(right)));
    let mut paths = paths.into_iter().peekable();
    while let Some(first) = paths.next() {
        output.check()?;
        let folder = parent_folder(&first).to_owned();
        let mut group = vec![first];
        while let Some(path) = paths.next_if(|path| parent_folder(path) == folder) {
            group.push(path);
        }
        match source.open_parent_for_scan(&folder) {
            Ok(parent) => {
                for path in group {
                    output.check()?;
                    output.send(&read_note(&parent, path)?)?;
                }
            }
            Err(error) => {
                let Some(error) = error_code(error) else {
                    return Ok(Record::end(EndReason::SourceFailure));
                };
                for path in group {
                    output.send(&Record::NoteError { path, error, facts: None })?;
                }
            }
        }
    }
    Ok(Record::end(EndReason::Complete))
}

enum Work {
    List(ListRequest),
    Read(ReadRequest),
}

fn run(base: &std::path::Path, work: Work, output: &Output) {
    // The request can wait a long time for its place, so check the pairing before the first access to the drive.
    let end = output
        .check()
        .and_then(|()| NativeRoot::open_with_io(base, Arc::new(NativeIo::default())))
        .and_then(|source| match work {
            Work::List(request) => list(&source, &request, output),
            Work::Read(request) => read(&source, request, output),
        })
        // The last record can name a folder, so it also needs the pairing.
        .and_then(|end| output.check().map(|()| end));
    let end = match (end, output.stopped.get()) {
        (_, Some(reason)) => Record::end(reason),
        (Ok(end), None) => end,
        // The client closed the response.
        (Err(IndexError::Interrupted), None) => return,
        (Err(error), None) => {
            log::warn!("Reading notes failed: {error}");
            Record::end(EndReason::SourceFailure)
        }
    };
    let _ = output.send_unchecked(&end);
}

async fn start(state: NoteScanState, drive: String, headers: HeaderMap, work: Work) -> Result<Response, ApiError> {
    let origin = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .and_then(auth::normalize_browser_origin)
        .ok_or_else(|| ApiError::Forbidden("A paired site is required. Pair the site and try again.".into()))?;
    let (sender, receiver) = mpsc::channel(QUEUED_RECORDS);
    let cancelled = Arc::new(AtomicBool::new(false));
    let reader = RecordReader::new(receiver, StopGuard(cancelled.clone()));
    if !cfg!(any(target_os = "linux", windows)) {
        // macOS has no safe traversal of folders.
        tokio::spawn(async move { send_directly(&sender, &Record::end(EndReason::PlatformUnsupported)).await });
        return reader.response();
    }
    let unavailable = || ApiError::NotFoundWithCode {
        message: "The drive is unavailable. Reconnect it and try again.".into(),
        code: "drive_unavailable",
    };
    let base = drives::resolve_drive_path(&drive).ok_or_else(unavailable)?;
    let base = tokio::fs::canonicalize(base).await.map_err(|_| unavailable())?;
    let ticket = state.admission.enter(&origin, &drive);
    tokio::spawn(async move {
        let mut lease = ticket.try_start();
        if lease.is_none() && !send_directly(&sender, &Record::Waiting).await {
            return;
        }
        while lease.is_none() {
            tokio::time::sleep(ADMISSION_POLL_INTERVAL).await;
            if cancelled.load(Ordering::Acquire) {
                return;
            }
            lease = ticket.try_start();
        }
        let output = Output {
            sender,
            cancelled,
            pairing: state.pairing,
            origin,
            deadline: Instant::now() + Duration::from_secs(contract().limits.update_seconds),
            stopped: Cell::new(None),
        };
        tokio::task::spawn_blocking(move || {
            let _lease = lease;
            run(&base, work, &output);
        });
    });
    reader.response()
}

async fn send_directly(sender: &mpsc::Sender<Vec<u8>>, record: &Record) -> bool {
    match encode(record) {
        Ok(line) => sender.send(line).await.is_ok(),
        Err(error) => {
            log::error!("A note record could not be written: {error}");
            false
        }
    }
}

fn accept<Request>(
    body: Result<Json<Request>, JsonRejection>,
    validate: impl FnOnce(&Request) -> Result<(), &'static str>,
) -> Result<Request, ApiError> {
    let Json(request) = body.map_err(|error| ApiError::UnprocessableContent(error.body_text()))?;
    validate(&request).map_err(|message| ApiError::UnprocessableContent(message.to_owned()))?;
    Ok(request)
}

/// Finds the vault or folder of a file, and streams the facts of all files in it.
pub(super) async fn list_notes(
    State(state): State<NoteScanState>,
    Path(drive): Path<String>,
    headers: HeaderMap,
    body: Result<Json<ListRequest>, JsonRejection>,
) -> Result<Response, ApiError> {
    let request = accept(body, ListRequest::validate)?;
    start(state, drive, headers, Work::List(request)).await
}

/// Streams the text and the facts of the notes that the browser names.
pub(super) async fn read_notes(
    State(state): State<NoteScanState>,
    Path(drive): Path<String>,
    headers: HeaderMap,
    body: Result<Json<ReadRequest>, JsonRejection>,
) -> Result<Response, ApiError> {
    let request = accept(body, ReadRequest::validate)?;
    start(state, drive, headers, Work::Read(request)).await
}

#[cfg(all(test, any(target_os = "linux", windows)))]
mod tests {
    use super::*;
    use axum::body::{to_bytes, Body};
    use axum::http::{Request, StatusCode};
    use axum::Router;
    use serde_json::{json, Value};
    use tower::ServiceExt;

    const FIXTURES: &str = include_str!("../../../../shared/note-scan/fixtures.json");
    const SITE: &str = "https://site";

    struct Fixture {
        temporary: tempfile::TempDir,
        drive: String,
        router: Router,
        pairing: Arc<super::super::pairing::PairingState>,
    }

    fn fixtures() -> Value {
        serde_json::from_str(FIXTURES).unwrap()
    }

    fn fixture() -> Fixture {
        let temporary = tempfile::tempdir_in(std::env::current_dir().unwrap()).unwrap();
        for (path, text) in fixtures()["tree"].as_object().unwrap() {
            let file = temporary.path().join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text.as_str().unwrap()).unwrap();
        }
        let drive = format!("notes-{}", uuid::Uuid::new_v4());
        drives::register_test_drive_path(drive.clone(), temporary.path().to_owned());
        let pairing = Arc::new(super::super::pairing::PairingState::new());
        pairing.set_test_authority(Some(SITE));
        let router = super::super::note_scan_routes().with_state(NoteScanState {
            pairing: pairing.clone(),
            admission: NoteScanAdmission::default(),
        });
        Fixture {
            temporary,
            drive,
            router,
            pairing,
        }
    }

    impl Fixture {
        async fn post(&self, route: &str, body: &Value) -> Response {
            let request = Request::post(format!("/api/browse/{}/{route}/v1", self.drive))
                .header(header::ORIGIN, SITE)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(body.to_string()))
                .unwrap();
            self.router.clone().oneshot(request).await.unwrap()
        }

        async fn records(&self, route: &str, body: &Value) -> Vec<Value> {
            let response = self.post(route, body).await;
            assert_eq!(response.status(), StatusCode::OK);
            let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
            let lines = body.split(|byte| *byte == b'\n').filter(|line| !line.is_empty());
            lines.map(|line| serde_json::from_slice(line).unwrap()).collect()
        }

        async fn list(&self) -> Vec<Value> {
            let body = json!({"version": 1, "path": "Team/Vault/Start.md", "require_vault": true});
            self.records("note-list", &body).await
        }

        fn path(&self, path: &str) -> std::path::PathBuf {
            self.temporary.path().join(path)
        }
    }

    fn listed_files(records: &[Value]) -> Vec<Value> {
        let batches = records.iter().filter(|record| record["type"] == "files");
        let mut files: Vec<_> = batches.flat_map(|record| record["files"].as_array().unwrap().clone()).collect();
        files.sort_by_key(|file| file["path"].as_str().unwrap().to_owned());
        files
    }

    #[tokio::test]
    async fn list_follows_the_shared_fixtures() {
        let fixture = fixture();
        for case in fixtures()["lists"].as_array().unwrap() {
            let records = fixture.records("note-list", &case["request"]).await;
            let scope = records.iter().find(|record| record["type"] == "scope");
            let scope = scope.map_or(Value::Null, |scope| json!({"path": scope["path"], "vault": scope["vault"]}));
            assert_eq!(scope, case["scope"], "{}", case["name"]);
            let paths: Vec<_> = listed_files(&records).into_iter().map(|file| file["path"].clone()).collect();
            let mut expected = case["files"].as_array().unwrap().clone();
            expected.sort_by_key(|path| path.as_str().unwrap().to_owned());
            assert_eq!(paths, expected, "{}", case["name"]);
            assert_eq!(records.last().unwrap()["reason"], case["reason"], "{}", case["name"]);
        }
    }

    #[tokio::test]
    async fn read_follows_the_shared_fixtures_and_reports_the_facts_of_the_list() {
        let fixture = fixture();
        let shared = fixtures();
        let mut records = fixture.records("note-read", &shared["read"]["request"]).await;
        assert_eq!(records.pop().unwrap()["reason"], "complete");
        let expected = shared["read"]["notes"].as_object().unwrap();
        assert_eq!(records.len(), expected.len());
        let mut files = Vec::new();
        for case in shared["lists"].as_array().unwrap() {
            files.extend(listed_files(&fixture.records("note-list", &case["request"]).await));
        }
        for record in records {
            let note = &expected[record["path"].as_str().unwrap()];
            assert_eq!(record.get("text"), note.get("text"));
            assert_eq!(record.get("error"), note.get("error"));
            if note.get("text").is_some() {
                let listed = files.iter().find(|file| file["path"] == record["path"]).unwrap();
                for fact in ["size", "created_at", "modified_at"] {
                    assert_eq!(record[fact], listed[fact], "{fact} of {}", record["path"]);
                }
            }
        }
    }

    #[tokio::test]
    async fn requests_with_unsafe_paths_are_refused() {
        let fixture = fixture();
        for path in fixtures()["invalid_list_paths"].as_array().unwrap() {
            let body = json!({"version": 1, "path": path, "require_vault": true});
            assert_eq!(
                fixture.post("note-list", &body).await.status(),
                StatusCode::UNPROCESSABLE_ENTITY,
                "{path}"
            );
        }
        for path in fixtures()["invalid_read_paths"].as_array().unwrap() {
            let body = json!({"version": 1, "paths": [path]});
            assert_eq!(
                fixture.post("note-read", &body).await.status(),
                StatusCode::UNPROCESSABLE_ENTITY,
                "{path}"
            );
        }
    }

    #[tokio::test]
    async fn read_reports_large_and_binary_notes_without_stopping() {
        let fixture = fixture();
        std::fs::write(
            fixture.path("Team/Vault/Start.md"),
            vec![b'x'; contract().limits.note_bytes as usize + 1],
        )
        .unwrap();
        std::fs::write(fixture.path("Team/Vault/UPPER.MD"), b"\xff\xfe").unwrap();
        let body = json!({"version": 1, "paths": ["Team/Vault/Start.md", "Team/Vault/UPPER.MD", "Team/Vault/empty.md"]});
        let records = fixture.records("note-read", &body).await;
        assert_eq!(records[0]["error"], "too_large");
        assert_eq!(records[0]["size"], contract().limits.note_bytes + 1);
        assert_eq!(records[1]["error"], "not_utf8");
        assert_eq!(records[2]["text"], "");
    }

    #[tokio::test]
    async fn a_second_request_waits_and_a_closed_one_frees_its_place() {
        let fixture = fixture();
        let state = NoteScanAdmission::default();
        let router = super::super::note_scan_routes().with_state(NoteScanState {
            pairing: fixture.pairing.clone(),
            admission: state.clone(),
        });
        let fixture = Fixture { router, ..fixture };
        let ticket = state.enter(SITE, &fixture.drive);
        let lease = ticket.try_start().unwrap();
        let (records, ()) = tokio::join!(fixture.list(), async {
            tokio::time::sleep(ADMISSION_POLL_INTERVAL * 2).await;
            drop(lease);
        });
        let types: Vec<_> = records.iter().map(|record| record["type"].as_str().unwrap()).collect();
        assert_eq!(types, ["waiting", "scope", "files", "end"]);
    }

    #[tokio::test]
    async fn a_site_without_pairing_gets_no_data() {
        let fixture = fixture();
        let router = super::super::note_scan_routes().with_state(NoteScanState {
            pairing: Arc::new(super::super::pairing::PairingState::new()),
            admission: NoteScanAdmission::default(),
        });
        let fixture = Fixture { router, ..fixture };
        #[cfg(target_os = "linux")]
        let closed = {
            use std::os::unix::fs::PermissionsExt;
            let closed = fixture.path("Team/Vault/Notes");
            std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(0o000)).unwrap();
            closed
        };
        let list = |path: &str| ("note-list", json!({"version": 1, "path": path, "require_vault": true}));
        let requests = [
            list("Team/Vault/Start.md"),
            list("Team/Missing/Note.md"),
            list("Team/Vault/Notes/deep/Note.md"),
            list("Team/Plain/Note.md"),
            (
                "note-read",
                json!({"version": 1, "paths": ["Team/Vault/Start.md", "Team/Missing/Note.md"]}),
            ),
        ];
        let mut results = Vec::new();
        for (route, body) in &requests {
            results.push((body, fixture.records(route, body).await));
        }
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(closed, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        // The answer does not show if the file exists.
        let refused = serde_json::to_value(Record::end(EndReason::AccessLost)).unwrap();
        for (body, records) in results {
            assert_eq!(records, std::slice::from_ref(&refused), "{body}");
        }
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn folders_without_access_are_named_and_links_are_not_followed() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let fixture = fixture();
        let closed = fixture.path("Team/Vault/Notes");
        symlink(fixture.path("outside.md"), fixture.path("Team/Vault/link.md")).unwrap();
        symlink(fixture.path("Team/Plain"), fixture.path("Team/Vault/linked")).unwrap();
        std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(0o000)).unwrap();
        if std::fs::read_dir(&closed).is_ok() {
            eprintln!("The administrator can read every folder. Run this test as another user.");
            return;
        }
        let records = fixture.list().await;
        let body = json!({"version": 1, "paths": ["Team/Vault/link.md", "Team/Vault/linked/Note.md", "Team/Vault/Notes/deep/Note.md"]});
        let read = fixture.records("note-read", &body).await;
        let parent = json!({"version": 1, "path": "Team/Vault/Notes/deep/Note.md", "require_vault": true});
        let denied_parent = fixture.records("note-list", &parent).await;
        std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(0o755)).unwrap();

        let end = records.last().unwrap();
        assert_eq!(
            (&end["reason"], &end["denied_folders"]),
            (&json!("complete"), &json!(["Team/Vault/Notes"]))
        );
        let paths: Vec<_> = listed_files(&records).into_iter().map(|file| file["path"].clone()).collect();
        assert_eq!(
            paths,
            [
                json!("Team/Vault/Start.md"),
                json!("Team/Vault/UPPER.MD"),
                json!("Team/Vault/empty.md")
            ]
        );
        assert!(read.iter().all(|record| record.get("text").is_none()));
        let end = denied_parent.last().unwrap();
        assert_eq!(
            (&end["reason"], &end["path"]),
            (&json!("access_denied"), &json!("Team/Vault/Notes"))
        );
    }
}
