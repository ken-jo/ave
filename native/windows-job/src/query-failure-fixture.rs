// Test fixture: ave-job-query-failure.exe queries an invalid handle when it empties the job.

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
