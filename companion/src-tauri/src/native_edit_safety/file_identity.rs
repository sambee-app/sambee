use std::path::{Component, Path, PathBuf};

pub(crate) const MAX_NATIVE_PATH_UNITS: usize = 32 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct FileIdentity {
    pub volume_serial_number: u64,
    pub file_id: [u8; 16],
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct FileState {
    pub(crate) identity: FileIdentity,
    pub(crate) byte_len: u64,
    pub(crate) last_write_time: (u32, u32),
}

pub(crate) fn resolve_relative_path(root: &Path, relative: &Path) -> Result<PathBuf, RelativePathError> {
    if !root.is_absolute() {
        return Err(RelativePathError::WorkspaceNotAbsolute);
    }
    if relative.as_os_str().is_empty() {
        return Err(RelativePathError::Empty);
    }

    for component in relative.components() {
        match component {
            Component::Normal(name) if !name.is_empty() && is_ordinary_component(name) => {}
            Component::Normal(_) | Component::ParentDir | Component::CurDir | Component::RootDir | Component::Prefix(_) => {
                return Err(RelativePathError::NotOrdinary);
            }
        }
    }

    Ok(root.join(relative))
}

fn is_ordinary_component(name: &std::ffi::OsStr) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        !name.encode_wide().any(|unit| unit == 0 || unit == b':' as u16)
    }
    #[cfg(not(windows))]
    {
        !name.is_empty()
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum RelativePathError {
    WorkspaceNotAbsolute,
    Empty,
    NotOrdinary,
}

#[cfg(windows)]
pub(crate) mod windows {
    use super::{FileIdentity, FileState, MAX_NATIVE_PATH_UNITS};
    use std::fs::{File, OpenOptions};
    use std::io;
    use std::mem::size_of;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use std::path::{Path, PathBuf};
    use windows::Win32::Foundation::{GENERIC_READ, HANDLE};
    use windows::Win32::Globalization::{CompareStringOrdinal, CSTR_EQUAL};
    use windows::Win32::Storage::FileSystem::{
        FileAttributeTagInfo, FileIdInfo, GetFileInformationByHandle, GetFileInformationByHandleEx, GetFinalPathNameByHandleW,
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_TAG_INFO,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_ID_INFO, FILE_INFO_BY_HANDLE_CLASS, FILE_NAME_NORMALIZED,
        FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_MODE, FILE_SHARE_READ, GETFINALPATHNAMEBYHANDLE_FLAGS, VOLUME_NAME_DOS,
    };

    pub(crate) const CAPTURE_SHARE_MODE: FILE_SHARE_MODE = FILE_SHARE_MODE(FILE_SHARE_READ.0 | FILE_SHARE_DELETE.0);
    pub(crate) const PROBE_SHARE_MODE: FILE_SHARE_MODE = FILE_SHARE_MODE(FILE_SHARE_READ.0 | FILE_SHARE_DELETE.0);
    pub(crate) const DELETE_GUARD_SHARE_MODE: FILE_SHARE_MODE = FILE_SHARE_MODE(0);

    #[derive(Debug)]
    pub(crate) enum RegularFileError {
        Io(io::Error),
        NotRegular,
        ReparsePoint,
    }

    impl From<io::Error> for RegularFileError {
        fn from(value: io::Error) -> Self {
            Self::Io(value)
        }
    }

    pub(crate) fn open_regular_file(path: &Path, access: u32, share_mode: FILE_SHARE_MODE) -> Result<(File, FileState), RegularFileError> {
        let file = OpenOptions::new()
            .access_mode(access)
            .share_mode(share_mode.0)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
            .open(path)?;
        let state = inspect_regular_file(&file)?;
        Ok((file, state))
    }

    pub(crate) fn open_read_only_capture(path: &Path) -> Result<(File, FileState), RegularFileError> {
        open_regular_file(path, GENERIC_READ.0, CAPTURE_SHARE_MODE)
    }

    pub(crate) fn open_probe(path: &Path) -> Result<(File, FileState), RegularFileError> {
        open_regular_file(path, GENERIC_READ.0 | FILE_READ_ATTRIBUTES.0, PROBE_SHARE_MODE)
    }

    pub(crate) fn open_directory(path: &Path, share_mode: FILE_SHARE_MODE) -> io::Result<File> {
        let file = OpenOptions::new()
            .access_mode(GENERIC_READ.0)
            .share_mode(share_mode.0)
            .custom_flags((FILE_FLAG_BACKUP_SEMANTICS.0) | FILE_FLAG_OPEN_REPARSE_POINT.0)
            .open(path)?;
        let attributes = attributes(&file)?;
        if attributes.FileAttributes & FILE_ATTRIBUTE_DIRECTORY.0 == 0 {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "the path is not a directory"));
        }
        if attributes.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "the directory is a reparse point"));
        }
        Ok(file)
    }

    pub(crate) fn inspect_regular_file(file: &File) -> Result<FileState, RegularFileError> {
        let information = by_handle_information(file).map_err(RegularFileError::Io)?;
        if information.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
            return Err(RegularFileError::ReparsePoint);
        }
        if information.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY.0 != 0 {
            return Err(RegularFileError::NotRegular);
        }

        let identity = file_identity(file).unwrap_or_else(|_| FileIdentity {
            volume_serial_number: u64::from(information.dwVolumeSerialNumber),
            file_id: legacy_file_id(&information),
        });
        let byte_len = (u64::from(information.nFileSizeHigh) << 32) | u64::from(information.nFileSizeLow);
        Ok(FileState {
            identity,
            byte_len,
            last_write_time: (
                information.ftLastWriteTime.dwLowDateTime,
                information.ftLastWriteTime.dwHighDateTime,
            ),
        })
    }

    pub(crate) fn final_path(file: &File) -> io::Result<PathBuf> {
        let mut buffer = vec![0_u16; MAX_NATIVE_PATH_UNITS];
        let length = unsafe {
            GetFinalPathNameByHandleW(
                HANDLE(file.as_raw_handle()),
                &mut buffer,
                GETFINALPATHNAMEBYHANDLE_FLAGS(VOLUME_NAME_DOS.0 | FILE_NAME_NORMALIZED.0),
            )
        } as usize;
        if length == 0 {
            return Err(io::Error::last_os_error());
        }
        if length >= buffer.len() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "the final Windows path exceeds the supported limit",
            ));
        }
        buffer.truncate(length);
        String::from_utf16(&buffer)
            .map(PathBuf::from)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "the final Windows path is not valid Unicode"))
    }

    pub(crate) fn path_matches(actual: &Path, expected: &Path) -> bool {
        let actual: Vec<_> = actual.as_os_str().encode_wide().collect();
        let expected: Vec<_> = expected.as_os_str().encode_wide().collect();
        unsafe { CompareStringOrdinal(&actual, &expected, true) == CSTR_EQUAL }
    }

    pub(crate) fn expected_resolved_path(workspace: &Path, relative: &Path) -> io::Result<PathBuf> {
        let share = FILE_SHARE_MODE(FILE_SHARE_READ.0 | FILE_SHARE_DELETE.0 | 0x0000_0002);
        let root = open_directory(workspace, share)?;
        let mut root_path = final_path(&root)?;
        if root_path.as_os_str().encode_wide().next().is_none() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "the Windows workspace has an empty final path",
            ));
        }
        for component in relative.components() {
            if let std::path::Component::Normal(name) = component {
                root_path.push(name);
            } else {
                return Err(io::Error::new(io::ErrorKind::InvalidInput, "the relative path is not ordinary"));
            }
        }
        Ok(root_path)
    }

    fn attributes(file: &File) -> io::Result<FILE_ATTRIBUTE_TAG_INFO> {
        let mut output = FILE_ATTRIBUTE_TAG_INFO::default();
        query_file_information(file, FileAttributeTagInfo, &mut output)?;
        Ok(output)
    }

    fn by_handle_information(file: &File) -> io::Result<BY_HANDLE_FILE_INFORMATION> {
        let mut output = BY_HANDLE_FILE_INFORMATION::default();
        unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut output) }?;
        Ok(output)
    }

    fn file_identity(file: &File) -> io::Result<FileIdentity> {
        let mut output = FILE_ID_INFO::default();
        query_file_information(file, FileIdInfo, &mut output)?;
        Ok(FileIdentity {
            volume_serial_number: output.VolumeSerialNumber,
            file_id: output.FileId.Identifier,
        })
    }

    fn legacy_file_id(information: &BY_HANDLE_FILE_INFORMATION) -> [u8; 16] {
        let mut output = [0; 16];
        output[..8].copy_from_slice(&((u64::from(information.nFileIndexHigh) << 32) | u64::from(information.nFileIndexLow)).to_le_bytes());
        output
    }

    fn query_file_information<T>(file: &File, class: FILE_INFO_BY_HANDLE_CLASS, output: &mut T) -> io::Result<()> {
        unsafe {
            GetFileInformationByHandleEx(
                HANDLE(file.as_raw_handle()),
                class,
                std::ptr::from_mut(output).cast(),
                size_of::<T>() as u32,
            )
        }?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::resolve_relative_path;
    use std::path::{Path, PathBuf};

    #[test]
    fn resolves_only_an_ordinary_relative_name() {
        assert_eq!(
            resolve_relative_path(Path::new("/private/workspace"), Path::new("target/document.docx")).unwrap(),
            PathBuf::from("/private/workspace/target/document.docx")
        );
        assert_eq!(
            resolve_relative_path(Path::new("workspace"), Path::new("file")).err(),
            Some(super::RelativePathError::WorkspaceNotAbsolute)
        );
        assert_eq!(
            resolve_relative_path(Path::new("/workspace"), Path::new("../file")).err(),
            Some(super::RelativePathError::NotOrdinary)
        );
        assert_eq!(
            resolve_relative_path(Path::new("/workspace"), Path::new("")).err(),
            Some(super::RelativePathError::Empty)
        );
    }

    #[cfg(windows)]
    #[test]
    fn rejects_windows_alternate_data_stream_names() {
        assert_eq!(
            resolve_relative_path(Path::new(r"C:\workspace"), Path::new(r"file.txt:stream")).err(),
            Some(super::RelativePathError::NotOrdinary)
        );
    }
}
