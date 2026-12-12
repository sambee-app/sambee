//! Low-level Windows safety primitives for native editing.
//!
//! This module is intentionally isolated from the Companion application flow.

pub mod dpapi;
pub mod protected_capture;
pub mod restart_manager;
pub mod safe_removal;

pub(crate) mod file_identity;

pub use file_identity::FileIdentity;

pub(crate) const WIN32_ERROR_CODE_MASK: u32 = 0xffff;
