// Test fixture: ave-job-policy-reader-test.exe adds the policy reader probe and fault gates.

mod cmdline;
mod launcher;
mod mxc_holder;
#[cfg(feature = "fixture-policy-reader")]
mod policy_fixture;
mod token;
mod win32;

fn main() {
    launcher::main::<false>()
}
