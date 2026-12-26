mod automaton;

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};

use automaton::{rank_passages, score_entailment, PathTrie, PromptLookupSpeculator, SubstringGrounder};

/// Minimal, zero-dependency loopback HTTP server for Sanctum Cortex native primitives.
/// Binds strictly to 127.0.0.1 and authenticates every `/cortex/*` request with a
/// per-launch Bearer token (`--api-key` or `CORTEX_API_KEY`).

#[derive(Default)]
struct KvState {
    checkpoints: HashMap<String, String>,
    rewinds: u64,
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn json_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 2);
    for ch in input.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

/// Extract a simple JSON string field value (sufficient for controlled internal loopback RPC payloads).
fn extract_json_str(body: &str, key: &str) -> Option<String> {
    let pattern = format!("\"{}\"", key);
    let idx = body.find(&pattern)?;
    let rest = &body[idx + pattern.len()..];
    let colon = rest.find(':')?;
    let after_colon = rest[colon + 1..].trim_start();
    if !after_colon.starts_with('"') {
        return None;
    }
    let mut out = String::new();
    let mut chars = after_colon[1..].chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            if let Some(esc) = chars.next() {
                match esc {
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    '"' => out.push('"'),
                    '\\' => out.push('\\'),
                    other => out.push(other),
                }
            }
        } else if c == '"' {
            return Some(out);
        } else {
            out.push(c);
        }
    }
    None
}

/// Extract a flat JSON array of strings for a named key, e.g. `"allowedPaths":["a","b"]`.
fn extract_json_str_array(body: &str, key: &str) -> Vec<String> {
    let pattern = format!("\"{}\"", key);
    let Some(idx) = body.find(&pattern) else {
        return Vec::new();
    };
    let rest = &body[idx + pattern.len()..];
    let Some(colon) = rest.find(':') else {
        return Vec::new();
    };
    let after = rest[colon + 1..].trim_start();
    if !after.starts_with('[') {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut chars = after[1..].chars().peekable();
    while let Some(c) = chars.next() {
        if c == ']' {
            break;
        }
        if c == '"' {
            let mut s = String::new();
            while let Some(ch) = chars.next() {
                if ch == '\\' {
                    if let Some(esc) = chars.next() {
                        match esc {
                            'n' => s.push('\n'),
                            'r' => s.push('\r'),
                            't' => s.push('\t'),
                            '"' => s.push('"'),
                            '\\' => s.push('\\'),
                            other => s.push(other),
                        }
                    }
                } else if ch == '"' {
                    out.push(s);
                    break;
                } else {
                    s.push(ch);
                }
            }
        }
    }
    out
}

/// Extract pairs array `[{"claim":"...","quote":"..."}]`.
fn extract_nli_pairs(body: &str) -> Vec<(String, String)> {
    let mut pairs = Vec::new();
    let mut cursor = body;
    while let Some(obj_start) = cursor.find('{') {
        let slice = &cursor[obj_start..];
        let Some(obj_end) = slice.find('}') else {
            break;
        };
        let obj = &slice[..=obj_end];
        if let (Some(claim), Some(quote)) = (extract_json_str(obj, "claim"), extract_json_str(obj, "quote")) {
            pairs.push((claim, quote));
        }
        cursor = &slice[obj_end + 1..];
    }
    pairs
}

fn write_response(stream: &mut TcpStream, status: u16, reason: &str, body: &str) {
    let resp = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        status,
        reason,
        body.len(),
        body
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

fn handle_connection(mut stream: TcpStream, api_key: &str, kv: &Arc<Mutex<KvState>>) {
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });

    let mut request_line = String::new();
    if reader.read_line(&mut request_line).is_err() || request_line.is_empty() {
        return;
    }
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        write_response(&mut stream, 400, "Bad Request", r#"{"error":"bad_request"}"#);
        return;
    }
    let method = parts[0];
    let path = parts[1];

    let mut content_length: usize = 0;
    let mut auth_header = String::new();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).is_err() {
            return;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let kl = k.trim().to_lowercase();
            if kl == "content-length" {
                content_length = v.trim().parse::<usize>().unwrap_or(0).min(8 * 1024 * 1024);
            } else if kl == "authorization" {
                auth_header = v.trim().to_string();
            }
        }
    }

    let mut body_buf = vec![0u8; content_length];
    if content_length > 0 && reader.read_exact(&mut body_buf).is_err() {
        write_response(&mut stream, 400, "Bad Request", r#"{"error":"incomplete_body"}"#);
        return;
    }
    let body = String::from_utf8_lossy(&body_buf);

    if method == "GET" && path == "/health" {
        write_response(
            &mut stream,
            200,
            "OK",
            r#"{"ok":true,"engine":"sanctum-cortex","version":"0.1.0"}"#,
        );
        return;
    }

    let expected_auth = format!("Bearer {}", api_key);
    if !constant_time_eq(auth_header.as_bytes(), expected_auth.as_bytes()) {
        write_response(&mut stream, 401, "Unauthorized", r#"{"error":"unauthorized"}"#);
        return;
    }

    match (method, path) {
        ("POST", "/cortex/v1/encode/nli") => {
            let pairs = extract_nli_pairs(&body);
            let mut items = Vec::with_capacity(pairs.len());
            for (claim, quote) in pairs {
                let score = score_entailment(&claim, &quote);
                items.push(format!(
                    r#"{{"claim":"{}","quote":"{}","label":"{}","confidence":{:.2}}}"#,
                    json_escape(&claim),
                    json_escape(&quote),
                    score.label,
                    score.confidence
                ));
            }
            let resp = format!(r#"{{"results":[{}]}}"#, items.join(","));
            write_response(&mut stream, 200, "OK", &resp);
        }
        ("POST", "/cortex/v1/encode/rerank") => {
            let query = extract_json_str(&body, "query").unwrap_or_default();
            let passages = extract_json_str_array(&body, "passages");
            let ranked = rank_passages(&query, &passages, 10);
            let items: Vec<String> = ranked
                .into_iter()
                .map(|(i, s)| format!(r#"{{"index":{},"score":{:.4}}}"#, i, s))
                .collect();
            let resp = format!(r#"{{"results":[{}]}}"#, items.join(","));
            write_response(&mut stream, 200, "OK", &resp);
        }
        ("POST", "/cortex/v1/grounding/path-trie") => {
            let allowed = extract_json_str_array(&body, "allowedPaths");
            let candidate = extract_json_str(&body, "candidate").unwrap_or_default();
            let prefix = extract_json_str(&body, "prefix").unwrap_or_default();
            let trie = PathTrie::from_paths(allowed);
            let valid = if candidate.is_empty() {
                false
            } else {
                trie.contains(&candidate)
            };
            let continuations: Vec<String> = trie
                .allowed_continuations(&prefix, 20)
                .into_iter()
                .map(|s| format!("\"{}\"", json_escape(&s)))
                .collect();
            let resp = format!(
                r#"{{"valid":{},"continuations":[{}]}}"#,
                valid,
                continuations.join(",")
            );
            write_response(&mut stream, 200, "OK", &resp);
        }
        ("POST", "/cortex/v1/grounding/substring") => {
            let source = extract_json_str(&body, "sourceText").unwrap_or_default();
            let candidate = extract_json_str(&body, "candidate").unwrap_or_default();
            let grounder = SubstringGrounder::new(&source);
            let valid = grounder.contains_verbatim(&candidate, 8, true);
            write_response(&mut stream, 200, "OK", &format!(r#"{{"valid":{}}}"#, valid));
        }
        ("POST", "/cortex/v1/speculate/draft") => {
            let context = extract_json_str(&body, "context").unwrap_or_default();
            let recent = extract_json_str(&body, "recent").unwrap_or_default();
            let mut spec = PromptLookupSpeculator::new(3);
            spec.index_text(&context);
            let draft = spec.draft_continuation(&recent, 8);
            let escaped: Vec<String> = draft
                .into_iter()
                .map(|t| format!("\"{}\"", json_escape(&t)))
                .collect();
            write_response(
                &mut stream,
                200,
                "OK",
                &format!(r#"{{"draftTokens":[{}]}}"#, escaped.join(",")),
            );
        }
        ("POST", "/cortex/v1/kv/checkpoint") => {
            let id = extract_json_str(&body, "checkpointId").unwrap_or_else(|| "kv_default".to_string());
            let prefix_key = extract_json_str(&body, "prefixKey").unwrap_or_default();
            if let Ok(mut guard) = kv.lock() {
                guard.checkpoints.insert(id.clone(), prefix_key);
            }
            write_response(
                &mut stream,
                200,
                "OK",
                &format!(r#"{{"ok":true,"checkpointId":"{}"}}"#, json_escape(&id)),
            );
        }
        ("POST", "/cortex/v1/kv/rewind") => {
            let id = extract_json_str(&body, "checkpointId").unwrap_or_default();
            let found = if let Ok(mut guard) = kv.lock() {
                if guard.checkpoints.contains_key(&id) {
                    guard.rewinds += 1;
                    true
                } else {
                    false
                }
            } else {
                false
            };
            write_response(
                &mut stream,
                200,
                "OK",
                &format!(r#"{{"ok":true,"rewound":{}}}"#, found),
            );
        }
        _ => {
            write_response(&mut stream, 404, "Not Found", r#"{"error":"not_found"}"#);
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut port: u16 = 18444;
    let mut api_key = std::env::var("CORTEX_API_KEY").unwrap_or_default();

    let mut i = 1;
    while i < args.len() {
        if args[i] == "--port" && i + 1 < args.len() {
            if let Ok(p) = args[i + 1].parse::<u16>() {
                port = p;
            }
            i += 2;
        } else if args[i] == "--api-key" && i + 1 < args.len() {
            api_key = args[i + 1].clone();
            i += 2;
        } else {
            i += 1;
        }
    }

    if api_key.trim().is_empty() {
        eprintln!("sanctum-cortex requires --api-key or CORTEX_API_KEY");
        std::process::exit(2);
    }

    let addr = format!("127.0.0.1:{}", port);
    let listener = TcpListener::bind(&addr).unwrap_or_else(|e| {
        eprintln!("Failed to bind {}: {}", addr, e);
        std::process::exit(1);
    });
    let bound_port = listener.local_addr().map(|a| a.port()).unwrap_or(port);
    println!("SANCTUM_CORTEX_READY port={}", bound_port);

    let kv = Arc::new(Mutex::new(KvState::default()));
    for stream in listener.incoming().flatten() {
        let key = api_key.clone();
        let kv_ref = Arc::clone(&kv);
        std::thread::spawn(move || handle_connection(stream, &key, &kv_ref));
    }
}
