# 3d-v2-html-to-mp4

Pipeline **fire-and-forget**: kirim satu file HTML Three.js (9:16), dapat MP4 + voice-over TTS.
Render berjalan di GitHub Actions; lokal tidak perlu menunggu apa pun.

```
episode.html ──publish.sh──► index.html ──push──► GitHub Actions
                                                   │
              ┌────────────────────────────────────┼───────────────────────────┐
              ▼                                    ▼                           ▼
   extract_storyboard.mjs  ──►  build/storyboard.json  ──►  gen_tts.py  ──►  build/audio_master.wav
                                                   │
                                                   ▼
                                       render.mjs (Playwright + ffmpeg)
                                                   │
                                                   ▼
                            dist/output.mp4  →  Artifact + Release `latest-render`
```

## Struktur

| Path | Fungsi |
| --- | --- |
| `index.html` | Episode aktif yang dirender (salinan dari file sumber). |
| `input/source.html` | Arsip file HTML asli yang terakhir dipublikasikan. |
| `assets/` | Aset lokal episode (`.glb`, tekstur, audio) — ikut ter-commit, memicu render. |
| `scripts/extract_storyboard.mjs` | Ekstrak `STORYBOARD` / `SEGMENTS` → `build/storyboard.json`. |
| `scripts/gen_tts.py` | edge-tts per segmen + SFX → `build/audio_master.wav`. |
| `scripts/render.mjs` | Playwright + ffmpeg → `dist/output.mp4`. |
| `autoclaw/publish.sh` | Satu perintah: salin HTML, suntik hook, commit, push. |
| `.github/workflows/render-mp4.yml` | Orkestrasi di runner Ubuntu. |

## Sekali setup

```bash
# 1. repo + dependency
npm install
python -m pip install edge-tts
npx playwright install chromium

# 2. buat repo GitHub dan push fondasi
gh repo create 3d-v2-html-to-mp4 --private --source=. --remote=origin --push

# 3. (opsional) cek pipeline lokal sebelum push
node scripts/extract_storyboard.mjs index.html
python scripts/gen_tts.py
node scripts/render.mjs
```

Workflow butuh permission `contents: write` (sudah diset di YAML) untuk membuat
Release `latest-render`. Tidak ada secret tambahan — `GITHUB_TOKEN` bawaan cukup.

## Publikasi episode

```bash
./autoclaw/publish.sh ~/Downloads/Nuklir.html
```

Yang terjadi: file disalin ke `index.html`, hook `window.__renderAt` disuntikkan bila
belum ada (adaptor untuk episode bergaya `SEGMENTS` + `seekTo`), CSS `?render=1`
ditambahkan, lalu `git commit` + `git push origin main`. **Skrip langsung keluar**
setelah push — render berjalan sendiri di Actions.

Hasil unduhan ada di:

- tab **Actions → run terakhir → Artifacts → `output-mp4`**
- halaman **Releases → `latest-render`** (satu tautan tetap, cocok dibuka dari HP)

## Kontrak file HTML

Minimal salah satu dari bentuk berikut:

```js
// format kanonik
const STORYBOARD = [
  { id: 'intro', title: 'Judul', subtitle: 'Narasi…', duration: 8, sfxTrigger: 'hook_impact' },
];

// format lama (didukung, dikonversi otomatis)
const DURATION = 65000;
const SEGMENTS = [{ start: 0, end: 13, title: '…', text: '…' }];
```

Hook yang diharapkan (kalau tidak ada, `publish.sh` menyuntikkan adaptor yang
memanggil `seekTo`/`updateWorld`/`updateCamera`/`renderer.render`):

```js
window.__renderAt = (ms) => { /* render satu frame deterministik */ };
```

Aset lokal (`./cashflow-core.glb`, tekstur, dll.) harus ada di repo — halaman
disajikan lewat HTTP server lokal, jadi tidak ada masalah CORS `file://`.

## Variabel

| Variabel | Default | Dipakai |
| --- | --- | --- |
| `WIDTH` / `HEIGHT` | `1080` / `1920` | `render.mjs`, workflow |
| `FPS` | `30` | `render.mjs`, workflow |
| `TTS_VOICE` | `id-ID-ArdiNeural` | `gen_tts.py`, workflow |
| `TTS_RATE` | `+0%` | `gen_tts.py` |
| `OUT` | `dist/output.mp4` | `render.mjs` |
| `MAX_FRAMES` | `0` (semua) | `render.mjs` — untuk uji cepat |
| `START_SEC` | `0` | `render.mjs` — mulai dari detik tertentu (debug) |
| `SKIP_AUDIO=1` | – | `render.mjs` |
| `PUBLISH_NO_PUSH=1` | – | `publish.sh` — commit lokal saja |

Menjalankan manual dengan parameter lain:

```
Actions → render-mp4 → Run workflow → isi width/height/fps/tts_voice
```

## Catatan teknis

- **Determinisme**: `window.__renderAt(t)` menghentikan loop animasi internal lalu
  merender satu frame pada waktu `t`, jadi hasil tidak bergantung pada kecepatan
  mesin runner. `publish.sh` memilih dua varian adaptor otomatis:
  *scene-graph* (episode dengan `updateWorld`/`SHOTS`, seperti `Nuklir.html`) dan
  *clock-driven* (episode dengan `setAnimationLoop` + `performance.now()`):
  callback loop ditangkap, jam `performance.now` divirtualkan, satu render per frame.
- **Capture**: screenshot lewat CDP `Page.captureScreenshot` (≈0,5–1 s/frame pada scene
  berat) — `page.screenshot()` butuh 2–8 s karena menunggu stabilisasi compositor.
- **Audio**: tiap VO dinormalkan ke −16 LUFS, dipercepat maksimal 1.6× bila
  melebihi slot segmennya, lalu ditempel pada offset akumulatif `duration`.
  Durasi master selalu dipotong tepat di `totalDuration`.
- **SFX**: `hook_impact` (sub-bass drop), `whoosh` (noise sweep), `hum_low`
  (drone) disintesis dengan ffmpeg `aevalsrc`/`anoisesrc` — tanpa file aset.
- **Frame pipe**: screenshot JPEG kualitas 95 dipipe ke `ffmpeg -f image2pipe -vcodec mjpeg`.
  PNG ~8–10× lebih lambat di SwiftShader (≈2 s vs ≈0,2 s per frame 1080×1920).
- **Video**: `libx264 -preset medium -crf 20 -pix_fmt yuv420p -movflags +faststart`,
  audio AAC 192 kbps 48 kHz stereo.

## Troubleshooting

| Gejala | Sebab / solusi |
| --- | --- |
| `window.__renderAt tidak tersedia` | HTML tidak punya hook dan bukan format yang dikenali. Jalankan `publish.sh` (menyuntikkan adaptor) atau tambahkan hook manual. |
| Video gelap / frame identik | WebGL gagal di SwiftShader. Cek log `[page]` pada step render; pastikan tidak memakai `WebGPU`/fitur GL eksklusif. |
| `edge-tts` gagal sesekali | Endpoint Microsoft tidak stabil; `gen_tts.py` tetap jalan dengan VO yang berhasil dan mencatat kegagalan di `build/tts_report.json`. |
| Durasi audio tidak sama dengan video | `totalDuration` di `storyboard.json` diambil dari `DURATION`; pastikan segmen terakhir berakhir tepat di nilai itu. |
| Release gagal dibuat | Workflow butuh `permissions: contents: write`. |
