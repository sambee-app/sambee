use std::fmt;
use thiserror::Error;

/// A decrypted value that is zeroed when it is dropped.
pub struct PlaintextBytes(Vec<u8>);

impl PlaintextBytes {
    pub fn as_bytes(&self) -> &[u8] {
        &self.0
    }
}

impl fmt::Debug for PlaintextBytes {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PlaintextBytes")
            .field("length", &self.0.len())
            .finish_non_exhaustive()
    }
}

impl AsRef<[u8]> for PlaintextBytes {
    fn as_ref(&self) -> &[u8] {
        self.as_bytes()
    }
}

impl Drop for PlaintextBytes {
    fn drop(&mut self) {
        self.0.fill(0);
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProtectedBytes(Vec<u8>);

impl ProtectedBytes {
    pub fn as_bytes(&self) -> &[u8] {
        &self.0
    }

    pub fn into_inner(self) -> Vec<u8> {
        self.0
    }
}

impl AsRef<[u8]> for ProtectedBytes {
    fn as_ref(&self) -> &[u8] {
        self.as_bytes()
    }
}

#[derive(Debug, Error)]
pub enum DpapiError {
    #[cfg_attr(windows, allow(dead_code))]
    #[error("current-user DPAPI is unavailable on this platform")]
    UnsupportedPlatform,
    #[error("the DPAPI input is empty")]
    EmptyInput,
    #[error("the DPAPI input is too large")]
    InputTooLarge,
    #[error("Windows could not protect the credential (error {code})")]
    ProtectFailed { code: u32 },
    #[error("Windows could not recover the credential (error {code})")]
    UnprotectFailed { code: u32 },
    #[error("Windows returned a protected credential that is too large")]
    OutputTooLarge,
}

/// Protects an opaque value for the current Windows user.
///
/// The operation never permits a DPAPI user interface.
pub fn protect_current_user(plaintext: &[u8]) -> Result<ProtectedBytes, DpapiError> {
    #[cfg(windows)]
    {
        windows_impl::transform(plaintext, true)
    }
    #[cfg(not(windows))]
    {
        let _ = plaintext;
        Err(DpapiError::UnsupportedPlatform)
    }
}

/// Decrypts a current-user DPAPI blob and returns a zero-on-drop value.
pub fn unprotect_current_user(protected: &[u8]) -> Result<PlaintextBytes, DpapiError> {
    #[cfg(windows)]
    {
        windows_impl::transform(protected, false).map(|bytes| PlaintextBytes(bytes.into_inner()))
    }
    #[cfg(not(windows))]
    {
        let _ = protected;
        Err(DpapiError::UnsupportedPlatform)
    }
}

#[cfg(windows)]
mod windows_impl {
    use super::{DpapiError, ProtectedBytes};
    use crate::native_edit_safety::WIN32_ERROR_CODE_MASK;
    use std::ptr;
    use std::slice;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB};

    struct OutputBlob(CRYPT_INTEGER_BLOB);

    impl Drop for OutputBlob {
        fn drop(&mut self) {
            if !self.0.pbData.is_null() {
                unsafe {
                    std::ptr::write_bytes(self.0.pbData, 0, self.0.cbData as usize);
                    LocalFree(Some(HLOCAL(self.0.pbData.cast())));
                }
            }
        }
    }

    pub(super) fn transform(input: &[u8], protect: bool) -> Result<ProtectedBytes, DpapiError> {
        if input.is_empty() {
            return Err(DpapiError::EmptyInput);
        }
        let input_len = u32::try_from(input.len()).map_err(|_| DpapiError::InputTooLarge)?;
        let input_blob = CRYPT_INTEGER_BLOB {
            cbData: input_len,
            pbData: input.as_ptr().cast_mut(),
        };
        let mut output = OutputBlob(CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: ptr::null_mut(),
        });

        let result = if protect {
            unsafe {
                CryptProtectData(
                    &input_blob,
                    PCWSTR::null(),
                    None,
                    None,
                    None,
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output.0,
                )
            }
        } else {
            unsafe { CryptUnprotectData(&input_blob, None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut output.0) }
        };
        result.map_err(|error| {
            let code = (error.code().0 as u32) & WIN32_ERROR_CODE_MASK;
            if protect {
                DpapiError::ProtectFailed { code }
            } else {
                DpapiError::UnprotectFailed { code }
            }
        })?;

        let output_len = usize::try_from(output.0.cbData).map_err(|_| DpapiError::OutputTooLarge)?;
        if output_len > 0 && output.0.pbData.is_null() {
            return Err(if protect {
                DpapiError::ProtectFailed { code: 0 }
            } else {
                DpapiError::UnprotectFailed { code: 0 }
            });
        }
        let value = if output_len == 0 {
            Vec::new()
        } else {
            unsafe { slice::from_raw_parts(output.0.pbData, output_len) }.to_vec()
        };
        Ok(ProtectedBytes(value))
    }
}

#[cfg(test)]
mod tests {
    use super::{protect_current_user, unprotect_current_user, PlaintextBytes};

    #[test]
    fn plaintext_debug_output_is_redacted() {
        let value = PlaintextBytes(b"highly-sensitive".to_vec());
        let rendered = format!("{value:?}");
        assert!(rendered.contains("length"));
        assert!(!rendered.contains("highly-sensitive"));
    }

    #[cfg(not(windows))]
    #[test]
    fn non_windows_reports_unsupported_instead_of_emulation() {
        assert!(matches!(
            protect_current_user(b"credential"),
            Err(super::DpapiError::UnsupportedPlatform)
        ));
        assert!(matches!(
            unprotect_current_user(b"blob"),
            Err(super::DpapiError::UnsupportedPlatform)
        ));
    }

    #[cfg(windows)]
    #[test]
    fn current_user_round_trip_protects_opaque_bytes() {
        let secret = b"credential\0with binary bytes\xff";
        let protected = protect_current_user(secret).unwrap();
        assert_ne!(protected.as_bytes(), secret);
        let recovered = unprotect_current_user(protected.as_bytes()).unwrap();
        assert_eq!(recovered.as_bytes(), secret);
    }
}
