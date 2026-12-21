interface Env {
  DB: D1Database;
  VIDEOS: R2Bucket;
  UPLOAD_TOKEN: string;
}

type VideoRow = {
  id: string;
  title: string;
  bytes: number | null;
  created_at: string;
  ready: number;
  upload_id: string | null;
  parts: string | null;
};

type Part = { partNumber: number; etag: string };

const KEY = (id: string) => `videos/${id}.mp4`;
const REPO_URL = "https://github.com/aryankeluskar/sync";

let schemaReady = false;

async function ensureSchema(db: D1Database): Promise<void> {
  if (schemaReady) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS videos (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        bytes INTEGER,
        created_at TEXT NOT NULL,
        ready INTEGER NOT NULL DEFAULT 0,
        upload_id TEXT,
        parts TEXT
      )`,
    )
    .run();
  schemaReady = true;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const videoPage = url.pathname.match(/^\/v\/([0-9a-f]{32})$/);
    const videoFile = url.pathname.match(/^\/v\/([0-9a-f]{32})\/video$/);
    const oneVideo = url.pathname.match(/^\/api\/videos\/([0-9a-f]{32})$/);
    const part = url.pathname.match(/^\/api\/videos\/([0-9a-f]{32})\/parts\/(\d+)$/);
    const complete = url.pathname.match(/^\/api\/videos\/([0-9a-f]{32})\/complete$/);

    if (request.method === "GET" && url.pathname === "/") {
      const accept = request.headers.get("accept") ?? "";
      if (accept.includes("text/html")) {
        return landingPage();
      }
      return text("Sync is up. Open a /v/ link to watch a recording.", 200);
    }

    if (request.method === "GET" && url.pathname === "/api/health") {
      if (!(await allowed(request, env))) return text("unauthorized", 401);
      await ensureSchema(env.DB);
      const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM videos WHERE ready = 1").first<{ n: number }>();
      return Response.json({
        ok: true,
        service: "sync-share",
        videos: count?.n ?? 0,
      });
    }

    if (request.method === "GET" && videoPage) {
      await ensureSchema(env.DB);
      return page(env, videoPage[1], url);
    }

    if ((request.method === "GET" || request.method === "HEAD") && videoFile) {
      await ensureSchema(env.DB);
      return file(request, env, videoFile[1]);
    }

    if (request.method === "GET" && url.pathname === "/api/videos") {
      if (!(await allowed(request, env))) return text("unauthorized", 401);
      await ensureSchema(env.DB);
      return listVideos(env, url);
    }

    if (request.method === "POST" && url.pathname === "/api/videos") {
      if (!(await allowed(request, env))) return text("unauthorized", 401);
      await ensureSchema(env.DB);
      return create(request, env, url);
    }

    if (request.method === "PUT" && oneVideo) {
      if (!(await allowed(request, env))) return text("unauthorized", 401);
      await ensureSchema(env.DB);
      return putWhole(request, env, oneVideo[1]);
    }

    if (request.method === "DELETE" && oneVideo) {
      if (!(await allowed(request, env))) return text("unauthorized", 401);
      await ensureSchema(env.DB);
      return removeVideo(env, oneVideo[1]);
    }

    if (request.method === "POST" && part) {
      if (!(await allowed(request, env))) return text("unauthorized", 401);
      await ensureSchema(env.DB);
      return putPart(request, env, part[1], Number(part[2]));
    }

    if (request.method === "POST" && complete) {
      if (!(await allowed(request, env))) return text("unauthorized", 401);
      await ensureSchema(env.DB);
      return finish(env, complete[1], url);
    }

    return text("not found", 404);
  },
};

async function allowed(request: Request, env: Env): Promise<boolean> {
  const token = env.UPLOAD_TOKEN;
  if (!token) return false;
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) return false;
  const provided = header.slice("Bearer ".length);
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(token)),
  ]);
  return (crypto.subtle as SubtleCrypto & { timingSafeEqual(a: ArrayBuffer, b: ArrayBuffer): boolean }).timingSafeEqual(
    a,
    b,
  );
}

async function listVideos(env: Env, url: URL): Promise<Response> {
  const limitParam = Number(url.searchParams.get("limit") ?? "50");
  const limit = Number.isInteger(limitParam) ? Math.min(Math.max(limitParam, 1), 200) : 50;
  const result = await env.DB.prepare(
    "SELECT id, title, bytes, created_at FROM videos WHERE ready = 1 ORDER BY created_at DESC LIMIT ?",
  )
    .bind(limit)
    .all<Pick<VideoRow, "id" | "title" | "bytes" | "created_at">>();
  return Response.json({
    videos: (result.results ?? []).map((item) => ({
      ...item,
      watchUrl: `${url.origin}/v/${item.id}`,
    })),
  });
}

async function create(request: Request, env: Env, url: URL): Promise<Response> {
  const body = (await request.json().catch(() => null)) as { title?: unknown } | null;
  const title =
    typeof body?.title === "string" && body.title.trim() ? body.title.trim().slice(0, 200) : "Recording";
  const id = [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const multipart = await env.VIDEOS.createMultipartUpload(KEY(id), {
    httpMetadata: { contentType: "video/mp4" },
  });
  await env.DB.prepare(
    "INSERT INTO videos (id, title, created_at, ready, upload_id, parts) VALUES (?, ?, ?, 0, ?, '[]')",
  )
    .bind(id, title, new Date().toISOString(), multipart.uploadId)
    .run();
  return Response.json({
    id,
    watchUrl: `${url.origin}/v/${id}`,
    uploadUrl: `${url.origin}/api/videos/${id}`,
  });
}

async function row(env: Env, id: string): Promise<VideoRow | null> {
  return env.DB.prepare(
    "SELECT id, title, bytes, created_at, ready, upload_id, parts FROM videos WHERE id = ?",
  )
    .bind(id)
    .first<VideoRow>();
}

async function putWhole(request: Request, env: Env, id: string): Promise<Response> {
  const video = await row(env, id);
  if (!video || video.ready || !video.upload_id) return text("not found", 404);
  if (!request.body) return text("empty body", 400);
  const upload = env.VIDEOS.resumeMultipartUpload(KEY(id), video.upload_id);
  const uploaded = await upload.uploadPart(1, request.body);
  const object = await upload.complete([{ partNumber: 1, etag: uploaded.etag }]);
  await env.DB.prepare(
    "UPDATE videos SET ready = 1, bytes = ?, upload_id = NULL, parts = NULL WHERE id = ?",
  )
    .bind(object.size, id)
    .run();
  return Response.json({ id, bytes: object.size });
}

async function putPart(request: Request, env: Env, id: string, partNumber: number): Promise<Response> {
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) return text("bad part", 400);
  const video = await row(env, id);
  if (!video || video.ready || !video.upload_id) return text("not found", 404);
  if (!request.body) return text("empty body", 400);
  const upload = env.VIDEOS.resumeMultipartUpload(KEY(id), video.upload_id);
  const uploaded = await upload.uploadPart(partNumber, request.body);
  const parts = JSON.parse(video.parts || "[]") as Part[];
  const next = parts.filter((item) => item.partNumber !== partNumber);
  next.push({ partNumber, etag: uploaded.etag });
  next.sort((a, b) => a.partNumber - b.partNumber);
  await env.DB.prepare("UPDATE videos SET parts = ? WHERE id = ?")
    .bind(JSON.stringify(next), id)
    .run();
  return Response.json({ partNumber, etag: uploaded.etag });
}

async function finish(env: Env, id: string, url: URL): Promise<Response> {
  const video = await row(env, id);
  if (!video || (!video.upload_id && !video.ready)) return text("not found", 404);
  if (video.ready) return Response.json({ id, watchUrl: `${url.origin}/v/${id}`, bytes: video.bytes });
  const parts = JSON.parse(video.parts || "[]") as Part[];
  if (parts.length === 0) return text("no parts", 400);
  const upload = env.VIDEOS.resumeMultipartUpload(KEY(id), video.upload_id!);
  const object = await upload.complete(parts);
  await env.DB.prepare(
    "UPDATE videos SET ready = 1, bytes = ?, upload_id = NULL, parts = NULL WHERE id = ?",
  )
    .bind(object.size, id)
    .run();
  return Response.json({ id, bytes: object.size, watchUrl: `${url.origin}/v/${id}` });
}

async function removeVideo(env: Env, id: string): Promise<Response> {
  const video = await row(env, id);
  if (!video) return text("not found", 404);
  if (video.upload_id && !video.ready) {
    await env.VIDEOS.resumeMultipartUpload(KEY(id), video.upload_id).abort().catch(() => {});
  }
  await env.VIDEOS.delete(KEY(id)).catch(() => {});
  await env.DB.prepare("DELETE FROM videos WHERE id = ?").bind(id).run();
  return Response.json({ deleted: true, id });
}

function landingPage(): Response {
  const html = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sync</title>
<style>
  :root { --bg: #f6f7f9; --surface: #ffffff; --ink: #0f172a; --muted: #526074; --line: #e2e8f0; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #090b0f; --surface: #11151d; --ink: #f1f5f9; --muted: #94a3b8; --line: #232b38; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: var(--bg); color: var(--ink); font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif; }
  main { width: 100%; max-width: 480px; padding: 28px; background: var(--surface); border: 1px solid var(--line); border-radius: 12px; }
  .mark { display: inline-flex; align-items: center; gap: 8px; font-weight: 600; letter-spacing: -0.02em; margin: 0 0 14px; }
  .dot { width: 8px; height: 8px; border-radius: 999px; background: #10b981; }
  h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; letter-spacing: -0.025em; }
  p { margin: 0 0 16px; color: var(--muted); }
  a { color: var(--ink); text-underline-offset: 3px; }
</style>
<main>
  <p class="mark"><span class="dot"></span>sync</p>
  <h1>Self-hosted share server is up.</h1>
  <p>Open a <code>/v/&lt;id&gt;</code> link to watch a recording, or configure this Worker URL in the Sync desktop app.</p>
  <a href="${REPO_URL}" rel="noopener noreferrer">github.com/aryankeluskar/sync</a>
</main>
</html>`;
  return new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

async function page(env: Env, id: string, url: URL): Promise<Response> {
  const video = await row(env, id);
  if (!video || !video.ready) return text("not found", 404);
  const title = escapeHtml(video.title);
  const watchUrl = `${url.origin}/v/${id}`;
  const videoUrl = `${url.origin}/v/${id}/video`;
  const sizeLabel = video.bytes ? formatBytes(video.bytes) : "";
  const createdIso = escapeHtml(video.created_at);
  const downloadName = escapeHtml(safeFilename(video.title));
  const description = sizeLabel
    ? `Watch ${video.title} (${sizeLabel}) — recorded with Sync, streamed from Cloudflare R2.`
    : `Watch ${video.title} — recorded with Sync, streamed from Cloudflare R2.`;

  const html = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title} — Sync</title>
<meta property="og:title" content="${title}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:type" content="video.other">
<meta property="og:url" content="${escapeHtml(watchUrl)}">
<meta property="og:video" content="${escapeHtml(videoUrl)}">
<meta property="og:video:type" content="video/mp4">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="${title}">
<meta name="twitter:description" content="${escapeHtml(description)}">
<style>
  :root {
    --bg: #f4f6fa;
    --surface: #ffffff;
    --ink: #0f172a;
    --muted: #64748b;
    --line: #e2e8f0;
    --pill: #f1f5f9;
    --pill-active: #0f172a;
    --pill-active-fg: #ffffff;
    --accent: #0562ef;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #090b0f;
      --surface: #11151d;
      --ink: #f1f5f9;
      --muted: #94a3b8;
      --line: #232b38;
      --pill: #1a2130;
      --pill-active: #f1f5f9;
      --pill-active-fg: #090b0f;
      --accent: #3b82f6;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--ink);
    font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .wrap {
    max-width: 1040px;
    margin: 0 auto;
    padding: 24px 20px 56px;
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 16px;
  }
  .brand {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 14px;
    font-weight: 600;
    letter-spacing: -0.02em;
    color: var(--ink);
    text-decoration: none;
  }
  .meta {
    font-size: 13px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  .card {
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: 12px;
    overflow: hidden;
  }
  .stage {
    background: #05070b;
    aspect-ratio: 16 / 9;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  video {
    width: 100%;
    height: 100%;
    max-height: 76vh;
    display: block;
    background: #05070b;
  }
  .bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    padding: 16px 20px;
    border-top: 1px solid var(--line);
  }
  h1 {
    margin: 0;
    font-size: 17px;
    font-weight: 600;
    letter-spacing: -0.02em;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .speeds {
    display: inline-flex;
    align-items: center;
    background: var(--pill);
    padding: 3px;
    border-radius: 8px;
    gap: 2px;
  }
  .speed-btn, .action-btn {
    appearance: none;
    border: 1px solid transparent;
    background: transparent;
    color: var(--ink);
    font: inherit;
    font-size: 13px;
    font-weight: 500;
    line-height: 1;
    padding: 6px 10px;
    border-radius: 6px;
    cursor: pointer;
    text-decoration: none;
    transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
  }
  .speed-btn { color: var(--muted); padding: 6px 8px; }
  .speed-btn[aria-pressed="true"] {
    background: var(--pill-active);
    color: var(--pill-active-fg);
  }
  .action-btn {
    background: var(--pill);
    border-color: var(--line);
    padding: 8px 12px;
  }
  .action-btn:hover { border-color: var(--muted); }
  footer {
    margin-top: 14px;
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 8px;
    font-size: 12px;
    color: var(--muted);
  }
  footer a { color: var(--muted); text-underline-offset: 3px; }
  footer a:hover { color: var(--ink); }
</style>
<div class="wrap">
  <header>
    <a class="brand" href="${REPO_URL}" rel="noopener noreferrer">sync</a>
    <span class="meta" id="meta-line" data-created="${createdIso}" data-size="${escapeHtml(sizeLabel)}">${escapeHtml(sizeLabel)}</span>
  </header>
  <main class="card">
    <div class="stage">
      <video id="player" controls playsinline preload="metadata" src="/v/${id}/video"></video>
    </div>
    <div class="bar">
      <h1>${title}</h1>
      <div class="actions">
        <div class="speeds" role="group" aria-label="Playback speed">
          <button type="button" class="speed-btn" data-rate="1" aria-pressed="true">1&times;</button>
          <button type="button" class="speed-btn" data-rate="1.25" aria-pressed="false">1.25&times;</button>
          <button type="button" class="speed-btn" data-rate="1.5" aria-pressed="false">1.5&times;</button>
          <button type="button" class="speed-btn" data-rate="2" aria-pressed="false">2&times;</button>
        </div>
        <button type="button" class="action-btn" id="copy-btn">Copy link</button>
        <a class="action-btn" href="/v/${id}/video" download="${downloadName}">Download</a>
      </div>
    </div>
  </main>
  <footer>
    <span>Shortcuts: Space play/pause &middot; J/L &plusmn;10s &middot; F fullscreen &middot; M mute</span>
    <span>Recorded with <a href="${REPO_URL}" rel="noopener noreferrer">Sync</a> &middot; Streamed via Cloudflare R2</span>
  </footer>
</div>
<script>
  const video = document.getElementById("player");
  const buttons = [...document.querySelectorAll(".speed-btn")];
  const savedRate = Number(localStorage.getItem("sync-rate") || "1");
  function setRate(rate) {
    video.playbackRate = rate;
    localStorage.setItem("sync-rate", String(rate));
    for (const btn of buttons) {
      btn.setAttribute("aria-pressed", String(Number(btn.dataset.rate) === rate));
    }
  }
  if ([1, 1.25, 1.5, 2].includes(savedRate)) setRate(savedRate);
  for (const btn of buttons) {
    btn.addEventListener("click", () => setRate(Number(btn.dataset.rate)));
  }
  const copyBtn = document.getElementById("copy-btn");
  copyBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      copyBtn.textContent = "Copied";
      setTimeout(() => { copyBtn.textContent = "Copy link"; }, 1600);
    } catch {
      prompt("Copy link:", location.href);
    }
  });
  const meta = document.getElementById("meta-line");
  if (meta?.dataset.created) {
    const dt = new Date(meta.dataset.created);
    if (!Number.isNaN(dt.getTime())) {
      const formatted = dt.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
      meta.textContent = meta.dataset.size ? formatted + " \u00b7 " + meta.dataset.size : formatted;
    }
  }
  document.addEventListener("keydown", (e) => {
    if (e.target && ["INPUT", "TEXTAREA", "BUTTON"].includes(e.target.tagName)) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.code === "Space") { e.preventDefault(); video.paused ? video.play() : video.pause(); }
    else if (e.key === "j" || e.key === "J") { video.currentTime = Math.max(0, video.currentTime - 10); }
    else if (e.key === "l" || e.key === "L") { video.currentTime = Math.min(video.duration || 0, video.currentTime + 10); }
    else if (e.key === "m" || e.key === "M") { video.muted = !video.muted; }
    else if (e.key === "f" || e.key === "F") {
      document.fullscreenElement ? document.exitFullscreen() : video.requestFullscreen?.();
    }
  });
</script>
</html>`;
  return new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

async function file(request: Request, env: Env, id: string): Promise<Response> {
  const video = await row(env, id);
  if (!video || !video.ready) return text("not found", 404);
  const head = await env.VIDEOS.head(KEY(id));
  if (!head) return text("not found", 404);

  const parsed = parseRange(request.headers.get("range"), head.size);
  if (parsed === "unsatisfiable") {
    return new Response("range not satisfiable", {
      status: 416,
      headers: { "content-range": `bytes */${head.size}`, "accept-ranges": "bytes" },
    });
  }

  const headers = new Headers();
  head.writeHttpMetadata(headers);
  headers.set("etag", head.httpEtag);
  headers.set("accept-ranges", "bytes");
  headers.set("content-type", "video/mp4");
  headers.set("cache-control", "public, max-age=31536000, immutable");

  if (request.method === "HEAD") {
    if (parsed) {
      headers.set("content-range", `bytes ${parsed.start}-${parsed.end}/${head.size}`);
      headers.set("content-length", String(parsed.end - parsed.start + 1));
      return new Response(null, { status: 206, headers });
    }
    headers.set("content-length", String(head.size));
    return new Response(null, { status: 200, headers });
  }

  const object = parsed
    ? await env.VIDEOS.get(KEY(id), {
        range: { offset: parsed.start, length: parsed.end - parsed.start + 1 },
      })
    : await env.VIDEOS.get(KEY(id));
  if (!object) return text("not found", 404);

  if (parsed) {
    headers.set("content-range", `bytes ${parsed.start}-${parsed.end}/${head.size}`);
    headers.set("content-length", String(parsed.end - parsed.start + 1));
    return new Response(object.body, { status: 206, headers });
  }
  headers.set("content-length", String(head.size));
  return new Response(object.body, { headers });
}

function parseRange(
  header: string | null,
  size: number,
): { start: number; end: number } | "unsatisfiable" | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const startText = match[1];
  const endText = match[2];
  if (startText === "" && endText === "") return null;
  if (startText === "") {
    const suffix = Number(endText);
    if (!Number.isInteger(suffix) || suffix <= 0) return "unsatisfiable";
    const start = Math.max(0, size - suffix);
    return { start, end: size - 1 };
  }
  const start = Number(startText);
  const end = endText === "" ? size - 1 : Number(endText);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || start >= size) {
    return "unsatisfiable";
  }
  return { start, end: Math.min(end, size - 1) };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function safeFilename(title: string): string {
  const clean = title.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
  return `${clean || "sync-recording"}.mp4`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

function text(message: string, status: number): Response {
  return new Response(message, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}
