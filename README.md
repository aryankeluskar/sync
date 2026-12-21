# Sync

A native macOS screen recorder with instant shareable links running on your own Cloudflare account for **$0/month**.

Sync pairs an open-source native GPUI desktop recorder (forked from [Cap](https://github.com/CapSoftware/Cap) `cap-v0.7.1`, AGPLv3) with a **6 KB** Cloudflare Worker backed by **R2** and **D1**. Record in Instant mode or edit in Studio mode, hit finish, and get an unlisted link on your own domain with zero egress fees and no per-seat subscription.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/aryankeluskar/sync/tree/main/worker)

---

## How it works

```
Sync.app (macOS, Rust + GPUI)
  ├── Instant mode  → optional FFmpeg CRF 26 compress (+faststart) ──┐
  └── Studio mode   → render edited MP4 (zoom, cursor, camera) ──────┤
                                                                     ▼
                                          Cloudflare Worker (worker/src/index.ts)
                                            ├── D1 (sync-videos): id, title, size, created_at
                                            └── R2 (sync-videos): videos/<id>.mp4 (whole or 8 MB multipart)
                                                                     │
                                                                     ▼
                                          https://<your-worker>.workers.dev/v/<id>
                                            ├── Unlisted watch page (speed controls, copy, download, OG tags)
                                            └── /v/<id>/video (HTTP Range 206 streaming, $0 R2 egress)
```

Everything lives in one repo:

| Path | What it is |
| --- | --- |
| [`worker/`](worker/) | Zero-dependency TypeScript Cloudflare Worker + D1 schema + R2 multipart upload + `/v/<id>` watch page |
| [`apps/desktop-gpui/`](apps/desktop-gpui/) | Native Rust/GPUI macOS screen recorder & Studio editor with built-in Cloudflare Sync Share settings |
| [`scripts/build-macos-app.sh`](scripts/build-macos-app.sh) | Builds a release `Sync.app` bundle and drag-to-Applications `.dmg` |

---

## Quickstart (2 minutes)

### 1. Deploy your share Worker to Cloudflare

Click the button above, or deploy manually with Wrangler:

```bash
cd worker
npm install
npx wrangler deploy
npx wrangler d1 migrations apply DB --remote -y
openssl rand -hex 32 | npx wrangler secret put UPLOAD_TOKEN
```

Save two values:
- Your **Worker URL** (e.g. `https://sync-share.<your-subdomain>.workers.dev`)
- Your **`UPLOAD_TOKEN`** secret

> The Worker auto-initializes its D1 `videos` table on first request as a safety net, so uploads work immediately even if you skip manual migrations.

### 2. Install Sync on macOS

Download `Sync-0.1.0-arm64.dmg` from [Releases](https://github.com/aryankeluskar/sync/releases), drag **Sync.app** to `/Applications`, and launch it.

> **macOS Gatekeeper note:** Prebuilt v0.1.0 binaries are not Apple notarized yet. On first launch, clear the quarantine flag or build from source below:
> ```bash
> xattr -cr /Applications/Sync.app
> ```
> Grant **Screen & System Audio Recording** and **Accessibility** when macOS prompts, then quit and reopen Sync once.

### 3. Connect Sync to your Worker

1. Open **Sync → Settings → Integrations → Cloudflare Sync Share → Configure**.
2. Paste your **Worker URL** and **Upload Token**.
3. Click **Test connection**, then **Save**.
4. Record in **Instant mode** (link auto-copies when you stop) or edit in **Studio mode** and choose **Export → Link**.

*(Optional: install `ffmpeg` via `brew install ffmpeg` so Instant recordings auto-compress to 1080p CRF 26 `+faststart` before upload. Without `ffmpeg`, Sync uploads the recorded MP4 directly.)*

---

## Cloudflare Free Tier math

Sync is built to live comfortably inside Cloudflare's published free tier:

| Resource | Cloudflare Free Tier | What it means for Sync |
| --- | --- | --- |
| **R2 Storage** | 10 GB / month | ~3–5 hours of crisp 1080p screen recordings at CRF 26 (~2–3 Mbps) |
| **R2 Egress** | **$0 (unlimited)** | Share links with your whole team or post them publicly with zero bandwidth bill |
| **Workers Requests** | 100,000 / day | Watch pages + range chunks for thousands of daily views |
| **Workers CPU** | 10 ms / request | Waiting on R2 I/O does not count; worker bundle is ~6.3 KB gzipped |
| **Upload Size** | 100 MB / request | Files ≤ 90 MB upload in one `PUT`; larger files stream in 8 MB R2 multipart chunks |
| **D1 Storage** | 5 GB | Millions of video metadata rows |

Need to free up space? Delete any recording via the authenticated API:

```bash
# List recent recordings
curl -H "Authorization: Bearer $UPLOAD_TOKEN" https://<your-worker>.workers.dev/api/videos

# Delete one recording from both R2 and D1
curl -X DELETE -H "Authorization: Bearer $UPLOAD_TOKEN" https://<your-worker>.workers.dev/api/videos/<id>
```

---

## Build from source (macOS)

Requirements: macOS 12.3+ (Apple Silicon), Rust (`rustup`, toolchain pinned in `rust-toolchain.toml`), Node.js 20+ (for fetching prebuilt FFmpeg/ONNX native deps), and Git.

```bash
git clone https://github.com/aryankeluskar/sync.git
cd sync

# Builds patched GPUI checkout, fetches native deps, compiles --release,
# bundles dist/Sync.app, and creates dist/Sync-0.1.0-arm64.dmg
./scripts/build-macos-app.sh
```

To sign locally with your own Apple Development certificate so macOS permissions persist across rebuilds:

```bash
APPLE_SIGNING_IDENTITY="Apple Development: you@example.com" ./scripts/build-macos-app.sh
```

---

## FAQ

**Why not just use Cap's official binary?**  
Cap's prebuilt `.app` uses a commercial license for work use, while Cap's source tree is AGPLv3. Sync compiles cleanly from the AGPLv3 source (`cap-v0.7.1`) and swaps the cloud backend for a 230-line Cloudflare Worker you own completely.

**Are my links private?**  
Links use random 128-bit hex IDs (`/v/<32-hex-chars>`) and serve `<meta name="robots" content="noindex">`, just like unlisted Loom/YouTube links. Uploads, listing, health checks, and deletes all require your `UPLOAD_TOKEN` (verified with constant-time SHA-256 comparison).

**Where is my Sync Share config stored?**  
`~/Library/Application Support/so.sync.desktop/sync.env` with `0600` permissions (owner read/write only).

---

## License & Attribution

Sync is an open-source fork of [Cap](https://github.com/CapSoftware/Cap) (`cap-v0.7.1`), copyright Cap Software, Inc.

- `crates/cap-camera*` and `crates/scap-*` are licensed under the **MIT License** ([`licenses/LICENSE-MIT`](licenses/LICENSE-MIT)).
- Everything else in this repository — including `apps/desktop-gpui/` and `worker/` — is licensed under **AGPLv3** ([`LICENSE`](LICENSE)). See [`NOTICE.md`](NOTICE.md) for details.
