//! Compress and publish Sync recordings to a self-hosted Cloudflare Worker
//! (Workers + R2 + D1). Works for both Instant recordings and Studio exports.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use anyhow::{Context as _, anyhow, bail};
use serde::Deserialize;

pub const REPO_URL: &str = "https://github.com/aryankeluskar/sync";
pub const DEPLOY_BUTTON_URL: &str =
    "https://deploy.workers.cloudflare.com/?url=https://github.com/aryankeluskar/sync/tree/main/worker";

const PART_BYTES: usize = 8 * 1024 * 1024;
const WHOLE_LIMIT: usize = 90 * 1024 * 1024;

#[derive(Deserialize)]
struct Created {
    id: String,
    #[serde(rename = "watchUrl")]
    watch_url: String,
}

#[derive(Deserialize)]
struct HealthResponse {
    ok: bool,
    #[serde(default)]
    videos: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareConfig {
    pub origin: String,
    pub token: String,
}

pub fn config_path() -> PathBuf {
    crate::store::app_data_dir().join("sync.env")
}

pub fn is_configured() -> bool {
    load_config().is_ok()
}

pub fn load_config_optional() -> Option<ShareConfig> {
    load_config().ok()
}

pub fn validate_origin(raw: &str) -> anyhow::Result<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        bail!("Worker URL is required");
    }
    if !trimmed.starts_with("https://") && !trimmed.starts_with("http://") {
        bail!("Worker URL must start with https:// or http://");
    }
    if trimmed.contains(char::is_whitespace) {
        bail!("Worker URL cannot contain whitespace");
    }
    Ok(trimmed.to_string())
}

pub fn save_config(origin: &str, token: &str) -> anyhow::Result<ShareConfig> {
    let origin = validate_origin(origin)?;
    let token = token.trim().to_string();
    if token.is_empty() {
        bail!("Upload token is required");
    }
    if token.contains('\n') || token.contains('\r') {
        bail!("Upload token cannot contain newlines");
    }
    let path = config_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("creating {}", parent.display()))?;
    }
    let body = format!("ORIGIN={origin}\nUPLOAD_TOKEN={token}\n");
    std::fs::write(&path, body).with_context(|| format!("writing {}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(ShareConfig { origin, token })
}

pub fn clear_config() -> anyhow::Result<()> {
    let path = config_path();
    if path.exists() {
        std::fs::remove_file(&path).with_context(|| format!("removing {}", path.display()))?;
    }
    Ok(())
}

pub fn test_connection(origin: &str, token: &str) -> anyhow::Result<String> {
    let origin = validate_origin(origin)?;
    let token = token.trim();
    if token.is_empty() {
        bail!("Upload token is required");
    }
    let client = reqwest::blocking::Client::builder()
        .user_agent("sync-share/1")
        .timeout(Duration::from_secs(15))
        .build()
        .context("building HTTP client")?;
    let response = client
        .get(format!("{origin}/api/health"))
        .bearer_auth(token)
        .send()
        .with_context(|| format!("connecting to {origin}"))?;

    if response.status().is_success() {
        let parsed = response.json::<HealthResponse>().ok();
        if let Some(health) = parsed
            && health.ok
        {
            return Ok(match health.videos {
                Some(n) => format!("Connected — Worker ready ({n} shared recordings)"),
                None => "Connected — Worker ready".to_string(),
            });
        }
        return Ok("Connected — Worker ready".to_string());
    }
    if response.status().as_u16() == 401 {
        bail!("Unauthorized (401) — check that Upload Token matches UPLOAD_TOKEN on your Worker");
    }
    if response.status().as_u16() == 404 {
        // Older worker build without /api/health: fall back to checking root.
        let root = client
            .get(&origin)
            .send()
            .with_context(|| format!("connecting to {origin}"))?;
        if root.status().is_success() {
            return Ok(
                "Worker reachable (redeploy the latest worker/ code to enable token verification)"
                    .to_string(),
            );
        }
    }
    bail!("Worker returned HTTP {}", response.status());
}

pub fn publish(project: &Path) -> anyhow::Result<String> {
    let output = project.join("content/output.mp4");
    if !output.is_file() {
        bail!("Instant recording has no {}", output.display());
    }
    let config = load_config()?;
    let upload_path = match ffmpeg_bin() {
        Ok(ffmpeg) => {
            let compressed = project.join("content/output.sync.mp4");
            compress(&ffmpeg, &output, &compressed)?;
            compressed
        }
        Err(err) => {
            tracing::warn!(%err, "ffmpeg not found; uploading raw Instant recording directly");
            output
        }
    };
    let title = project
        .file_stem()
        .and_then(|name| name.to_str())
        .unwrap_or("Recording");
    let (_id, watch_url) = upload_with_progress(&config, &upload_path, title, None, |_| {})?;
    Ok(watch_url)
}

pub fn publish_file<F>(
    video: &Path,
    title: &str,
    cancel: Option<&AtomicBool>,
    on_progress: F,
) -> anyhow::Result<(String, String)>
where
    F: Fn(f64),
{
    if !video.is_file() {
        bail!("Exported recording is missing at {}", video.display());
    }
    let config = load_config()?;
    let title = if title.trim().is_empty() {
        "Sync Recording"
    } else {
        title.trim()
    };
    upload_with_progress(&config, video, title, cancel, on_progress)
}

fn parse_config_text(text: &str, path: &Path) -> anyhow::Result<ShareConfig> {
    let mut origin = None;
    let mut token = None;
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            bail!("share config line is not KEY=VALUE: {line}");
        };
        match key.trim() {
            "ORIGIN" => origin = Some(validate_origin(value)?),
            "UPLOAD_TOKEN" => token = Some(value.trim().to_string()),
            other => bail!("unknown share config key {other}"),
        }
    }
    let origin = origin
        .filter(|value| !value.is_empty())
        .ok_or_else(|| anyhow!("ORIGIN is missing from {}", path.display()))?;
    let token = token
        .filter(|value| !value.is_empty())
        .ok_or_else(|| anyhow!("UPLOAD_TOKEN is missing from {}", path.display()))?;
    Ok(ShareConfig { origin, token })
}

fn load_config() -> anyhow::Result<ShareConfig> {
    let path = config_path();
    let text = std::fs::read_to_string(&path)
        .with_context(|| format!("missing share config {}", path.display()))?;
    parse_config_text(&text, &path)
}

fn ffmpeg_bin() -> anyhow::Result<PathBuf> {
    for candidate in ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"] {
        let path = PathBuf::from(candidate);
        if path.is_file() {
            return Ok(path);
        }
    }
    if let Ok(path) = which("ffmpeg") {
        return Ok(path);
    }
    bail!("ffmpeg is not installed; Sync needs it to compress recordings");
}

fn which(name: &str) -> anyhow::Result<PathBuf> {
    let path = std::env::var_os("PATH").ok_or_else(|| anyhow!("PATH is not set"))?;
    for dir in std::env::split_paths(&path) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    bail!("{name} was not found on PATH")
}

fn compress(ffmpeg: &Path, source: &Path, dest: &Path) -> anyhow::Result<()> {
    let status = Command::new(ffmpeg)
        .args(["-y", "-i"])
        .arg(source)
        .args([
            "-vf",
            "scale='min(1920,iw)':-2",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "26",
            "-maxrate",
            "4M",
            "-bufsize",
            "8M",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-movflags",
            "+faststart",
        ])
        .arg(dest)
        .status()
        .with_context(|| format!("running {}", ffmpeg.display()))?;
    if !status.success() {
        bail!("ffmpeg compression failed with {status}");
    }
    if !dest.is_file() || dest.metadata()?.len() == 0 {
        bail!("compressed recording is missing or empty");
    }
    Ok(())
}

fn check_cancelled(cancel: Option<&AtomicBool>) -> anyhow::Result<()> {
    if cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
        bail!("Export cancelled");
    }
    Ok(())
}

fn upload_with_progress<F>(
    config: &ShareConfig,
    video: &Path,
    title: &str,
    cancel: Option<&AtomicBool>,
    on_progress: F,
) -> anyhow::Result<(String, String)>
where
    F: Fn(f64),
{
    check_cancelled(cancel)?;
    let client = reqwest::blocking::Client::builder()
        .user_agent("sync-share/1")
        .build()
        .context("building share client")?;
    on_progress(0.05);
    let created: Created = client
        .post(format!("{}/api/videos", config.origin))
        .bearer_auth(&config.token)
        .json(&serde_json::json!({ "title": title }))
        .send()
        .context("creating share link")?
        .error_for_status()
        .context("share Worker rejected video create")?
        .json()
        .context("share Worker create response")?;

    check_cancelled(cancel)?;
    let payload = std::fs::read(video).with_context(|| format!("reading {}", video.display()))?;
    if payload.len() <= WHOLE_LIMIT {
        on_progress(0.25);
        client
            .put(format!("{}/api/videos/{}", config.origin, created.id))
            .bearer_auth(&config.token)
            .header("content-type", "video/mp4")
            .body(payload)
            .send()
            .context("uploading recording")?
            .error_for_status()
            .context("share Worker rejected video upload")?;
        on_progress(1.0);
    } else {
        let total_parts = payload.len().div_ceil(PART_BYTES).max(1);
        for (index, chunk) in payload.chunks(PART_BYTES).enumerate() {
            check_cancelled(cancel)?;
            let part = index + 1;
            client
                .post(format!(
                    "{}/api/videos/{}/parts/{part}",
                    config.origin, created.id
                ))
                .bearer_auth(&config.token)
                .header("content-type", "application/octet-stream")
                .body(chunk.to_vec())
                .send()
                .with_context(|| format!("uploading part {part}"))?
                .error_for_status()
                .with_context(|| format!("share Worker rejected part {part}"))?;
            on_progress(0.1 + 0.85 * (part as f64 / total_parts as f64));
        }
        check_cancelled(cancel)?;
        client
            .post(format!(
                "{}/api/videos/{}/complete",
                config.origin, created.id
            ))
            .bearer_auth(&config.token)
            .send()
            .context("completing multipart upload")?
            .error_for_status()
            .context("share Worker rejected multipart complete")?;
        on_progress(1.0);
    }
    Ok((created.id, created.watch_url))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_config_and_trims_trailing_slash() {
        let cfg = parse_config_text(
            "# comment\nORIGIN=https://sync.example.workers.dev/\nUPLOAD_TOKEN=abc123\n",
            Path::new("sync.env"),
        )
        .unwrap();
        assert_eq!(cfg.origin, "https://sync.example.workers.dev");
        assert_eq!(cfg.token, "abc123");
    }

    #[test]
    fn rejects_origin_without_scheme() {
        assert!(validate_origin("sync.example.workers.dev").is_err());
        assert!(validate_origin("https://sync.example.workers.dev/").is_ok());
    }
}
