// BHRT time-shift buffer server.
// Continuously downloads the live HLS stream to disk and re-serves it with a
// configurable delay, so a flaky/slow origin never stalls playback: each
// segment gets the whole delay window for retries instead of the origin's
// ~16s live window.
//
// Zero dependencies — Node 22+ (built-in fetch).
//
// Env:
//   SOURCE_URL   master or media playlist (default: BHRT HD)
//   PORT         http port            (default 8754)
//   DELAY        default delay, sec   (default 120)
//   MAX_BUFFER   buffer span, sec     (default 10800 = 3h, ~630 MB/h at 1.4 Mbps)
//   BUFFER_DIR   segment directory    (default ./buffer)

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

const SOURCE_URL = process.env.SOURCE_URL ?? 'https://bhrtstream.bhtelecom.ba/bhrtportal_hd.m3u8';
const PORT = Number(process.env.PORT ?? 8754);
const DEFAULT_DELAY = Number(process.env.DELAY ?? 120);
const MAX_BUFFER = Number(process.env.MAX_BUFFER ?? 10800);
const BUFFER_DIR = process.env.BUFFER_DIR ?? path.join(ROOT, 'buffer');

const POLL_MS = 1000;          // playlist poll interval
const FETCH_TIMEOUT_MS = 8000; // per-request timeout
const RETRY_DELAY_MS = 1000;   // wait between segment retry attempts
const MAX_ATTEMPTS = 4;        // per segment — origin keeps ~16s window, more is futile
const WORKERS = 3;             // parallel segment downloads (origin throttles per connection)
const LIVE_WINDOW = 12;        // segments per generated playlist

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125 Safari/537.36',
  'Referer': 'https://www.bhrt.ba/',
};

// ---------------------------------------------------------------------------
// State

/** Ordered list of buffered segments: { seq, duration, file, discont, t } */
const segments = [];
const haveSeq = new Set();   // downloaded
const failedSeq = new Set(); // gave up — don't re-enqueue
const queue = new Map();     // seq -> entry, pending download
const inFlight = new Set();  // seq currently downloading — poll must not re-enqueue
let activeWorkers = 0;
const stats = {
  started: Date.now(),
  playlistPolls: 0,
  playlistErrors: 0,
  segmentsOk: 0,
  segmentsFailed: 0,
  retries: 0,
  lastPollAt: 0,
  lastError: null,
};
let mediaUrl = null; // resolved variant playlist URL

// ---------------------------------------------------------------------------
// Helpers

function log(...args) {
  console.log(new Date().toISOString().slice(11, 19), ...args);
}

async function get(url, asText) {
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return asText ? res.text() : Buffer.from(await res.arrayBuffer());
}

function parseMediaPlaylist(text, baseUrl) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  let mediaSeq = 0;
  let duration = 0;
  let discont = false;
  const out = [];
  for (const line of lines) {
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) mediaSeq = Number(line.split(':')[1]);
    else if (line.startsWith('#EXTINF:')) duration = parseFloat(line.split(':')[1]);
    else if (line === '#EXT-X-DISCONTINUITY') discont = true;
    else if (!line.startsWith('#')) {
      out.push({ seq: mediaSeq + out.length, duration, discont, url: new URL(line, baseUrl).href });
      discont = false;
    }
  }
  return out;
}

async function resolveMediaUrl() {
  const text = await get(SOURCE_URL, true);
  if (text.includes('#EXTINF')) return SOURCE_URL; // already a media playlist
  // Master playlist: pick highest-bandwidth variant.
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  let best = null;
  let bestBw = -1;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
    const bw = Number(/BANDWIDTH=(\d+)/.exec(lines[i])?.[1] ?? 0);
    const uri = lines.slice(i + 1).find((l) => !l.startsWith('#'));
    if (uri && bw > bestBw) { bestBw = bw; best = new URL(uri, SOURCE_URL).href; }
  }
  if (!best) throw new Error('no variant found in master playlist');
  return best;
}

// ---------------------------------------------------------------------------
// Downloader

async function downloadSegment(entry) {
  const file = path.join(BUFFER_DIR, `${entry.seq}.ts`);
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const buf = await get(entry.url, false);
      if (haveSeq.has(entry.seq)) return; // duplicate guard — never double-insert
      await fsp.writeFile(file, buf);
      // Workers complete out of order — insert sorted by seq.
      const seg = { seq: entry.seq, duration: entry.duration, file, discont: entry.discont, t: Date.now() };
      let i = segments.length;
      while (i > 0 && segments[i - 1].seq > seg.seq) i--;
      segments.splice(i, 0, seg);
      haveSeq.add(entry.seq);
      stats.segmentsOk++;
      return;
    } catch (err) {
      stats.retries++;
      if (attempt === MAX_ATTEMPTS) {
        failedSeq.add(entry.seq);
        stats.segmentsFailed++;
        stats.lastError = `seg ${entry.seq}: ${err.message}`;
        log(`segment ${entry.seq} FAILED after ${attempt} attempts: ${err.message}`);
        return;
      }
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    }
  }
}

// N parallel workers drain the queue lowest-seq-first. Parallelism matters:
// the origin paces each connection at roughly realtime, so a single
// sequential downloader can never recover lost ground.
function pumpQueue() {
  while (activeWorkers < WORKERS && queue.size) {
    const seq = Math.min(...queue.keys());
    const entry = queue.get(seq);
    queue.delete(seq);
    inFlight.add(seq);
    activeWorkers++;
    downloadSegment(entry).finally(() => {
      inFlight.delete(seq);
      activeWorkers--;
      pumpQueue();
    });
  }
}

async function prune() {
  let span = segments.reduce((s, x) => s + x.duration, 0);
  while (segments.length && span > MAX_BUFFER) {
    const old = segments.shift();
    haveSeq.delete(old.seq);
    span -= old.duration;
    fsp.unlink(old.file).catch(() => {});
  }
  // failedSeq only needs to cover the live window — drop stale entries.
  const floor = segments.length ? segments[0].seq : 0;
  for (const s of failedSeq) if (s < floor) failedSeq.delete(s);
}

async function pollLoop() {
  for (;;) {
    try {
      if (!mediaUrl) {
        mediaUrl = await resolveMediaUrl();
        log('media playlist:', mediaUrl);
      }
      stats.playlistPolls++;
      stats.lastPollAt = Date.now();
      const text = await get(mediaUrl, true);
      const live = parseMediaPlaylist(text, mediaUrl);
      const fresh = live.filter((e) =>
        !haveSeq.has(e.seq) && !failedSeq.has(e.seq) && !queue.has(e.seq) && !inFlight.has(e.seq));
      // Sequence reset upstream (encoder restart) → mark discontinuity.
      const newestSeq = segments.length ? segments[segments.length - 1].seq : -1;
      if (fresh.length && newestSeq >= 0 && fresh[fresh.length - 1].seq < newestSeq - 100) {
        log(`sequence reset: ${newestSeq} -> ${fresh[0].seq}`);
        fresh[0].discont = true;
        fresh.forEach((e, i) => { e.seq = newestSeq + 1 + i; });
      }
      for (const e of fresh) queue.set(e.seq, e);
      pumpQueue();
      await prune();
    } catch (err) {
      stats.playlistErrors++;
      stats.lastError = `playlist: ${err.message}`;
      mediaUrl = null; // re-resolve in case variant path changed
      log('playlist error:', err.message);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

// ---------------------------------------------------------------------------
// Playlist generation

function bufferSpan() {
  return segments.reduce((s, x) => s + x.duration, 0);
}

function buildPlaylist(delaySec) {
  if (!segments.length) return null;
  // Delay is anchored to arrival wall-clock time: serve only segments that
  // arrived more than `delaySec` ago. The window then advances in real time
  // even while the buffer is still shorter than the requested delay.
  const cutoff = Date.now() - delaySec * 1000;
  let end = -1;
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i].t <= cutoff) { end = i; break; }
  }
  if (end < 0) return null; // nothing old enough yet — caller 503s with ready-in info
  const start = Math.max(0, end - (LIVE_WINDOW - 1));
  const win = segments.slice(start, end + 1);
  const target = Math.ceil(Math.max(...win.map((s) => s.duration)));
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-TARGETDURATION:${target}`,
    `#EXT-X-MEDIA-SEQUENCE:${win[0].seq}`,
  ];
  for (let i = 0; i < win.length; i++) {
    const s = win[i];
    // Mark upstream discontinuities and any gap from failed segments.
    if (s.discont || (i > 0 && s.seq !== win[i - 1].seq + 1)) lines.push('#EXT-X-DISCONTINUITY');
    lines.push(`#EXTINF:${s.duration.toFixed(6)},`);
    lines.push(`/seg/${s.seq}.ts`);
  }
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// HTTP server

const MIME = { '.html': 'text/html; charset=utf-8', '.ts': 'video/mp2t', '.m3u8': 'application/vnd.apple.mpegurl' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  res.setHeader('Access-Control-Allow-Origin', '*');

  if (url.pathname === '/' || url.pathname === '/index.html') {
    const html = await fsp.readFile(path.join(ROOT, 'public', 'index.html'));
    res.writeHead(200, { 'Content-Type': MIME['.html'] });
    return res.end(html);
  }

  if (url.pathname === '/live.m3u8') {
    const delay = Math.max(0, Number(url.searchParams.get('delay') ?? DEFAULT_DELAY) || 0);
    const body = buildPlaylist(delay);
    if (!body) {
      // Oldest segment hasn't aged past the delay yet — report when it will.
      const oldest = segments[0];
      const readyIn = oldest ? Math.ceil(delay - (Date.now() - oldest.t) / 1000) : delay;
      res.writeHead(503, { 'Retry-After': String(Math.max(1, readyIn)), 'Cache-Control': 'no-store' });
      return res.end(`buffer filling, ready in ~${Math.max(1, readyIn)}s`);
    }
    res.writeHead(200, { 'Content-Type': MIME['.m3u8'], 'Cache-Control': 'no-store' });
    return res.end(body);
  }

  const seg = /^\/seg\/(\d+)\.ts$/.exec(url.pathname);
  if (seg) {
    const file = path.join(BUFFER_DIR, `${seg[1]}.ts`);
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': MIME['.ts'], 'Cache-Control': 'max-age=3600' });
    return fs.createReadStream(file).pipe(res);
  }

  if (url.pathname === '/status') {
    const newest = segments[segments.length - 1];
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({
      ...stats,
      uptimeSec: Math.round((Date.now() - stats.started) / 1000),
      bufferedSegments: segments.length,
      bufferedSec: Math.round(bufferSpan()),
      queueSize: queue.size,
      activeWorkers,
      newestSeq: newest?.seq ?? null,
      newestAgeSec: newest ? Math.round((Date.now() - newest.t) / 1000) : null,
      oldestAgeSec: segments[0] ? Math.round((Date.now() - segments[0].t) / 1000) : null,
      defaultDelaySec: DEFAULT_DELAY,
      maxBufferSec: MAX_BUFFER,
      source: SOURCE_URL,
    }, null, 2));
  }

  res.writeHead(404);
  res.end();
});

// ---------------------------------------------------------------------------
// Boot: clear stale segments from previous runs, then start.

fs.mkdirSync(BUFFER_DIR, { recursive: true });
for (const f of fs.readdirSync(BUFFER_DIR)) {
  if (f.endsWith('.ts')) fs.unlinkSync(path.join(BUFFER_DIR, f));
}

server.listen(PORT, '0.0.0.0', () => {
  log(`buffering ${SOURCE_URL}`);
  log(`player:  http://localhost:${PORT}/  (LAN: bind is 0.0.0.0)`);
  log(`stream:  http://localhost:${PORT}/live.m3u8?delay=${DEFAULT_DELAY}`);
});
pollLoop();
