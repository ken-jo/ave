// Test fixture: ave-job-failure.exe passes an invalid job to the creation attribute list.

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
