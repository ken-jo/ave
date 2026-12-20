// Local developer checks. CI covers the same parsing through scripts/test-windows-job.mjs.

use crate::cmdline::{absolute_path, decode_image_identity, holder_absolute_path, skip_argument, starts_with_ignore_case, token_end};

fn w(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

#[test]
fn skips_quoted_tokens_and_checks_their_spelling() {
    let command = w("\"C:\\a b\\ave-job.exe\"  --receipt \"C:\\r.txt\" C:\\node.exe -e x");
    let mut same = true;
    let after_program = skip_argument(&command, 0, None, &mut same);
    assert_eq!(&command[after_program..after_program + 9], w("--receipt").as_slice());
    let after_flag = skip_argument(&command, after_program, Some(&w("--receipt")), &mut same);
    let tail = skip_argument(&command, after_flag, Some(&w("C:\\r.txt")), &mut same);
    assert!(same);
    assert_eq!(&command[tail..], w("C:\\node.exe -e x").as_slice());
    skip_argument(&command, after_program, Some(&w("--hold")), &mut same);
    assert!(!same);
}

#[test]
fn accepts_drive_and_unc_paths_only() {
    for path in ["C:\\x.exe", "c:/x.exe", "\\\\server\\share\\x.exe"] {
        assert!(absolute_path(&w(path)), "{path}");
    }
    for path in ["", "C:", "C:x.exe", "x.exe", "\\x.exe", "1:\\x.exe"] {
        assert!(!absolute_path(&w(path)), "{path}");
    }
}

#[test]
fn holder_paths_are_strict() {
    assert!(holder_absolute_path(&w("C:\\Program Files\\x.exe")));
    for path in ["C:/x.exe", "C:\\a\\\\x.exe", "C:\\a.\\x.exe", "C:\\a \\x.exe", "C:\\a|b.exe", "\\\\s\\x.exe", "C:\\"] {
        assert!(!holder_absolute_path(&w(path)), "{path}");
    }
}

#[test]
fn holder_tokens_end_at_a_space() {
    assert_eq!(token_end(&w("\"a b\" c"), 0), Some(5));
    assert_eq!(token_end(&w("ab c"), 0), Some(2));
    assert_eq!(token_end(&w("\"a b\"c"), 0), None);
    assert_eq!(token_end(&w("a\"b"), 0), None);
    assert_eq!(token_end(&w("a\tb"), 0), None);
    assert_eq!(token_end(&w(""), 0), None);
}

#[test]
fn image_identity_is_48_lowercase_hex_then_a_space() {
    let valid = format!("{} C:\\x.exe", "0123456789abcdef".repeat(3));
    let (identity, next) = decode_image_identity(&w(&valid), 0).expect("valid identity");
    assert_eq!(identity[0], 0x01);
    assert_eq!(identity[23], 0xef);
    assert_eq!(next, 49);
    for invalid in ["a".repeat(47), "a".repeat(49), "A".repeat(48), "g".repeat(48)] {
        assert!(decode_image_identity(&w(&format!("{invalid} C:\\x.exe")), 0).is_none(), "{invalid}");
    }
    assert!(decode_image_identity(&w(&"a".repeat(48)), 0).is_none());
}

#[test]
fn pipe_prefix_comparison_folds_ascii_case() {
    assert!(starts_with_ignore_case(&w("\\\\.\\PiPe\\x"), "\\\\.\\pipe\\"));
    assert!(!starts_with_ignore_case(&w("\\\\.\\pip"), "\\\\.\\pipe\\"));
}
