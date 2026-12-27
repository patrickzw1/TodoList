use super::*;
use std::{
    io::{BufRead, BufReader},
    net::TcpListener,
    thread,
    time::Instant,
};

// Signature for exactly 65,536 ASCII 'a' bytes, made with the release test's throwaway fixture.
// No release keys, production network, installer or live app data are involved.
const SIZE: usize = 65_536;
const PUBLIC: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IGZpeHR1cmUga2V5ClJXVDhEM2h4NXhNanZ3d1piaXphTUtvT0hMN1Y4dnY5RTMrYzBKc1BDSGhLS0dRMktIMjZiSzVVCg==";
const SIGNATURE: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IGZpeHR1cmUgc2lnbmF0dXJlClJVVDhEM2h4NXhNanZ3MGFUTm5BMlM5YnByS2d6YllVSzNhMjk1QW9LaGN4cTZZa0tLcUpmbGx3b051cWR3aUZRd0I3TG1mSWFtVTYrSVBNVkFSbHAxZGowYjFPTEc1Z3V3RT0KdHJ1c3RlZCBjb21tZW50OiB0aW1lc3RhbXA6MQlmaWxlOmZpeHR1cmUKTEQ4K3ZJTTc5QXFWR1gxMHZlTTIzY2IxWHZXMm5pNkdETFFjR2VOVmsrbnNScTZMSmsyMitmZGIzRWxuanNVQmxUNHU1S2k0VFEwWVNRcHlPcllGQ1E9PQ==";

struct Response {
    status: u16,
    headers: String,
    bytes: Vec<u8>,
}

fn response(start: usize, actual: usize) -> Response {
    let mut headers = format!("Content-Length: {}\r\n", SIZE - start);
    if start != 0 {
        headers += &format!("Content-Range: bytes {start}-{}/{}\r\n", SIZE - 1, SIZE);
    }
    Response {
        status: if start == 0 { 200 } else { 206 },
        headers,
        bytes: vec![b'a'; actual],
    }
}

fn failure(status: u16) -> Response {
    Response {
        status,
        headers: "Content-Length: 0\r\n".into(),
        bytes: vec![],
    }
}

// Record the real range headers and deliberately close incomplete HTTP bodies.
fn serve(replies: Vec<Response>) -> (Url, thread::JoinHandle<Vec<String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let url = Url::parse(&format!(
        "http://{}/package",
        listener.local_addr().unwrap()
    ))
    .unwrap();
    let handle = thread::spawn(move || {
        let mut ranges = Vec::new();
        for reply in replies {
            let started = Instant::now();
            let (mut stream, _) = loop {
                match listener.accept() {
                    Ok(pair) => break pair,
                    Err(e)
                        if e.kind() == io::ErrorKind::WouldBlock
                            && started.elapsed() < Duration::from_secs(5) =>
                    {
                        thread::sleep(Duration::from_millis(3))
                    }
                    Err(e) => panic!("request missing after {ranges:?}: {e}"),
                }
            };
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let lines: Vec<_> = BufReader::new(&stream)
                .lines()
                .map(Result::unwrap)
                .take_while(|s| !s.is_empty())
                .map(|l| l.to_ascii_lowercase())
                .collect();
            assert!(lines.iter().any(|s| s == "accept-encoding: identity"));
            ranges.push(
                lines
                    .iter()
                    .find_map(|s| s.strip_prefix("range: ").map(String::from))
                    .unwrap_or_default(),
            );
            write!(
                stream,
                "HTTP/1.1 {} fixture\r\n{}Connection: close\r\n\r\n",
                reply.status, reply.headers
            )
            .unwrap();
            stream.write_all(&reply.bytes).ok();
        }
        ranges
    });
    (url, handle)
}

fn spec<'a>(url: &'a Url) -> Package<'a> {
    static VERSION: Version = Version::new(9, 2, 7);
    Package {
        version: &VERSION,
        url,
        signature: SIGNATURE,
        size: SIZE as u64,
    }
}

fn fetch(
    path: &Path,
    package: &Package<'_>,
    events: &mut Vec<DownloadEvent>,
) -> Result<Vec<u8>, DownloadError> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(4))
        .build()
        .unwrap();
    tauri::async_runtime::block_on(download(
        &client,
        path,
        package,
        PUBLIC,
        Duration::ZERO,
        |e| events.push(e),
    ))
}

#[test]
fn network_drop_resumes_from_the_written_offset_and_complete_cache_is_reverified_offline() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join(CACHE_NAME);
    let (url, server) = serve(vec![response(0, 8192), response(8192, SIZE - 8192)]);
    let package = spec(&url);
    let mut events = Vec::new();
    let bytes = fetch(&path, &package, &mut events).unwrap();
    assert_eq!(bytes, vec![b'a'; SIZE]);
    assert_eq!(server.join().unwrap(), ["", "bytes=8192-"]);
    assert!(matches!(events.last(), Some(DownloadEvent::Finished)));
    assert!(events.iter().any(|e| matches!(
        e,
        DownloadEvent::Retrying {
            attempt: 1,
            resumed_bytes: 8192
        }
    )));
    assert!(events.iter().any(|e| matches!(
        e,
        DownloadEvent::Started {
            resumed_bytes: 8192,
            ..
        }
    )));
    assert_eq!(Partial::saved(&path, &package), SIZE as u64);
    assert_eq!(fetch(&path, &package, &mut Vec::new()).unwrap(), bytes);
    let mut file = OpenOptions::new().write(true).open(&path).unwrap();
    file.seek(SeekFrom::End(-1)).unwrap();
    file.write_all(b"b").unwrap();
    drop(file);
    events.clear();
    assert!(matches!(
        fetch(&path, &package, &mut events),
        Err(DownloadError::Message(INVALID_SIGNATURE))
    ));
    assert!(!events.iter().any(|e| matches!(e, DownloadEvent::Finished)));
    assert_eq!(Partial::saved(&path, &package), 0);
}

#[test]
fn retry_budget_retains_prefix_for_new_client_and_emits_serializable_progress() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join(CACHE_NAME);
    let (url, server) = serve(vec![
        response(0, 4096),
        response(4096, 6144),
        failure(503),
        response(10240, SIZE - 10240),
    ]);
    let mut events = Vec::new();
    let error = fetch(&path, &spec(&url), &mut events).unwrap_err();
    assert_eq!(
        serde_json::to_value(error).unwrap(),
        serde_json::json!({"kind":"interrupted","downloaded":10240,"total":65536})
    );
    assert_eq!(Partial::saved(&path, &spec(&url)), 10240);
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(e, DownloadEvent::Retrying { .. }))
            .count(),
        2
    );
    assert!(!events.iter().any(|e| matches!(e, DownloadEvent::Finished)));
    events.clear();
    assert_eq!(
        fetch(&path, &spec(&url), &mut events).unwrap(),
        vec![b'a'; SIZE]
    );
    assert_eq!(
        serde_json::to_value(&events[0]).unwrap(),
        serde_json::json!({"event":"Started","data":{"contentLength":65536,"resumedBytes":10240,"restarted":false}})
    );
    assert_eq!(
        server.join().unwrap(),
        ["", "bytes=4096-", "bytes=10240-", "bytes=10240-"]
    );
}

#[test]
fn range_survives_fresh_redirects_to_a_different_download_host() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join(CACHE_NAME);
    // Each retry starts at the stable asset URL. The redirect destination may change.
    let (first, first_server) = serve(vec![response(0, 16384)]);
    let (next, next_server) = serve(vec![response(16384, SIZE - 16384)]);
    let redirect = |url: Url| Response {
        status: 302,
        headers: format!("Location: {url}\r\nContent-Length: 0\r\n"),
        bytes: vec![],
    };
    let (url, manifest) = serve(vec![redirect(first), redirect(next)]);
    let bytes = fetch(&path, &spec(&url), &mut Vec::new()).unwrap();
    assert_eq!(bytes, vec![b'a'; SIZE]);
    assert_eq!(manifest.join().unwrap(), ["", "bytes=16384-"]);
    assert_eq!(first_server.join().unwrap(), [""]);
    assert_eq!(next_server.join().unwrap(), ["bytes=16384-"]);
}

#[test]
fn a_server_request_to_back_off_preserves_a_matching_prefix_without_more_automatic_calls() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join(CACHE_NAME);
    for status in [429, 503] {
        let mut unavailable = failure(status);
        unavailable.headers.push_str("Retry-After: 60\r\n");
        let (url, server) = serve(vec![response(0, 4096), unavailable]);
        let mut events = Vec::new();
        assert!(
            matches!(fetch(&path, &spec(&url), &mut events), Err(DownloadError::Message(msg)) if msg.contains("稍后重试"))
        );
        assert_eq!(server.join().unwrap(), ["", "bytes=4096-"]);
        assert_eq!(Partial::saved(&path, &spec(&url)), 4096);
        assert_eq!(
            events
                .iter()
                .filter(|event| matches!(event, DownloadEvent::Retrying { .. }))
                .count(),
            1
        );
        assert!(!events
            .iter()
            .any(|event| matches!(event, DownloadEvent::Finished)));
    }
}

#[test]
fn ignored_or_bad_ranges_never_append_a_second_package() {
    for mode in ["ignored", "invalid", "unsatisfiable"] {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join(CACHE_NAME);
        let mut replies = vec![response(0, 8192)];
        if mode == "invalid" {
            replies.push(response(256, 0));
        } else if mode == "unsatisfiable" {
            replies.push(failure(416));
        }
        replies.push(response(0, SIZE));
        let (url, server) = serve(replies);
        let mut events = Vec::new();
        assert_eq!(
            fetch(&path, &spec(&url), &mut events).unwrap(),
            vec![b'a'; SIZE],
            "{mode}"
        );
        let mut expected = vec!["", "bytes=8192-"];
        if mode != "ignored" {
            expected.push("");
        }
        assert_eq!(server.join().unwrap(), expected, "{mode}");
        assert!(
            events.iter().any(|e| matches!(
                e,
                DownloadEvent::Started {
                    restarted: true,
                    resumed_bytes: 0,
                    ..
                }
            )),
            "{mode}"
        );
    }
}

#[test]
fn only_matching_owned_prefixes_can_be_used_and_cleanup_obeys_version_and_lock() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join(CACHE_NAME);
    let (url, server) = serve(vec![response(0, SIZE)]);
    let target = spec(&url);
    let old_version = Version::new(9, 2, 6);
    let old = Package {
        version: &old_version,
        ..spec(&url)
    };
    let (mut locked, _) = Partial::open(&path, Some(&old.header())).unwrap();
    locked.file.write_all(b"old prefix").unwrap();
    assert!(matches!(
        fetch(&path, &target, &mut vec![]),
        Err(DownloadError::Message(BUSY))
    ));
    cleanup_cache(&path, target.version);
    assert!(path.exists());
    drop(locked);
    assert_eq!(Partial::saved(&path, &old), 10);
    assert_eq!(Partial::saved(&path, &target), 0);
    assert_eq!(
        Partial::saved(
            &path,
            &Package {
                signature: "other",
                ..old
            }
        ),
        0
    );
    assert_eq!(Partial::saved(&path, &Package { size: 123, ..old }), 0);
    let other = Url::parse("https://example.invalid/new").unwrap();
    assert_eq!(Partial::saved(&path, &Package { url: &other, ..old }), 0);
    let mut events = vec![];
    assert_eq!(
        fetch(&path, &target, &mut events).unwrap(),
        vec![b'a'; SIZE]
    );
    assert_eq!(server.join().unwrap(), [""]);
    assert!(matches!(
        events[0],
        DownloadEvent::Started {
            restarted: true,
            ..
        }
    ));
    cleanup_cache(&path, &old_version);
    assert!(path.exists());
    cleanup_cache(&path, target.version);
    assert!(!path.exists());
    let data = vec![b'x'; 256];
    fs::write(&path, &data).unwrap();
    cleanup_cache(&path, target.version);
    assert!(fetch(&path, &target, &mut vec![]).is_err());
    assert_eq!(fs::read(&path).unwrap(), data);
}

#[test]
fn corrupted_bytes_malformed_signature_or_oversized_metadata_cannot_finish() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join(CACHE_NAME);
    let mut corrupted = response(0, SIZE);
    corrupted.bytes[1] = b'b';
    let (url, server) = serve(vec![corrupted]);
    let mut events = vec![];
    for size in [0, MAX_SIZE + 1] {
        assert!(matches!(
            fetch(&path, &Package { size, ..spec(&url) }, &mut events),
            Err(DownloadError::Message(INVALID_SOURCE))
        ));
    }
    assert!(matches!(
        fetch(
            &path,
            &Package {
                signature: "bad",
                ..spec(&url)
            },
            &mut events
        ),
        Err(DownloadError::Message(INVALID_SIGNATURE))
    ));
    assert!(!path.exists());
    assert!(matches!(
        fetch(&path, &spec(&url), &mut events),
        Err(DownloadError::Message(INVALID_SIGNATURE))
    ));
    assert!(!events.iter().any(|e| matches!(e, DownloadEvent::Finished)));
    assert_eq!(server.join().unwrap(), [""]);
    assert_eq!(Partial::saved(&path, &spec(&url)), 0);
}

#[test]
fn range_requires_exact_start_total_length_and_identity_encoding() {
    for (range, length, encoding, expected) in [
        ("bytes 2-9/10", "8", "identity", Some((2, 10))),
        ("bytes 2-2/10", "1", "identity", Some((2, 3))),
        ("bytes 1-9/10", "9", "identity", None),
        ("bytes 3-9/10", "7", "identity", None),
        ("bytes 2-1/10", "0", "identity", None),
        ("bytes 2-10/10", "9", "identity", None),
        ("bytes 2-9/11", "8", "identity", None),
        ("bytes 2-9/*", "8", "identity", None),
        ("bytes 2-9/10", "9", "identity", None),
        ("bytes 2-9/10", "8", "gzip", None),
    ] {
        let mut headers = header::HeaderMap::new();
        headers.insert(header::CONTENT_RANGE, range.parse().unwrap());
        headers.insert(header::CONTENT_LENGTH, length.parse().unwrap());
        headers.insert(header::CONTENT_ENCODING, encoding.parse().unwrap());
        assert_eq!(
            response_range(StatusCode::PARTIAL_CONTENT, &headers, 2, 10),
            expected,
            "{range}, {length}, {encoding}"
        );
    }
}
