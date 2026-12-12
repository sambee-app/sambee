use std::path::Path;
use thiserror::Error;

pub const MAX_RESTART_MANAGER_PATHS: usize = 64;

/// A bounded Restart Manager query result that exposes only an app display name.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UsingApplication {
    display_name: String,
}

impl UsingApplication {
    pub fn display_name(&self) -> &str {
        &self.display_name
    }
}

#[derive(Debug, Error)]
pub enum RestartManagerError {
    #[cfg_attr(windows, allow(dead_code))]
    #[error("Restart Manager lookup is unavailable on this platform")]
    UnsupportedPlatform,
    #[error("at least one working path is required")]
    EmptyBatch,
    #[error("the working-path batch exceeds the supported limit of {limit}")]
    BatchTooLarge { limit: usize },
    #[error("one working path is not absolute")]
    RelativePath,
    #[error("one working path contains an unsupported null character")]
    InvalidPath,
    #[error("Restart Manager could not start a query session (error {code})")]
    SessionStart { code: u32 },
    #[error("Restart Manager could not register the working paths (error {code})")]
    ResourceRegistration { code: u32 },
    #[error("Restart Manager could not query using applications (error {code})")]
    Query { code: u32 },
    #[error("Restart Manager returned too many process records")]
    TooManyProcesses,
    #[error("Restart Manager returned an invalid application name")]
    InvalidApplicationName,
    #[error("Restart Manager could not close the query session (error {code})")]
    SessionEnd { code: u32 },
}

/// Queries Windows Restart Manager without stopping or restarting anything.
pub fn query_using_applications(paths: &[impl AsRef<Path>]) -> Result<Vec<UsingApplication>, RestartManagerError> {
    #[cfg(windows)]
    {
        windows_impl::query_using_applications(paths)
    }
    #[cfg(not(windows))]
    {
        let _ = paths;
        Err(RestartManagerError::UnsupportedPlatform)
    }
}

pub(crate) fn validate_batch_length(length: usize) -> Result<(), RestartManagerError> {
    if length == 0 {
        return Err(RestartManagerError::EmptyBatch);
    }
    if length > MAX_RESTART_MANAGER_PATHS {
        return Err(RestartManagerError::BatchTooLarge {
            limit: MAX_RESTART_MANAGER_PATHS,
        });
    }
    Ok(())
}

#[cfg(windows)]
mod windows_impl {
    use super::{RestartManagerError, UsingApplication};
    use std::collections::BTreeSet;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{ERROR_MORE_DATA, ERROR_SUCCESS};
    use windows::Win32::System::RestartManager::{
        RmEndSession, RmGetList, RmRegisterResources, RmStartSession, CCH_RM_MAX_APP_NAME, CCH_RM_SESSION_KEY, RM_PROCESS_INFO,
    };

    const MAX_RESTART_MANAGER_PROCESSES: usize = 512;
    const MAX_LIST_ATTEMPTS: usize = 4;

    struct Session {
        handle: u32,
        ended: bool,
    }

    impl Session {
        fn start() -> Result<Self, RestartManagerError> {
            let mut key = [0_u16; CCH_RM_SESSION_KEY as usize + 1];
            let mut handle = 0;
            let status = unsafe { RmStartSession(&mut handle, Some(0), PWSTR(key.as_mut_ptr())) };
            if status != ERROR_SUCCESS {
                return Err(RestartManagerError::SessionStart { code: status.0 });
            }
            Ok(Self { handle, ended: false })
        }

        fn end(mut self) -> Result<(), RestartManagerError> {
            self.finish()
        }

        fn finish(&mut self) -> Result<(), RestartManagerError> {
            if self.ended {
                return Ok(());
            }
            let status = unsafe { RmEndSession(self.handle) };
            if status != ERROR_SUCCESS {
                return Err(RestartManagerError::SessionEnd { code: status.0 });
            }
            self.ended = true;
            Ok(())
        }
    }

    impl Drop for Session {
        fn drop(&mut self) {
            let _ = self.finish();
        }
    }

    pub(super) fn query_using_applications(paths: &[impl AsRef<Path>]) -> Result<Vec<UsingApplication>, RestartManagerError> {
        let paths = validate_paths(paths)?;
        let session = Session::start()?;
        let path_pointers: Vec<_> = paths.iter().map(|value| PCWSTR(value.as_ptr())).collect();
        let status = unsafe { RmRegisterResources(session.handle, Some(&path_pointers), None, None) };
        if status != ERROR_SUCCESS {
            return Err(RestartManagerError::ResourceRegistration { code: status.0 });
        }

        let process_info = query_process_info(session.handle)?;
        let mut names = BTreeSet::new();
        for process in process_info {
            let name = terminated_utf16(&process.strAppName)?;
            if !name.is_empty() {
                names.insert(name);
            }
        }
        let applications = names.into_iter().map(|display_name| UsingApplication { display_name }).collect();
        session.end()?;
        Ok(applications)
    }

    fn validate_paths(paths: &[impl AsRef<Path>]) -> Result<Vec<Vec<u16>>, RestartManagerError> {
        super::validate_batch_length(paths.len())?;

        paths
            .iter()
            .map(|path| {
                let path = path.as_ref();
                if !path.is_absolute() {
                    return Err(RestartManagerError::RelativePath);
                }
                let mut value: Vec<_> = path.as_os_str().encode_wide().collect();
                if value.contains(&0) {
                    return Err(RestartManagerError::InvalidPath);
                }
                value.push(0);
                Ok(value)
            })
            .collect()
    }

    fn query_process_info(session: u32) -> Result<Vec<RM_PROCESS_INFO>, RestartManagerError> {
        let mut needed = 0;
        let mut count = 0;
        let mut reboot_reasons = 0;
        let status = unsafe { RmGetList(session, &mut needed, &mut count, None, &mut reboot_reasons) };
        if status == ERROR_SUCCESS && needed == 0 {
            return Ok(Vec::new());
        }
        if status != ERROR_SUCCESS && status != ERROR_MORE_DATA {
            return Err(RestartManagerError::Query { code: status.0 });
        }
        if needed as usize > MAX_RESTART_MANAGER_PROCESSES {
            return Err(RestartManagerError::TooManyProcesses);
        }

        for _ in 0..MAX_LIST_ATTEMPTS {
            let capacity = needed as usize;
            let mut process_info = vec![RM_PROCESS_INFO::default(); capacity.max(1)];
            count = capacity as u32;
            let status = unsafe {
                RmGetList(
                    session,
                    &mut needed,
                    &mut count,
                    Some(process_info.as_mut_ptr()),
                    &mut reboot_reasons,
                )
            };
            match status {
                ERROR_SUCCESS => {
                    process_info.truncate(count as usize);
                    return Ok(process_info);
                }
                ERROR_MORE_DATA => {
                    if needed as usize > MAX_RESTART_MANAGER_PROCESSES {
                        return Err(RestartManagerError::TooManyProcesses);
                    }
                }
                value => return Err(RestartManagerError::Query { code: value.0 }),
            }
        }
        Err(RestartManagerError::Query { code: ERROR_MORE_DATA.0 })
    }

    fn terminated_utf16(value: &[u16; CCH_RM_MAX_APP_NAME as usize + 1]) -> Result<String, RestartManagerError> {
        let end = value.iter().position(|unit| *unit == 0).unwrap_or(value.len());
        String::from_utf16(&value[..end]).map_err(|_| RestartManagerError::InvalidApplicationName)
    }
}

#[cfg(test)]
mod tests {
    use super::{query_using_applications, validate_batch_length, RestartManagerError};
    use std::path::PathBuf;

    #[test]
    fn restart_manager_batches_have_an_explicit_bound() {
        assert!(matches!(validate_batch_length(0), Err(RestartManagerError::EmptyBatch)));
        assert!(matches!(
            validate_batch_length(super::MAX_RESTART_MANAGER_PATHS + 1),
            Err(RestartManagerError::BatchTooLarge { .. })
        ));
        assert!(validate_batch_length(super::MAX_RESTART_MANAGER_PATHS).is_ok());
    }

    #[cfg(not(windows))]
    #[test]
    fn non_windows_never_reports_a_fake_empty_result() {
        assert!(matches!(
            query_using_applications(&[PathBuf::from("/private/document.docx")]),
            Err(RestartManagerError::UnsupportedPlatform)
        ));
    }

    #[cfg(windows)]
    #[test]
    fn restart_manager_path_batches_are_bounded() {
        let paths = vec![PathBuf::from(r"C:\private\file.docx"); super::MAX_RESTART_MANAGER_PATHS + 1];
        assert!(matches!(
            query_using_applications(&paths),
            Err(RestartManagerError::BatchTooLarge { .. })
        ));
    }
}
