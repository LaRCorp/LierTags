use anyhow::{Context, Result};
use axum::{
    Json, Router,
    body::Body,
    extract::{Query, State},
    http::{HeaderMap, Method, StatusCode, header},
    response::IntoResponse,
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::json;
use std::io::{Read, Seek, SeekFrom};
use std::net::SocketAddr;
use std::path::PathBuf;
use tokio::sync::broadcast;
use tower_http::cors::{Any, CorsLayer};

use crate::models::ImportPayload;
use crate::tags::is_supported_audio_file;

pub const DEFAULT_SERVER_PORT: u16 = 8766;
const AUDIO_RANGE_CHUNK_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Debug, Deserialize)]
struct OstFromLierkourRequest {
    title: String,
    #[serde(default)]
    original_title: Option<String>,
    #[serde(default)]
    creator: Option<String>,
    #[serde(default)]
    year: Option<u32>,
    #[serde(default)]
    genres: Option<String>,
    #[serde(default)]
    artwork_url: Option<String>,
    #[serde(default)]
    source_url: Option<String>,
}

#[derive(Debug, Deserialize)]
struct AudioQuery {
    path: String,
}

/// Shared state for Axum import server
#[derive(Clone)]
pub struct ServerState {
    pub import_tx: broadcast::Sender<ImportPayload>,
}

/// Handler for POST /api/import (called by LierEX-Q extension)
async fn import_handler(
    State(state): State<ServerState>,
    Json(payload): Json<ImportPayload>,
) -> impl IntoResponse {
    // Validate type: LierTags only accepts 'track'
    if payload.item_type != "track" {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "success": false,
                "error": format!("Unsupported item type '{}'. LierTags only accepts 'track'.", payload.item_type)
            })),
        );
    }

    // Broadcast the imported payload to active listeners (UI / Tauri event emitter)
    let _ = state.import_tx.send(payload.clone());

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "message": format!("Track '{}' received by LierTags", payload.title),
            "title": payload.title
        })),
    )
}

/// Handler for GET /api/status & GET /api/lier/info
async fn status_handler() -> impl IntoResponse {
    Json(json!({
        "ecosystem": "LIER",
        "status": "running",
        "app": "LierTags",
        "version": env!("CARGO_PKG_VERSION"),
        "port": DEFAULT_SERVER_PORT,
        "platform": std::env::consts::OS,
        "license": "GPL-3.0-only",
        "capabilities": ["track_metadata", "artwork", "lyrics", "lrc_sync", "audio_stream", "ost_import", "lofty"]
    }))
}

/// Handler for POST /api/ost/from-lierkour (bridges film/game OST metadata from Lierkour)
async fn ost_from_lierkour_handler(
    State(state): State<ServerState>,
    Json(req): Json<OstFromLierkourRequest>,
) -> impl IntoResponse {
    let album_name = req
        .original_title
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("{} OST", req.title.trim()));
    let payload = ImportPayload {
        item_type: "track".to_string(),
        title: req.title.trim().to_string(),
        artist: req.creator,
        album: Some(album_name),
        year: req.year,
        genre: req.genres,
        artwork_url: req.artwork_url,
        source_url: req.source_url,
        track_number: None,
        comment: Some("Imported from Lierkour OST".to_string()),
    };
    let _ = state.import_tx.send(payload);
    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "message": format!("OST '{}' forwarded to LierTags", req.title)
        })),
    )
}

/// Handler for GET /api/audio?path=... with HTTP Range support for the built-in mini-player
async fn audio_stream_handler(
    Query(query): Query<AudioQuery>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let path = PathBuf::from(&query.path);
    if !path.is_file() || !is_supported_audio_file(&path) {
        return (StatusCode::NOT_FOUND, "Unsupported or missing audio file").into_response();
    }

    let mime = audio_mime_for_path(&path);
    let range_header = headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    let read_res =
        tokio::task::spawn_blocking(move || read_audio_range(&path, range_header.as_deref())).await;

    match read_res {
        Ok(Ok(AudioReadOutcome::Full { data, total_len })) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, mime.to_string()),
                (header::ACCEPT_RANGES, "bytes".to_string()),
                (header::CONTENT_LENGTH, total_len.to_string()),
                (header::CACHE_CONTROL, "no-store".to_string()),
            ],
            Body::from(data),
        )
            .into_response(),
        Ok(Ok(AudioReadOutcome::Partial {
            data,
            start,
            end,
            total_len,
        })) => (
            StatusCode::PARTIAL_CONTENT,
            [
                (header::CONTENT_TYPE, mime.to_string()),
                (header::ACCEPT_RANGES, "bytes".to_string()),
                (header::CONTENT_LENGTH, data.len().to_string()),
                (
                    header::CONTENT_RANGE,
                    format!("bytes {}-{}/{}", start, end, total_len),
                ),
                (header::CACHE_CONTROL, "no-store".to_string()),
            ],
            Body::from(data),
        )
            .into_response(),
        Ok(Ok(AudioReadOutcome::RangeNotSatisfiable { total_len })) => (
            StatusCode::RANGE_NOT_SATISFIABLE,
            [(header::CONTENT_RANGE, format!("bytes */{}", total_len))],
            Body::empty(),
        )
            .into_response(),
        Ok(Err(err)) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Failed to read audio stream: {err}"),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Audio streaming task failed: {err}"),
        )
            .into_response(),
    }
}

enum AudioReadOutcome {
    Full {
        data: Vec<u8>,
        total_len: u64,
    },
    Partial {
        data: Vec<u8>,
        start: u64,
        end: u64,
        total_len: u64,
    },
    RangeNotSatisfiable {
        total_len: u64,
    },
}

fn read_audio_range(
    path: &std::path::Path,
    range_header: Option<&str>,
) -> Result<AudioReadOutcome> {
    let mut file = std::fs::File::open(path)?;
    let total_len = file.metadata()?.len();

    if total_len == 0 {
        return Ok(AudioReadOutcome::Full {
            data: Vec::new(),
            total_len: 0,
        });
    }

    if let Some(raw_range) = range_header {
        let Some((start, requested_end)) = parse_byte_range(raw_range, total_len) else {
            return Ok(AudioReadOutcome::RangeNotSatisfiable { total_len });
        };

        let max_end = start
            .saturating_add(AUDIO_RANGE_CHUNK_BYTES - 1)
            .min(total_len - 1);
        let end = requested_end.min(max_end);
        let chunk_len = (end - start + 1) as usize;

        file.seek(SeekFrom::Start(start))?;
        let mut buf = vec![0u8; chunk_len];
        file.read_exact(&mut buf)?;

        return Ok(AudioReadOutcome::Partial {
            data: buf,
            start,
            end,
            total_len,
        });
    }

    // No Range header: read full file (or cap via chunked read if huge)
    let mut buf = Vec::with_capacity(total_len.min(64 * 1024 * 1024) as usize);
    file.read_to_end(&mut buf)?;
    Ok(AudioReadOutcome::Full {
        data: buf,
        total_len,
    })
}

fn parse_byte_range(header_val: &str, total_len: u64) -> Option<(u64, u64)> {
    let spec = header_val.trim().strip_prefix("bytes=")?;
    let first_range = spec.split(',').next()?.trim();
    let (start_str, end_str) = first_range.split_once('-')?;

    if start_str.is_empty() {
        // Suffix byte range: bytes=-500
        let suffix_len: u64 = end_str.trim().parse().ok()?;
        if suffix_len == 0 || total_len == 0 {
            return None;
        }
        let start = total_len.saturating_sub(suffix_len);
        return Some((start, total_len - 1));
    }

    let start: u64 = start_str.trim().parse().ok()?;
    if start >= total_len {
        return None;
    }

    let end = if end_str.trim().is_empty() {
        total_len - 1
    } else {
        let parsed_end: u64 = end_str.trim().parse().ok()?;
        if parsed_end < start {
            return None;
        }
        parsed_end.min(total_len - 1)
    };

    Some((start, end))
}

fn audio_mime_for_path(path: &std::path::Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("mp3") => "audio/mpeg",
        Some("flac") => "audio/flac",
        Some("ogg") => "audio/ogg",
        Some("opus") => "audio/opus",
        Some("m4a") | Some("mp4") => "audio/mp4",
        Some("wav") => "audio/wav",
        Some("aiff") => "audio/aiff",
        _ => "application/octet-stream",
    }
}

/// Start the Axum HTTP server on 127.0.0.1:port
pub async fn start_import_server(
    port: u16,
    import_tx: broadcast::Sender<ImportPayload>,
) -> Result<()> {
    let state = ServerState { import_tx };

    // Set up CORS to permit browser extensions (chrome-extension://*) and local UI
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
        .allow_headers(Any);

    let app = Router::new()
        .route("/api/import", post(import_handler))
        .route("/api/ost/from-lierkour", post(ost_from_lierkour_handler))
        .route("/api/audio", get(audio_stream_handler))
        .route("/api/status", get(status_handler))
        .route("/api/lier/info", get(status_handler))
        .layer(cors)
        .with_state(state);

    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let listener = tokio::net::TcpListener::bind(&addr)
        .await
        .with_context(|| format!("Failed to bind LierTags server to {}", addr))?;

    println!(">>> LierTags HTTP server listening on http://{}", addr);

    axum::serve(listener, app)
        .await
        .context("LierTags Axum server error")?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn test_parse_byte_range() {
        assert_eq!(parse_byte_range("bytes=0-", 1000), Some((0, 999)));
        assert_eq!(parse_byte_range("bytes=100-199", 1000), Some((100, 199)));
        assert_eq!(parse_byte_range("bytes=100-5000", 1000), Some((100, 999)));
        assert_eq!(parse_byte_range("bytes=-250", 1000), Some((750, 999)));
        assert_eq!(parse_byte_range("bytes=1000-", 1000), None);
        assert_eq!(parse_byte_range("bytes=200-100", 1000), None);
        assert_eq!(parse_byte_range("invalid", 1000), None);
    }

    #[test]
    fn test_audio_mime_and_range_read() {
        let temp_dir = std::env::temp_dir().join("liertags_test_audio_stream");
        let _ = std::fs::create_dir_all(&temp_dir);
        let file_path = temp_dir.join("sample.mp3");
        let mut f = std::fs::File::create(&file_path).unwrap();
        f.write_all(b"0123456789abcdef").unwrap();

        assert_eq!(audio_mime_for_path(&file_path), "audio/mpeg");

        match read_audio_range(&file_path, Some("bytes=4-9")).unwrap() {
            AudioReadOutcome::Partial {
                data,
                start,
                end,
                total_len,
            } => {
                assert_eq!(data, b"456789");
                assert_eq!(start, 4);
                assert_eq!(end, 9);
                assert_eq!(total_len, 16);
            }
            _ => panic!("Expected partial audio read"),
        }

        let _ = std::fs::remove_file(&file_path);
        let _ = std::fs::remove_dir_all(&temp_dir);
    }
}
