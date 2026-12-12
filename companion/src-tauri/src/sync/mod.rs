//! Persistent automatic native editing and bounded legacy migration.

#[cfg_attr(not(windows), allow(dead_code))]
pub mod automatic;
#[cfg_attr(not(windows), allow(dead_code))]
pub mod native_edit_client;
#[cfg_attr(not(windows), allow(dead_code))]
pub mod runtime;
pub mod status_projection;

pub use runtime as automatic_runtime;
