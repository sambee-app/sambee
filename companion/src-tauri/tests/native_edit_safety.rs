#[allow(dead_code)]
#[path = "../src/native_edit_safety/mod.rs"]
mod native_edit_safety;

#[test]
fn safety_apis_are_isolated_from_the_legacy_application_flow() {
    let _ = native_edit_safety::protected_capture::CaptureLimits::default();
}
