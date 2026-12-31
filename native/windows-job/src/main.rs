// The Windows job launcher, ave-job.exe. It contains no fixture code.

mod cmdline;
mod launcher;
mod mxc_holder;
#[cfg(feature = "fixture-policy-reader")]
mod policy_fixture;
mod token;
mod win32;
#[cfg(test)]
mod tests;

fn main() {
    launcher::main::<false>()
}
