use crate::protocol::serve;
use serde_json::{Value, json};

fn session() -> Vec<Value> {
    vec![
        json!({
            "jsonrpc":"2.0", "id":1, "method":"initialize",
            "params":{
                "protocolVersion":"2", "deadlineMs":1000,
                "nonce":"ab".repeat(32), "epoch":4,
                "host":{
                    "userDataPath":"", "resourcePath":"", "systemLocale":"ko",
                    "isPackaged":false, "execPath":"", "appVersion":"test",
                    "secretBackend":"", "singleInstanceLock":false,
                    "corpCa":{"enabled":false,"commonName":"","debugLog":false},
                    "launch":"headless"
                },
                "capabilities":{"browser":false,"dialogs":false,"terminal":"main"},
                "latchedBootVerdict":null
            }
        }),
        json!({"jsonrpc":"2.0","method":"initialized","params":{"epoch":4}}),
        json!({"jsonrpc":"2.0","method":"core/ping","id":"한글","params":{"deadlineMs":100}}),
        json!({"jsonrpc":"2.0","method":"core/shutdown","id":3,"params":{"deadlineMs":500}}),
    ]
}

#[test]
fn disconnect_invalidates_queued_frames_before_dispatch() {
    let mut out = Vec::new();
    let input = lines(&session());
    let error = crate::protocol::serve_client(input.as_bytes(), &mut out, [0xab; 32], || false)
        .unwrap_err();
    assert_eq!(error.kind(), std::io::ErrorKind::BrokenPipe);
    let output = String::from_utf8(out).unwrap();
    assert!(!output.contains("한글"));
    assert!(!output.contains("stopped"));
}

fn lines(frames: &[Value]) -> String {
    frames.iter().map(|v| format!("{v}\n")).collect()
}

fn exchange(bytes: &[u8], success: bool) -> Vec<Value> {
    let mut output = Vec::new();
    let result = serve(bytes, &mut output, [0xab; 32]);
    assert_eq!(result.is_ok(), success);
    let text = String::from_utf8(output).unwrap();
    assert!(!text.contains(['\r', '\u{2028}', '\u{2029}']));
    assert!(!text.contains(&"ab".repeat(32)));
    text.lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

#[test]
fn configuration_requires_an_explicit_windows_root() {
    let mut frames = session();
    frames[2] = json!({"jsonrpc":"2.0","id":9,"method":"core/windowsConfiguration",
        "params":{"operation":"grant","transaction":"a".repeat(32),"deadlineMs":100}});
    assert_eq!(exchange(lines(&frames).as_bytes(), false).len(), 2);
    for invalid in ["", "ff", "0G00", "0A00"] {
        frames[0]["params"]["windowsConfigurationRoot"] = json!(invalid);
        assert!(exchange(lines(&frames).as_bytes(), false).is_empty());
    }
    frames[0]["params"]["windowsConfigurationRoot"] = json!("43003a005c006100");
    let replies = exchange(lines(&frames).as_bytes(), cfg!(windows));
    if cfg!(windows) {
        assert_eq!(
            replies[0]["result"]["capabilities"]["windowsConfiguration"],
            true
        );
        assert_eq!(replies[2]["result"]["status"], "refused");
        frames[2]["params"]["transaction"] = json!("a".repeat(31));
        assert_eq!(exchange(lines(&frames).as_bytes(), false).len(), 2);
    } else {
        assert!(replies.is_empty());
    }
}

fn remote_turn(id: usize, operation: &str, ticket: u32) -> Value {
    json!({"jsonrpc":"2.0","id":id,"method":"core/windowsRemoteTurn",
        "params":{"operation":operation,"binding":"cd".repeat(32),"ticket":ticket,"deadlineMs":100}})
}

fn session_turn(id: usize, ticket: u32) -> Value {
    json!({"jsonrpc":"2.0","id":id,"method":"core/sessionTurn",
        "params":{"sessionId":"00000000-0000-0000-0000-000000000001","ticket":ticket,"deadlineMs":100}})
}

fn session_policy(id: usize) -> Value {
    json!({"jsonrpc":"2.0","id":id,"method":"core/sessionPolicy",
        "params":{"evidence":include_str!("../tests/policy-evidence.json"),"deadlineMs":100}})
}

#[test]
fn policy_requires_an_authenticated_control_channel_and_current_owner() {
    let mut frames = session();
    frames[2] = session_policy(2);
    let replies = exchange(lines(&frames).as_bytes(), false);
    assert_eq!(replies.len(), 2);
    assert!(
        replies[0]["result"]["capabilities"]
            .get("sessionPolicy")
            .is_none()
    );

    frames[0]["params"]["sessionControl"] = json!(true);
    #[cfg(windows)]
    {
        frames[0]["params"]["windowsConfigurationRoot"] = json!("43003a005c006100");
    }
    let replies = exchange(lines(&frames).as_bytes(), cfg!(unix));
    assert_eq!(replies[0]["result"]["capabilities"]["sessionPolicy"], true);
    // On Windows the authenticated channel alone has no confirmed writer.
    #[cfg(windows)]
    assert_eq!(replies.len(), 2);
    #[cfg(unix)]
    assert_eq!(replies[2]["result"]["decision"], "reviewer-allow");

    frames[2]["method"] = json!("core/windowsPolicy");
    assert_eq!(exchange(lines(&frames).as_bytes(), false).len(), 2);
    frames[2] = session_policy(2);
    frames[0]["params"]["nonce"] = json!("cd".repeat(32));
    assert!(exchange(lines(&frames).as_bytes(), false).is_empty());
}

#[test]
fn session_control_requires_an_authenticated_explicit_opt_in() {
    let mut frames = session();
    frames[2] = session_turn(2, 0);
    let replies = exchange(lines(&frames).as_bytes(), false);
    assert_eq!(replies.len(), 2);
    assert!(
        replies[0]["result"]["capabilities"]
            .get("sessionControl")
            .is_none()
    );

    #[cfg(windows)]
    {
        frames[0]["params"]["sessionControl"] = json!(true);
        assert!(exchange(lines(&frames).as_bytes(), false).is_empty());
        frames[0]["params"]["windowsConfigurationRoot"] = json!("43003a005c006100");
    }
    for bad in [json!(false), json!(null), json!(1), json!("true")] {
        frames[0]["params"]["sessionControl"] = bad;
        assert!(exchange(lines(&frames).as_bytes(), false).is_empty());
    }
    frames[0]["params"]["sessionControl"] = json!(true);
    let replies = exchange(lines(&frames).as_bytes(), true);
    assert_eq!(replies[0]["result"]["capabilities"]["sessionControl"], true);
    assert_eq!(replies[1]["params"]["bootStatus"]["lifecycleOnly"], false);
    assert_eq!(
        replies[2]["result"]["ticket"],
        if cfg!(windows) { Value::Null } else { json!(1) }
    );
    frames[0]["params"]["nonce"] = json!("dd".repeat(32));
    assert!(exchange(lines(&frames).as_bytes(), false).is_empty());
}

#[cfg(unix)]
#[test]
fn session_control_is_connection_local_and_grants_no_windows_operations() {
    let mut frames = session();
    frames[0]["params"]["sessionControl"] = json!(true);
    let mut register = remote_turn(4, "register", 0);
    register["method"] = json!("core/sessionRemoteTurn");
    let api = |id: usize, operation: &str| {
        json!({"jsonrpc":"2.0","id":id,"method":"core/sessionLocalApi",
           "params":{"operation":operation, "digest":"93".repeat(32),"deadlineMs":100}})
    };
    frames.truncate(2);
    frames.extend([
        session_turn(2, 0),
        session_turn(3, 0),
        register,
        api(5, "check"),
        api(6, "open"),
        api(7, "check"),
    ]);
    // Abrupt disconnect drops registrations, including the outstanding remote turn.
    let mut previous = 0;
    for _ in 0..2 {
        let replies = exchange(lines(&frames).as_bytes(), false);
        assert_eq!(replies[2]["result"], json!({"ticket":1}));
        assert_eq!(replies[3]["result"], json!({"ticket":null}));
        let ticket = replies[4]["result"]["ticket"].as_u64().unwrap();
        assert!(ticket > previous);
        previous = ticket;
        assert_eq!(replies[5]["result"]["accepted"], false);
        assert_eq!(replies[6]["result"]["accepted"], true);
        assert_eq!(replies[7]["result"]["accepted"], true);
    }
    for offset in [2, 4, 6] {
        let mut denied = session();
        denied[0]["params"]["sessionControl"] = json!(true);
        denied[2] = frames[offset].clone();
        let method = denied[2]["method"]
            .as_str()
            .unwrap()
            .replace("core/session", "core/windows");
        denied[2]["method"] = json!(method);
        assert_eq!(exchange(lines(&denied).as_bytes(), false).len(), 2);
    }
}

#[test]
fn remote_turn_requires_a_profile_and_strict_binding_and_ticket() {
    let mut frames = session();
    frames[2] = remote_turn(2, "register", 0);
    let replies = exchange(lines(&frames).as_bytes(), cfg!(windows));
    assert!(
        replies[0]["result"]["capabilities"]
            .get("windowsRemoteTurn")
            .is_none()
    );
    if cfg!(windows) {
        assert_eq!(replies[2]["result"], json!({"ticket":null}));
    }
    frames[0]["params"]["windowsConfigurationRoot"] = json!("43003a005c006100");
    let replies = exchange(lines(&frames).as_bytes(), cfg!(windows));
    if !cfg!(windows) {
        assert!(replies.is_empty());
        return;
    }
    assert_eq!(
        replies[0]["result"]["capabilities"]["windowsRemoteTurn"],
        true
    );
    assert_eq!(replies[2]["result"], json!({"ticket":null}));
    for (key, value) in [
        ("operation", json!("open")),
        ("operation", json!({"cancel":null})),
        ("binding", json!("a".repeat(63))),
        ("binding", json!("a".repeat(65))),
        ("binding", json!("A".repeat(64))),
        ("binding", json!("g".repeat(64))),
        ("ticket", json!(-1)),
        ("ticket", json!(4294967296u64)),
        ("ticket", json!(1.5)),
        ("ticket", json!("1")),
        ("deadlineMs", json!(0)),
        ("deadlineMs", json!(2147483648u64)),
        ("actor", json!("unexpected")),
        ("share", json!("unexpected")),
        ("text", json!("unexpected")),
    ] {
        frames[2] = remote_turn(2, "register", 0);
        frames[2]["params"][key] = value;
        assert_eq!(exchange(lines(&frames).as_bytes(), false).len(), 2);
    }
    frames[2]["params"] = json!(["register", "cd".repeat(32), 0, 100]);
    assert_eq!(exchange(lines(&frames).as_bytes(), false).len(), 2);
}

#[test]
fn local_api_requires_a_profile_and_a_strict_digest_request() {
    let mut frames = session();
    let digest = "04".repeat(32);
    frames[2] = json!({"jsonrpc":"2.0","id":2,"method":"core/windowsLocalApi",
        "params":{"operation":"open", "digest": digest, "deadlineMs": 100}});
    let replies = exchange(lines(&frames).as_bytes(), cfg!(windows));
    assert!(
        replies[0]["result"]["capabilities"]
            .get("windowsLocalApi")
            .is_none()
    );
    if cfg!(windows) {
        assert_eq!(replies[2]["result"], json!({"accepted":false}));
    }
    frames[0]["params"]["windowsConfigurationRoot"] = json!("43003a005c006100");
    let replies = exchange(lines(&frames).as_bytes(), cfg!(windows));
    if cfg!(windows) {
        assert_eq!(
            replies[0]["result"]["capabilities"]["windowsLocalApi"],
            true
        );
        assert_eq!(replies[2]["result"], json!({"accepted":false}));
        for params in [
            json!({"operation":"open","digest":"A".repeat(64),"deadlineMs":1}),
            json!({"operation":"open","digest":"g".repeat(64),"deadlineMs":1}),
            json!({"operation":"open","digest":"0".repeat(63),"deadlineMs":1}),
            json!({"operation":"open","digest":"0".repeat(65),"deadlineMs":1}),
            json!({"operation":"open","digest":digest,"deadlineMs":0}),
            json!({"operation":"close","digest":digest,"deadlineMs":2147483648u64}),
            json!({"operation":"replace","digest":digest,"deadlineMs":1}),
            json!({"operation":"check","digest":digest,"extra":1,"deadlineMs":1}),
            json!({"operation":{"open":null},"digest":digest,"deadlineMs":1}),
            json!(["open", digest, 1]),
        ] {
            frames[2]["params"] = params;
            assert_eq!(exchange(lines(&frames).as_bytes(), false).len(), 2);
        }
    } else {
        assert!(replies.is_empty());
    }
}

#[cfg(windows)]
#[test]
#[ignore = "requires AVE_TEST_TMP_ROOT with user-owned subdirectories and a private inherited ACL"]
fn local_api_and_remote_turn_registrations_never_survive_a_broken_profile_connection() {
    use std::{fs, os::windows::ffi::OsStrExt};
    let scratch = std::env::var_os("AVE_TEST_TMP_ROOT").expect("requires a private test root");
    let home =
        std::path::PathBuf::from(scratch).join(format!("ave-local-api-{}", std::process::id()));
    assert!(home.is_absolute());
    fs::create_dir(&home).unwrap();
    let root = home
        .as_os_str()
        .encode_wide()
        .flat_map(u16::to_le_bytes)
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    let digest = "93".repeat(32);
    let api = |id: usize, operation: &str| {
        json!({"jsonrpc":"2.0","id":id,"method":"core/windowsLocalApi",
        "params":{"operation":operation,"digest":digest,"deadlineMs":100}})
    };
    let profile = |id: usize, operation: &str| {
        json!({"jsonrpc":"2.0","id":id,"method":"core/windowsProfile",
        "params":{"operation":operation,"deadlineMs":100}})
    };
    let mut stale = 0;
    for (epoch, claim) in [(4, "reserve"), (5, "resume")] {
        let mut frames = session();
        frames[0]["params"]["windowsConfigurationRoot"] = json!(root);
        frames[0]["params"]["epoch"] = json!(epoch);
        frames[1]["params"]["epoch"] = json!(epoch);
        frames.truncate(2);
        frames.extend([
            profile(2, claim),
            api(3, "open"),
            remote_turn(4, "register", 0),
            profile(5, "confirm"),
            api(6, "check"),
            api(7, "open"),
            api(8, "check"),
            api(9, "open"),
            api(10, "close"),
            api(11, "check"),
            api(12, "open"),
            remote_turn(13, "cancel", stale),
            remote_turn(14, "finish", stale),
            remote_turn(15, "register", 0),
            remote_turn(16, "cancel", stale),
            remote_turn(17, "finish", stale),
            remote_turn(18, "register", 0),
        ]);
        if epoch == 5 {
            // Mix the old and new names in both directions on one profile.
            frames[0]["params"]["sessionControl"] = json!(true);
            for id in [3, 7, 10, 11] {
                frames[id]["method"] = json!("core/sessionLocalApi");
            }
            for id in [4, 13, 15] {
                frames[id]["method"] = json!("core/sessionRemoteTurn");
            }
            frames.push(session_turn(19, 0));
            let mut duplicate = session_turn(20, 0);
            duplicate["method"] = json!("core/windowsTurn");
            frames.push(duplicate);
            frames.push(session_policy(21));
        }
        let mut legacy = session_policy(frames.len());
        legacy["method"] = json!("core/windowsPolicy");
        frames.push(legacy);
        // EOF with a live registration drops the owner without a close or a receipt.
        let replies = exchange(lines(&frames).as_bytes(), false);
        assert_eq!(replies[2]["result"]["status"], "reserved");
        assert_eq!(replies[5]["result"]["status"], "held");
        if epoch == 5 {
            assert_eq!(replies[19]["result"], json!({"ticket":1}));
            assert_eq!(replies[20]["result"], json!({"ticket":null}));
            assert_eq!(replies[21]["result"]["decision"], "reviewer-allow");
        }
        assert_eq!(
            replies[frames.len() - 1]["result"]["decision"],
            "reviewer-allow"
        );
        for id in [4, 13, 14, 16, 17, 18] {
            assert_eq!(replies[id]["result"], json!({"ticket":null}));
        }
        let ticket = u32::try_from(replies[15]["result"]["ticket"].as_u64().unwrap()).unwrap();
        assert!(ticket > stale);
        stale = ticket;
        assert!(!lines(&replies).contains(&"cd".repeat(32)));
        for (id, accepted) in [
            (3, false),
            (6, false),
            (7, true),
            (8, true),
            (9, false),
            (10, true),
            (11, false),
            (12, true),
        ] {
            assert_eq!(replies[id]["result"], json!({"accepted":accepted}));
        }
        assert!(!lines(&replies).contains(&digest));
    }
    let runtime = home.join("host-runtime");
    fs::remove_file(runtime.join("instance.sqlite")).unwrap();
    fs::remove_dir(runtime).unwrap();
    fs::remove_dir(home).unwrap();
}

#[test]
fn ready_and_stop_in_order_with_platform_capabilities() {
    let input = lines(&session()).replace("한글", "한글\\u2028\\u2029");
    let replies = exchange(input.as_bytes(), true);
    assert_eq!(replies.len(), 4);
    assert_eq!(replies[0]["result"]["protocolVersion"], "2");
    assert_eq!(
        replies[0]["result"]["capabilities"],
        json!({"lifecycle":true,"windowsQuery":cfg!(windows)})
    );
    assert_eq!(
        replies[0]["result"]["instanceLock"],
        "refused:not-requested"
    );
    assert_eq!(replies[1]["method"], "core/ready");
    assert_eq!(
        replies[1]["params"]["bootStatus"]["lifecycleOnly"],
        !cfg!(windows)
    );
    assert_eq!(
        replies[2],
        json!({"jsonrpc":"2.0","id":"한글\u{2028}\u{2029}","result":null})
    );
    assert_eq!(replies[3]["result"]["receipt"]["stopped"], true);
}

#[test]
fn reject_unknown_fields_or_unsupported_queries() {
    for params in [
        json!({"operation":"dosDevice","drive":"C:/", "deadlineMs":1}),
        json!({"operation":"dosDevice","drive":null, "deadlineMs":1}),
        json!({"operation":"dosDevice","drive":"C:", "deadlineMs":0}),
        json!({"operation":"systemDirectory","drive":"C:", "deadlineMs":1}),
        json!({"operation":"oemCodePage","path":"X", "deadlineMs":1}),
        json!({"operation":"exec","deadlineMs":1}),
    ] {
        let mut frames = session();
        frames[2] = json!({"jsonrpc":"2.0","id":2,"method":"core/windowsQuery","params":params});
        assert_eq!(exchange(lines(&frames).as_bytes(), false).len(), 2);
    }
}

#[test]
fn os_queries_share_the_session_and_require_platform_support() {
    let mut frames = session();
    for (id, op) in [(4, "systemDirectory"), (5, "oemCodePage")] {
        frames.insert(
            id - 2,
            json!({"jsonrpc":"2.0","id":id,"method":"core/windowsQuery",
            "params":{"operation":op,"deadlineMs":500}}),
        );
    }
    let replies = exchange(lines(&frames).as_bytes(), cfg!(windows));
    if cfg!(windows) {
        for reply in &replies[2..4] {
            assert_eq!(reply["result"]["ok"], true);
            assert!(!reply["result"]["value"].as_str().unwrap().is_empty());
        }
        assert_eq!(replies.len(), 6);
    } else {
        assert_eq!(replies.len(), 2);
    }
}

#[test]
fn index_access_requires_a_confirmed_profile_even_for_read_only_probes() {
    for method in ["core/windowsSessionSearch", "core/windowsSessionIndex"] {
        for op in ["check", "begin", "commit", "discard"] {
            let mut frames = session();
            frames[2]["method"] = json!(method);
            frames[2]["params"] =
                json!({"deadlineMs": 500, "request": json!({"op": op}).to_string()});
            let replies = exchange(lines(&frames).as_bytes(), false);
            assert_eq!(replies.len(), 2);
            assert_eq!(replies[1]["method"], "core/ready");
        }
    }
}

#[test]
fn mismatches_get_one_coded_reply_without_downgrading() {
    for version in [json!(2), json!("1"), json!("3")] {
        let mut frames = session();
        frames[0]["params"]["protocolVersion"] = version;
        let replies = exchange(lines(&frames).as_bytes(), false);
        assert_eq!(replies.len(), 1);
        assert_eq!(replies[0]["id"], 1);
        assert_eq!(replies[0]["error"]["code"], -32000);
        assert_eq!(
            replies[0]["error"]["data"]["code"],
            "protocol-version-mismatch"
        );
    }
}

#[test]
fn rejects_invalid_authority_epoch_and_non_lifecycle_requests() {
    for (index, field, value) in [
        (0, "/params/capabilities", json!([false, false, "main"])),
        (0, "/params/host/corpCa", json!([false, "", false])),
        (1, "/params", json!([4])),
        (2, "/params", json!([100])),
        (3, "/params", json!([500])),
        (0, "/params/latchedBootVerdict", json!({"allowed":true})),
        (0, "/params/nonce", json!("ab".repeat(31))),
        (0, "/params/host/singleInstanceLock", json!(true)),
        (0, "/params/epoch", json!(0)),
        (1, "/params/epoch", json!(3)),
        (2, "/params/deadlineMs", json!(0)),
        (2, "/id", json!(null)),
        (2, "/id", json!(9007199254740992_i64)),
        (2, "/method", json!("turn/start")),
    ] {
        let mut frames = session();
        *frames[index].pointer_mut(field).unwrap() = value;
        assert_eq!(exchange(lines(&frames).as_bytes(), false).len(), index);
    }
    let mut replay = session();
    replay.insert(2, replay[0].clone());
    assert_eq!(exchange(lines(&replay).as_bytes(), false).len(), 2);
}

#[test]
fn premature_eof_and_out_of_order_frames_never_report_a_clean_shutdown() {
    let frames = session();
    for end in 0..4 {
        let input = lines(&frames[..end]);
        assert_eq!(exchange(input.as_bytes(), false).len(), end);
    }
    let mut input = lines(&frames);
    input.pop();
    assert_eq!(exchange(input.as_bytes(), false).len(), 3);
    let mut skipped = frames;
    skipped.remove(1);
    assert_eq!(exchange(lines(&skipped).as_bytes(), false).len(), 1);
}

#[test]
fn rejects_invalid_ndjson_and_envelope_fields() {
    let input = lines(&session());
    for bad in [
        "\n".to_string(),
        "[]\n".into(),
        input.replacen('{', "{\"id\":42,", 1),
        input.replacen('{', "{\"result\":null,", 1),
        input.replacen('\n', "\r\n", 1),
        input.replace("ko", "ko\u{2028}"),
        input.replace("ko", "ko\u{2029}"),
    ] {
        assert!(exchange(bad.as_bytes(), false).is_empty());
    }
    assert!(exchange(b"\xff\n", false).is_empty());
}

#[test]
fn limits_bytes_per_line_before_deserializing() {
    const MAX: usize = 16 * 1024 * 1024;
    let wire = lines(&session());
    let mut input = " ".repeat(MAX - wire.find('\n').unwrap()) + &wire;
    assert_eq!(exchange(input.as_bytes(), true).len(), 4);
    input.insert(0, ' ');
    assert!(exchange(input.as_bytes(), false).is_empty());
}

#[test]
fn failed_receipt_write_cannot_mark_the_process_stopped() {
    let frames = session();
    let intro = lines(&frames[..3]);
    let mut responses = Vec::new();
    assert!(serve(intro.as_bytes(), &mut responses, [0xab; 32]).is_err());
    // The peer accepts the whole conversation, then closes during the receipt.
    let mut limited = vec![0; responses.len() + 1];
    let result = serve(
        lines(&frames).as_bytes(),
        limited.as_mut_slice(),
        [0xab; 32],
    );
    assert_eq!(result.unwrap_err().kind(), std::io::ErrorKind::WriteZero);
}
