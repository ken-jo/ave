//! One Windows job in a dedicated process. Never enter from the query loop.
mod cmdline;
mod launcher;
mod mxc_holder;
mod token;
mod win32;

/// Bind a live process's mapped executable to an already pinned image.
pub fn image_section_matches(
    process: std::os::windows::io::BorrowedHandle<'_>,
    image: std::os::windows::io::BorrowedHandle<'_>,
) -> bool {
    use std::os::windows::io::AsRawHandle;
    mxc_holder::image_section_matches(process.as_raw_handle(), image.as_raw_handle())
}

/// A missing classification is a refusal, just as it is for single-use jobs.
pub fn has_host_token() -> bool {
    matches!(
        token::route(false, 2, token::token_dword(win32::TOKEN_IS_APP_CONTAINER)),
        token::Route::Host
    )
}

pub fn run_windows_job() -> ! {
    launcher::main::<true>()
}
