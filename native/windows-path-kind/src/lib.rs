#![cfg(windows)]

// Reuse the executable's handle walk. No process, stream, or mutation entry point
// crosses this boundary. Pointers are borrowed for the duration of a single call.
#[allow(dead_code)]
mod facts;
#[allow(dead_code)]
mod pin;
#[allow(dead_code)]
mod security;
#[allow(dead_code)]
mod windows;

/// # Safety
/// Input and output must name disjoint byte buffers of the supplied lengths.
/// No pointer is retained. Negative results are the native refusal status;
/// zero means the answer exceeded the caller's limit.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ave_observe_paths(
    input: *const u8,
    length: u32,
    output: *mut u8,
    capacity: u32,
) -> i32 {
    if input.is_null() || output.is_null() || length == 0 || length > 65534 {
        return -2;
    }
    let bytes = unsafe { std::slice::from_raw_parts(input, length as usize) };
    match facts::observation(bytes) {
        Ok(reply) => {
            let size = reply.len();
            if size + windows::STDOUT_LINE_ENDING.len() > (capacity as usize).min(facts::MAX_REPLY)
            {
                return 0;
            }
            unsafe { std::ptr::copy_nonoverlapping(reply.as_ptr(), output, size) };
            size as i32
        }
        Err(code) => -i32::from(code),
    }
}
