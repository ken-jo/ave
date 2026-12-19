use crate::drive_mapping;
use crate::windows::{GetStdHandle, STDOUT, STDOUT_LINE_ENDING, emit, write_all};
use std::io::{BufRead, Read};

const MAX_PAYLOAD_BYTES: usize = 64 * 1024;

fn request(frame: [u8; 6], previous: u32) -> Option<(u32, [u16; 2])> {
    let id = u32::from_le_bytes(frame[..4].try_into().unwrap());
    (id > previous && frame[4].is_ascii_uppercase() && frame[5] == b':')
        .then_some((id, [u16::from(frame[4]), u16::from(frame[5])]))
}

pub fn serve() -> u8 {
    if emit("AVDR1").is_err() {
        return 3;
    }
    let output = unsafe { GetStdHandle(STDOUT) };
    let mut input = std::io::stdin().lock();
    let mut previous = 0;
    loop {
        match input.fill_buf() {
            Ok([]) => return 0,
            Ok(_) => {}
            Err(_) => return 2,
        }
        let mut frame = [0; 6];
        if input.read_exact(&mut frame).is_err() {
            return 2;
        }
        let Some((id, drive)) = request(frame, previous) else {
            return 2;
        };
        previous = id;
        let (status, payload) = match drive_mapping(&drive) {
            Ok(mapping) if mapping.len() <= MAX_PAYLOAD_BYTES - STDOUT_LINE_ENDING.len() => {
                (0, format!("{mapping}{STDOUT_LINE_ENDING}"))
            }
            Ok(_) => return 3,
            Err(_) => (1, String::new()),
        };
        let mut reply = Vec::with_capacity(17 + payload.len());
        reply.extend(id.to_le_bytes());
        reply.push(status);
        reply.extend((payload.len() as u32).to_le_bytes());
        reply.extend(payload.as_bytes());
        reply.extend(b"DONE");
        reply.extend(id.to_le_bytes());
        if write_all(output, &reply).is_err() {
            return 3;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::request;

    #[test]
    fn requests_require_increasing_ids_and_literal_uppercase_drives() {
        assert_eq!(request(*b"\x01\0\0\0C:", 0), Some((1, [67, 58])));
        assert_eq!(request(*b"\x01\0\0\0C:", 1), None);
        assert_eq!(request(*b"\x02\0\0\0c:", 1), None);
        assert_eq!(request(*b"\x02\0\0\0C\\", 1), None);
    }
}
