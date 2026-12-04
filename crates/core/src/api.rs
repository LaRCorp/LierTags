use anyhow::{Context, Result, anyhow};
use base64::Engine;
use image::ImageFormat;
use serde_json::Value;
use std::collections::HashSet;
use std::io::{Cursor, Read};
use std::time::Duration;

use crate::models::{CoverArtCandidate, MusicBrainzRecording};

const APP_USER_AGENT: &str = concat!(
    "LierTags/",
    env!("CARGO_PKG_VERSION"),
    " (https://github.com/LaRCorp/LierTags)"
);

const MAX_ARTWORK_BYTES: usize = 20 * 1024 * 1024;

fn build_http_agent(timeout_secs: u64) -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(timeout_secs)))
        .build()
        .into()
}

/// Query MusicBrainz Recording API for song information
pub fn search_musicbrainz(query: &str, limit: usize) -> Result<Vec<MusicBrainzRecording>> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    let encoded_query = urlencoding_simple(trimmed);
    let url = format!(
        "https://musicbrainz.org/ws/2/recording/?query={}&limit={}&fmt=json",
        encoded_query, limit
    );

    let agent = build_http_agent(10);
    let mut response = agent
        .get(&url)
        .header("User-Agent", APP_USER_AGENT)
        .header("Accept", "application/json")
        .call()
        .with_context(|| format!("MusicBrainz API request failed for query: {}", trimmed))?;

    let json: Value = response
        .body_mut()
        .read_json()
        .context("Failed to parse MusicBrainz JSON response")?;

    Ok(parse_musicbrainz_recordings(&json))
}

fn parse_musicbrainz_recordings(json: &Value) -> Vec<MusicBrainzRecording> {
    let mut results = Vec::new();
    let Some(recordings) = json.get("recordings").and_then(|r| r.as_array()) else {
        return results;
    };

    for rec in recordings {
        let id = rec
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let title = rec
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();

        let artist = extract_mb_artist_credit(rec.get("artist-credit"));

        let release = rec
            .get("releases")
            .and_then(|rel| rel.as_array())
            .and_then(|arr| arr.first());

        let album = release
            .and_then(|rel| rel.get("title"))
            .and_then(|t| t.as_str())
            .map(|s| s.to_string());

        let release_id = release
            .and_then(|rel| rel.get("id"))
            .and_then(|id| id.as_str())
            .map(|s| s.to_string());

        let release_group_id = release
            .and_then(|rel| rel.get("release-group"))
            .and_then(|rg| rg.get("id"))
            .and_then(|id| id.as_str())
            .map(|s| s.to_string());

        let year = release
            .and_then(|rel| rel.get("date"))
            .and_then(|d| d.as_str())
            .and_then(|date_str| date_str.get(0..4))
            .and_then(|y| y.parse::<u32>().ok());

        let track_number = release
            .and_then(|rel| rel.get("media"))
            .and_then(|m| m.as_array())
            .and_then(|arr| arr.first())
            .and_then(|media| {
                media
                    .get("track")
                    .and_then(|t| t.as_array())
                    .and_then(|tarr| tarr.first())
                    .and_then(|trk| trk.get("number"))
                    .and_then(|n| n.as_str())
                    .and_then(|s| s.parse::<u32>().ok())
                    .or_else(|| {
                        media
                            .get("track-offset")
                            .and_then(|o| o.as_u64())
                            .map(|o| (o + 1) as u32)
                    })
            });

        let cover_url = release_id
            .as_ref()
            .map(|rid| format!("https://coverartarchive.org/release/{}/front-500", rid))
            .or_else(|| {
                release_group_id.as_ref().map(|rgid| {
                    format!(
                        "https://coverartarchive.org/release-group/{}/front-500",
                        rgid
                    )
                })
            });

        results.push(MusicBrainzRecording {
            id,
            title,
            artist,
            album,
            release_id,
            release_group_id,
            year,
            track_number,
            cover_url,
        });
    }

    results
}

fn extract_mb_artist_credit(credit: Option<&Value>) -> Option<String> {
    let arr = credit?.as_array()?;
    let mut combined = String::new();
    for item in arr {
        if let Some(name) = item.get("name").and_then(|n| n.as_str()) {
            combined.push_str(name);
            if let Some(join) = item.get("joinphrase").and_then(|j| j.as_str()) {
                combined.push_str(join);
            }
        }
    }
    let trimmed = combined.trim().to_string();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

/// Search track/album cover art across iTunes, Deezer, and Cover Art Archive
pub fn search_cover_art(
    query: &str,
    artist: Option<&str>,
    title: Option<&str>,
    album: Option<&str>,
) -> Result<Vec<CoverArtCandidate>> {
    let effective_query = build_cover_search_query(query, artist, title, album);
    if effective_query.is_empty() {
        return Ok(Vec::new());
    }

    let (itunes_res, deezer_res, caa_res) = std::thread::scope(|s| {
        let h_itunes = s.spawn(|| search_cover_itunes(&effective_query));
        let h_deezer = s.spawn(|| search_cover_deezer(&effective_query));
        let h_caa = s.spawn(|| search_cover_caa(&effective_query));

        (
            h_itunes
                .join()
                .unwrap_or_else(|_| Err(anyhow!("iTunes cover thread panicked"))),
            h_deezer
                .join()
                .unwrap_or_else(|_| Err(anyhow!("Deezer cover thread panicked"))),
            h_caa
                .join()
                .unwrap_or_else(|_| Err(anyhow!("Cover Art Archive thread panicked"))),
        )
    });

    let mut all_errors = Vec::new();
    let mut itunes_items = match itunes_res {
        Ok(items) => items,
        Err(e) => {
            all_errors.push(e.to_string());
            Vec::new()
        }
    };
    let mut deezer_items = match deezer_res {
        Ok(items) => items,
        Err(e) => {
            all_errors.push(e.to_string());
            Vec::new()
        }
    };
    let mut caa_items = match caa_res {
        Ok(items) => items,
        Err(e) => {
            all_errors.push(e.to_string());
            Vec::new()
        }
    };

    if itunes_items.is_empty()
        && deezer_items.is_empty()
        && caa_items.is_empty()
        && all_errors.len() == 3
    {
        return Err(anyhow!(
            "Не удалось выполнить поиск обложек: {}",
            all_errors.join("; ")
        ));
    }

    // Interleave sources so top results represent all providers cleanly
    let mut merged = Vec::new();
    let mut seen_urls = HashSet::new();
    let max_len = itunes_items
        .len()
        .max(deezer_items.len())
        .max(caa_items.len());

    itunes_items.reverse();
    deezer_items.reverse();
    caa_items.reverse();

    for _ in 0..max_len {
        for bucket in [&mut caa_items, &mut itunes_items, &mut deezer_items] {
            if let Some(candidate) = bucket.pop()
                && seen_urls.insert(candidate.full_url.clone())
            {
                merged.push(candidate);
            }
        }
    }

    Ok(merged)
}

fn build_cover_search_query(
    query: &str,
    artist: Option<&str>,
    title: Option<&str>,
    album: Option<&str>,
) -> String {
    let trimmed = query.trim();
    if !trimmed.is_empty() {
        return trimmed.to_string();
    }

    let mut parts = Vec::new();
    for part in [artist, title, album].into_iter().flatten() {
        let p = part.trim();
        if !p.is_empty() {
            parts.push(p);
        }
    }
    parts.join(" ")
}

fn search_cover_itunes(query: &str) -> Result<Vec<CoverArtCandidate>> {
    let encoded = urlencoding_simple(query);
    let url = format!(
        "https://itunes.apple.com/search?term={}&media=music&entity=song&limit=12",
        encoded
    );
    let agent = build_http_agent(8);
    let mut resp = agent
        .get(&url)
        .header("User-Agent", APP_USER_AGENT)
        .header("Accept", "application/json")
        .call()
        .context("iTunes Search API failed")?;

    let json: Value = resp
        .body_mut()
        .read_json()
        .context("Failed to parse iTunes JSON")?;

    Ok(parse_itunes_cover_results(&json))
}

fn parse_itunes_cover_results(json: &Value) -> Vec<CoverArtCandidate> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let Some(items) = json.get("results").and_then(|r| r.as_array()) else {
        return out;
    };

    for (idx, item) in items.iter().enumerate() {
        let Some(art100) = item.get("artworkUrl100").and_then(|v| v.as_str()) else {
            continue;
        };
        if art100.trim().is_empty() {
            continue;
        }

        let thumb = art100.replace("100x100bb", "300x300bb");
        let full = art100.replace("100x100bb", "600x600bb");
        if !seen.insert(full.clone()) {
            continue;
        }

        let title = item
            .get("trackName")
            .or_else(|| item.get("collectionName"))
            .and_then(|v| v.as_str())
            .unwrap_or("Unknown Track")
            .to_string();
        let artist = item
            .get("artistName")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let album = item
            .get("collectionName")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let id = item
            .get("collectionId")
            .or_else(|| item.get("trackId"))
            .and_then(|v| v.as_u64())
            .map(|v| format!("itunes-{v}"))
            .unwrap_or_else(|| format!("itunes-{idx}"));

        out.push(CoverArtCandidate {
            id,
            title,
            artist,
            album,
            source: "iTunes".to_string(),
            thumbnail_url: thumb,
            full_url: full,
            resolution: Some("600×600".to_string()),
        });
    }

    out
}

fn search_cover_deezer(query: &str) -> Result<Vec<CoverArtCandidate>> {
    let encoded = urlencoding_simple(query);
    let url = format!("https://api.deezer.com/search?q={}&limit=10", encoded);
    let agent = build_http_agent(8);
    let mut resp = agent
        .get(&url)
        .header("User-Agent", APP_USER_AGENT)
        .header("Accept", "application/json")
        .call()
        .context("Deezer Search API failed")?;

    let json: Value = resp
        .body_mut()
        .read_json()
        .context("Failed to parse Deezer JSON")?;

    Ok(parse_deezer_cover_results(&json))
}

fn parse_deezer_cover_results(json: &Value) -> Vec<CoverArtCandidate> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let Some(items) = json.get("data").and_then(|d| d.as_array()) else {
        return out;
    };

    for (idx, item) in items.iter().enumerate() {
        let Some(album_obj) = item.get("album") else {
            continue;
        };
        let cover_xl = album_obj
            .get("cover_xl")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty());
        let cover_big = album_obj
            .get("cover_big")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty());
        let cover_medium = album_obj
            .get("cover_medium")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty());

        let Some(full) = cover_xl.or(cover_big).or(cover_medium) else {
            continue;
        };
        let thumb = cover_medium.or(cover_big).unwrap_or(full);
        if !seen.insert(full.to_string()) {
            continue;
        }

        let resolution = if cover_xl.is_some() {
            "1000×1000"
        } else if cover_big.is_some() {
            "500×500"
        } else {
            "250×250"
        };

        let title = item
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("Unknown Track")
            .to_string();
        let artist = item
            .get("artist")
            .and_then(|a| a.get("name"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let album = album_obj
            .get("title")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let id = album_obj
            .get("id")
            .and_then(|v| v.as_u64())
            .map(|v| format!("deezer-{v}"))
            .unwrap_or_else(|| format!("deezer-{idx}"));

        out.push(CoverArtCandidate {
            id,
            title,
            artist,
            album,
            source: "Deezer".to_string(),
            thumbnail_url: thumb.to_string(),
            full_url: full.to_string(),
            resolution: Some(resolution.to_string()),
        });
    }

    out
}

fn search_cover_caa(query: &str) -> Result<Vec<CoverArtCandidate>> {
    let encoded = urlencoding_simple(query);
    let url = format!(
        "https://musicbrainz.org/ws/2/release/?query={}&limit=8&fmt=json",
        encoded
    );
    let agent = build_http_agent(8);
    let mut resp = agent
        .get(&url)
        .header("User-Agent", APP_USER_AGENT)
        .header("Accept", "application/json")
        .call()
        .context("MusicBrainz Release Search failed")?;

    let json: Value = resp
        .body_mut()
        .read_json()
        .context("Failed to parse MusicBrainz release JSON")?;

    let Some(releases) = json.get("releases").and_then(|r| r.as_array()) else {
        return Ok(Vec::new());
    };

    // Query Cover Art Archive metadata for up to 4 unique releases to ensure images exist
    let mut release_metas = Vec::new();
    let mut seen_ids = HashSet::new();
    for rel in releases {
        let Some(rid) = rel.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        if !seen_ids.insert(rid.to_string()) {
            continue;
        }
        let title = rel
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("Release")
            .to_string();
        let artist = extract_mb_artist_credit(rel.get("artist-credit"));
        let rg_id = rel
            .get("release-group")
            .and_then(|rg| rg.get("id"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        release_metas.push((rid.to_string(), rg_id, title, artist));
        if release_metas.len() >= 4 {
            break;
        }
    }

    let caa_agent = build_http_agent(5);
    let mut out = Vec::new();
    for (rid, rg_id, title, artist) in release_metas {
        let meta_url = format!("https://coverartarchive.org/release/{}", rid);
        let caa_json = fetch_caa_json(&caa_agent, &meta_url).or_else(|| {
            rg_id.as_ref().and_then(|rg| {
                fetch_caa_json(
                    &caa_agent,
                    &format!("https://coverartarchive.org/release-group/{}", rg),
                )
            })
        });

        if let Some(caa) = caa_json
            && let Some(candidate) = parse_caa_release_json(&caa, &rid, &title, artist)
        {
            out.push(candidate);
        }
    }

    Ok(out)
}

fn fetch_caa_json(agent: &ureq::Agent, url: &str) -> Option<Value> {
    let mut resp = agent
        .get(url)
        .header("User-Agent", APP_USER_AGENT)
        .header("Accept", "application/json")
        .call()
        .ok()?;
    resp.body_mut().read_json::<Value>().ok()
}

fn parse_caa_release_json(
    json: &Value,
    release_id: &str,
    album_title: &str,
    artist: Option<String>,
) -> Option<CoverArtCandidate> {
    let images = json.get("images")?.as_array()?;
    let front_img = images
        .iter()
        .find(|img| img.get("front").and_then(|f| f.as_bool()) == Some(true))
        .or_else(|| images.first())?;

    let full_url = front_img.get("image").and_then(|v| v.as_str())?;
    let thumbs = front_img.get("thumbnails");
    let thumb_url = thumbs
        .and_then(|t| {
            t.get("500")
                .or_else(|| t.get("large"))
                .or_else(|| t.get("small"))
        })
        .and_then(|v| v.as_str())
        .unwrap_or(full_url);

    let resolution = if thumbs.and_then(|t| t.get("1200")).is_some() {
        Some("1200px+".to_string())
    } else if thumbs.and_then(|t| t.get("500")).is_some() {
        Some("500px+".to_string())
    } else {
        None
    };

    Some(CoverArtCandidate {
        id: format!("caa-{release_id}"),
        title: album_title.to_string(),
        artist,
        album: Some(album_title.to_string()),
        source: "Cover Art Archive".to_string(),
        thumbnail_url: thumb_url.to_string(),
        full_url: full_url.to_string(),
        resolution,
    })
}

/// Fetch front cover art for a MusicBrainz release or release-group (returns Ok(None) if missing)
pub fn fetch_musicbrainz_cover_data_uri(
    release_id: Option<&str>,
    release_group_id: Option<&str>,
) -> Result<Option<String>> {
    let mut urls = Vec::new();
    if let Some(rid) = release_id.map(str::trim).filter(|s| !s.is_empty()) {
        urls.push(format!(
            "https://coverartarchive.org/release/{}/front-500",
            rid
        ));
        urls.push(format!("https://coverartarchive.org/release/{}/front", rid));
    }
    if let Some(rgid) = release_group_id.map(str::trim).filter(|s| !s.is_empty()) {
        urls.push(format!(
            "https://coverartarchive.org/release-group/{}/front-500",
            rgid
        ));
    }

    for url in urls {
        if let Ok(data_uri) = fetch_artwork_as_data_uri(&url) {
            return Ok(Some(data_uri));
        }
    }

    Ok(None)
}

/// Download cover art image from URL and convert to Base64 data URI
pub fn fetch_artwork_as_data_uri(url: &str) -> Result<String> {
    let agent = build_http_agent(15);
    let mut response = agent
        .get(url)
        .header("User-Agent", APP_USER_AGENT)
        .call()
        .with_context(|| format!("Failed to download artwork from: {}", url))?;

    let header_mime = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(';').next())
        .map(|s| s.trim().to_ascii_lowercase());

    let mut bytes = Vec::new();
    response
        .body_mut()
        .as_reader()
        .take((MAX_ARTWORK_BYTES + 1) as u64)
        .read_to_end(&mut bytes)?;

    if bytes.len() > MAX_ARTWORK_BYTES {
        return Err(anyhow!("Artwork exceeds maximum size of 20 MB"));
    }

    normalize_artwork_bytes_to_data_uri(&bytes, header_mime.as_deref())
}

fn normalize_artwork_bytes_to_data_uri(bytes: &[u8], _header_mime: Option<&str>) -> Result<String> {
    let format = image::guess_format(bytes)
        .context("Downloaded payload is not a supported image (JPEG, PNG, or WebP)")?;

    match format {
        ImageFormat::Jpeg => {
            let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
            Ok(format!("data:image/jpeg;base64,{}", b64))
        }
        ImageFormat::Png => {
            let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
            Ok(format!("data:image/png;base64,{}", b64))
        }
        other => {
            // Re-encode WebP or other formats into JPEG/PNG for universal audio tag compatibility
            let img = image::load_from_memory_with_format(bytes, other)
                .context("Failed to decode downloaded image")?;
            let mut out = Cursor::new(Vec::new());
            let (target_fmt, mime) = if img.color().has_alpha() {
                (ImageFormat::Png, "image/png")
            } else {
                (ImageFormat::Jpeg, "image/jpeg")
            };
            img.write_to(&mut out, target_fmt)
                .context("Failed to encode cover image")?;
            let b64 = base64::engine::general_purpose::STANDARD.encode(out.into_inner());
            Ok(format!("data:{};base64,{}", mime, b64))
        }
    }
}

fn urlencoding_simple(input: &str) -> String {
    let mut output = String::new();
    for b in input.bytes() {
        match b {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                output.push(b as char);
            }
            b' ' => output.push('+'),
            _ => {
                output.push_str(&format!("%{:02X}", b));
            }
        }
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn test_parse_musicbrainz_recordings_extracts_release_and_cover() {
        let payload = json!({
            "recordings": [{
                "id": "rec-1",
                "title": "Melt",
                "artist-credit": [
                    { "name": "supercell", "joinphrase": " feat. " },
                    { "name": "Hatsune Miku", "joinphrase": "" }
                ],
                "releases": [{
                    "id": "rel-1",
                    "title": "supercell",
                    "date": "2009-03-04",
                    "release-group": { "id": "rg-1" },
                    "media": [{
                        "track": [{ "number": "2" }]
                    }]
                }]
            }]
        });

        let parsed = parse_musicbrainz_recordings(&payload);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].title, "Melt");
        assert_eq!(
            parsed[0].artist.as_deref(),
            Some("supercell feat. Hatsune Miku")
        );
        assert_eq!(parsed[0].album.as_deref(), Some("supercell"));
        assert_eq!(parsed[0].release_id.as_deref(), Some("rel-1"));
        assert_eq!(parsed[0].release_group_id.as_deref(), Some("rg-1"));
        assert_eq!(parsed[0].year, Some(2009));
        assert_eq!(parsed[0].track_number, Some(2));
        assert_eq!(
            parsed[0].cover_url.as_deref(),
            Some("https://coverartarchive.org/release/rel-1/front-500")
        );
    }

    #[test]
    fn test_parse_itunes_and_deezer_and_caa_cover_results() {
        let itunes_json = json!({
            "results": [{
                "trackId": 1001,
                "collectionId": 2002,
                "trackName": "World is Mine",
                "artistName": "supercell",
                "collectionName": "supercell",
                "artworkUrl100": "https://is1-ssl.mzstatic.com/image/thumb/100x100bb.jpg"
            }]
        });
        let itunes = parse_itunes_cover_results(&itunes_json);
        assert_eq!(itunes.len(), 1);
        assert_eq!(itunes[0].source, "iTunes");
        assert_eq!(
            itunes[0].full_url,
            "https://is1-ssl.mzstatic.com/image/thumb/600x600bb.jpg"
        );
        assert_eq!(
            itunes[0].thumbnail_url,
            "https://is1-ssl.mzstatic.com/image/thumb/300x300bb.jpg"
        );

        let deezer_json = json!({
            "data": [{
                "title": "Rolling Girl",
                "artist": { "name": "wowaka" },
                "album": {
                    "id": 999,
                    "title": "Unhappy Refrain",
                    "cover_medium": "https://cdn.example/250x250.jpg",
                    "cover_xl": "https://cdn.example/1000x1000.jpg"
                }
            }]
        });
        let deezer = parse_deezer_cover_results(&deezer_json);
        assert_eq!(deezer.len(), 1);
        assert_eq!(deezer[0].source, "Deezer");
        assert_eq!(deezer[0].resolution.as_deref(), Some("1000×1000"));
        assert_eq!(deezer[0].full_url, "https://cdn.example/1000x1000.jpg");

        let caa_json = json!({
            "images": [{
                "front": true,
                "image": "https://coverartarchive.org/release/rel-1/123.jpg",
                "thumbnails": {
                    "500": "https://coverartarchive.org/release/rel-1/123-500.jpg",
                    "1200": "https://coverartarchive.org/release/rel-1/123-1200.jpg"
                }
            }]
        });
        let caa = parse_caa_release_json(
            &caa_json,
            "rel-1",
            "Unhappy Refrain",
            Some("wowaka".to_string()),
        )
        .unwrap();
        assert_eq!(caa.source, "Cover Art Archive");
        assert_eq!(caa.resolution.as_deref(), Some("1200px+"));
        assert_eq!(
            caa.thumbnail_url,
            "https://coverartarchive.org/release/rel-1/123-500.jpg"
        );
    }

    #[test]
    fn test_normalize_artwork_rejects_non_image_and_encodes_png() {
        assert!(
            normalize_artwork_bytes_to_data_uri(b"<html>404</html>", Some("text/html")).is_err()
        );

        // Minimal 1x1 PNG encoded in memory
        let img = image::DynamicImage::new_rgba8(1, 1);
        let mut buf = Cursor::new(Vec::new());
        img.write_to(&mut buf, ImageFormat::Png).unwrap();
        let data_uri = normalize_artwork_bytes_to_data_uri(&buf.into_inner(), None).unwrap();
        assert!(data_uri.starts_with("data:image/png;base64,"));
    }
}
