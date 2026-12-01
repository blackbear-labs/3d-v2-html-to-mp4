#!/usr/bin/env node
/**
 * render.mjs
 * ------------------------------------------------------------------
 * Merender index.html frame demi frame menjadi MP4 (default 1080x1920, 30 fps).
 *
 *   1. baca build/storyboard.json  -> totalDuration
 *   2. jalankan HTTP server statis di port acak (aset lokal seperti .glb
 *      tidak kena CORS file://)
 *   3. buka http://127.0.0.1:<port>/index.html?render=1 dengan Playwright Chromium
 *      (ANGLE + SwiftShader, tanpa GPU asli)
 *   4. untuk tiap frame panggil window.__renderAt(t) lalu screenshot (JPEG q95 —
 *      PNG terlalu lambat: ~2 s/frame vs ~0.2 s) dan pipe langsung ke ffmpeg,
 *      digabung build/audio_master.wav
 *   5. tulis dist/output.mp4 (libx264, crf 20, yuv420p, faststart)
 *
 * Pemakaian:
 *   node scripts/render.mjs
 *   node scripts/render.mjs --width 720 --height 1280 --fps 24 --limit 60
 *
 * Variabel lingkungan: WIDTH, HEIGHT, FPS, OUT, MAX_FRAMES, SKIP_AUDIO, CRF, PRESET
 */
import http from 'node:http';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, resolve, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const cli = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  if (i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  return fallback;
};
const flag = (name) => process.argv.includes(`--${name}`);

const WIDTH = Math.round(Number(cli('width', process.env.WIDTH || 1080)));
const HEIGHT = Math.round(Number(cli('height', process.env.HEIGHT || 1920)));
const FPS = Number(cli('fps', process.env.FPS || 30));
const CRF = String(cli('crf', process.env.CRF || 20));
const PRESET = String(cli('preset', process.env.PRESET || 'medium'));
const LIMIT = Number(cli('limit', process.env.MAX_FRAMES || 0)) || 0;
const START_SEC = Number(cli('start', process.env.START_SEC || 0)) || 0;
const USE_PNG = flag('png') || process.env.FRAME_FORMAT === 'png';
const OUT = resolve(ROOT, cli('out', process.env.OUT || 'dist/output.mp4'));
const STORYBOARD = resolve(ROOT, 'build/storyboard.json');
const AUDIO = resolve(ROOT, 'build/audio_master.wav');
const SKIP_AUDIO = flag('no-audio') || process.env.SKIP_AUDIO === '1';
const FFMPEG = process.env.FFMPEG || 'ffmpeg';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.hdr': 'image/vnd.radiance',
  '.exr': 'image/aces',
  '.ktx2': 'image/ktx2',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
};

const fmtTime = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${(s % 60).toFixed(1).padStart(4, '0')}`;

function startStaticServer(root) {
  const server = http.createServer((req, res) => {
    let filePath;
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      let pathname = decodeURIComponent(url.pathname);
      if (pathname.endsWith('/')) pathname += 'index.html';
      filePath = resolve(root, '.' + pathname);
    } catch {
      res.writeHead(400).end('bad request');
      return;
    }
    if (!filePath.startsWith(root + sep) && filePath !== root) {
      res.writeHead(403).end('forbidden');
      return;
    }
    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
      res.writeHead(404).end('not found');
      return;
    }
    const stat = statSync(filePath);
    res.writeHead(200, {
      'Content-Type': MIME[extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    });
    createReadStream(filePath).pipe(res);
  });

  return new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolvePromise(server));
  });
}

async function main() {
  if (!existsSync(STORYBOARD)) {
    throw new Error('build/storyboard.json tidak ada — jalankan: node scripts/extract_storyboard.mjs');
  }
  const { readFileSync } = await import('node:fs');
  const storyboard = JSON.parse(readFileSync(STORYBOARD, 'utf8'));
  const totalMs = Math.round(Number(storyboard.totalDuration) || 0);
  if (totalMs <= 0) throw new Error('totalDuration tidak valid pada storyboard.json');

  const htmlPath = resolve(ROOT, 'index.html');
  if (storyboard.source?.sha256 && existsSync(htmlPath)) {
    const current = createHash('sha256').update(readFileSync(htmlPath)).digest('hex');
    if (current !== storyboard.source.sha256) {
      console.warn('⚠ build/storyboard.json lebih lama dari index.html — jalankan ulang extract_storyboard.mjs.');
    }
  }

  const useAudio = !SKIP_AUDIO;
  if (useAudio && !existsSync(AUDIO)) {
    throw new Error('build/audio_master.wav tidak ada — jalankan: python scripts/gen_tts.py');
  }

  const totalFramesAll = Math.round((totalMs / 1000) * FPS);
  const startFrame = Math.min(totalFramesAll - 1, Math.round(START_SEC * FPS));
  const totalFrames = LIMIT > 0
    ? Math.min(LIMIT, totalFramesAll - startFrame)
    : totalFramesAll - startFrame;
  if (totalFrames <= 0) throw new Error('tidak ada frame untuk dirender');

  mkdirSync(dirname(OUT), { recursive: true });

  console.log(`▸ render ${WIDTH}x${HEIGHT} @ ${FPS} fps`);
  console.log(`  durasi   : ${fmtTime(totalMs / 1000)} · ${totalFrames} frame`);
  console.log(`  sumber   : ${storyboard.source?.title || 'index.html'}`);
  console.log(`  audio    : ${useAudio ? 'build/audio_master.wav' : 'tanpa audio'}`);

  const server = await startStaticServer(ROOT);
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/index.html?render=1`;

  const browser = await chromium.launch({
    args: [
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
      '--disable-dev-shm-usage',
      '--hide-scrollbars',
      '--mute-audio',
      '--disable-lcd-text',
    ],
  });

  const pageErrors = [];
  let ffmpeg = null;

  try {
    const context = await browser.newContext({
      viewport: { width: WIDTH, height: HEIGHT },
      deviceScaleFactor: 1,
      reducedMotion: 'no-preference',
    });
    const page = await context.newPage();
    page.setDefaultTimeout(180_000);
    page.setDefaultNavigationTimeout(180_000);
    // Screenshot lewat CDP ~5x lebih cepat daripada page.screenshot() pada scene berat
    // (page.screenshot menunggu stabilisasi compositor, 3-4 s/frame di SwiftShader).
    const cdp = await context.newCDPSession(page);

    page.on('pageerror', (err) => {
      pageErrors.push(String(err && err.message ? err.message : err));
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.error('  [page]', msg.text());
    });

    console.log(`  URL      : ${url}`);
    await page.goto(url, { waitUntil: 'load', timeout: 120_000 });

    await page.waitForFunction(() => typeof window.__renderAt === 'function', null, { timeout: 120_000 })
      .catch(() => {
        throw new Error(
          'window.__renderAt tidak tersedia. Jalankan autoclaw/publish.sh agar hook render disuntikkan otomatis.'
        );
      });

    await page.evaluate(async () => {
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
      window.__autoclawFPS = window.__autoclawFPS || 30;
    });
    await page.evaluate((fps) => { window.__autoclawFPS = fps; }, FPS);

    // beri satu frame supaya layout/CSS transisi stabil sebelum frame pertama
    await page.evaluate(() => window.__renderAt(0));
    await page.waitForTimeout(250);

    const ffArgs = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'image2pipe', '-vcodec', USE_PNG ? 'png' : 'mjpeg', '-r', String(FPS), '-i', '-',
    ];
    if (useAudio) ffArgs.push('-i', AUDIO);
    ffArgs.push(
      '-c:v', 'libx264', '-preset', PRESET, '-crf', CRF,
      '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-level', '4.2',
      '-movflags', '+faststart',
    );
    if (useAudio) ffArgs.push('-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-shortest');
    else ffArgs.push('-an');
    ffArgs.push(OUT);

    ffmpeg = spawn(FFMPEG, ffArgs, { stdio: ['pipe', 'inherit', 'inherit'] });
    ffmpeg.on('error', (err) => { pageErrors.push(`ffmpeg: ${err.message}`); });

    let firstFrameHash = null;
    let midFrameHash = null;
    const midIndex = Math.floor(totalFrames / 2);
    const started = Date.now();

    for (let i = 0; i < totalFrames; i++) {
      const frameIndex = startFrame + i;
      const tMs = Math.round((frameIndex / FPS) * 1000);
      await page.evaluate((ms) => window.__renderAt(ms), tMs);

      const shot = await cdp.send('Page.captureScreenshot', {
        format: USE_PNG ? 'png' : 'jpeg',
        ...(USE_PNG ? {} : { quality: 95 }),
        fromSurface: true,
        captureBeyondViewport: false,
      });
      const buffer = Buffer.from(shot.data, 'base64');
      if (i === 0) firstFrameHash = createHash('sha1').update(buffer).digest('hex');
      if (i === midIndex) midFrameHash = createHash('sha1').update(buffer).digest('hex');

      if (ffmpeg.exitCode !== null) throw new Error(`ffmpeg berhenti lebih awal (exit ${ffmpeg.exitCode})`);
      if (!ffmpeg.stdin.write(buffer)) await once(ffmpeg.stdin, 'drain');

      if (i % 30 === 0 || i === totalFrames - 1) {
        const elapsed = (Date.now() - started) / 1000;
        const fpsNow = (i + 1) / Math.max(0.001, elapsed);
        const eta = (totalFrames - i - 1) / Math.max(0.001, fpsNow);
        process.stdout.write(
          `\r  frame ${String(i + 1).padStart(5)}/${totalFrames}` +
          `  ${fpsNow.toFixed(1)} fps  ETA ${fmtTime(eta)}   `
        );
      }
    }
    process.stdout.write('\n');

    if (firstFrameHash && midFrameHash && firstFrameHash === midFrameHash && totalFrames > 4) {
      console.warn('⚠ frame awal dan tengah identik — hook render mungkin tidak menggerakkan scene.');
    }

    ffmpeg.stdin.end();
    const [code] = await once(ffmpeg, 'close');
    if (code !== 0) throw new Error(`ffmpeg keluar dengan kode ${code}`);

    if (!existsSync(OUT)) throw new Error('output MP4 tidak terbentuk');

    const sizeMb = statSync(OUT).size / (1024 * 1024);
    const seconds = (Date.now() - started) / 1000;
    console.log(`✔ selesai: ${OUT.replace(ROOT + sep, '')} · ${sizeMb.toFixed(1)} MB · ${fmtTime(seconds)}`);
    if (pageErrors.length) {
      console.warn(`⚠ ${pageErrors.length} error dari halaman (frame tetap dirender):`);
      for (const err of pageErrors.slice(0, 5)) console.warn('  ·', err);
    }
  } finally {
    if (ffmpeg && ffmpeg.exitCode === null) ffmpeg.kill('SIGKILL');
    await browser.close().catch(() => {});
    await new Promise((r) => server.close(r));
  }
}

main().catch((err) => {
  console.error(`\n✖ render gagal: ${err.message}`);
  process.exit(1);
});
