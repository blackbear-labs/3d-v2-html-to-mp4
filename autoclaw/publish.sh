#!/usr/bin/env bash
# ==================================================================
# autoclaw/publish.sh — publikasi satu episode HTML (fire-and-forget)
# ------------------------------------------------------------------
#   ./autoclaw/publish.sh path/ke/episode.html
#
# Yang dilakukan:
#   1. salin file ke index.html (dan arsip ke input/source.html)
#   2. pastikan hook `window.__renderAt` ada; suntikkan adaptor bila belum
#   3. suntikkan CSS mode-render (?render=1) bila belum ada
#   4. git add + commit + push origin main
#   5. keluar (exit 0) TANPA menunggu workflow selesai
#
# Variabel opsional:
#   PUBLISH_BRANCH=main      branch tujuan
#   PUBLISH_NO_PUSH=1        commit lokal saja (untuk uji)
# ==================================================================
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

usage() {
  cat <<'EOF'
Pemakaian: ./autoclaw/publish.sh <file.html>

  Menyalin file ke index.html, menyuntikkan hook render bila perlu,
  lalu commit + push ke origin/main. Workflow render berjalan sendiri
  di GitHub Actions; skrip ini langsung selesai setelah push.
EOF
}

if [[ $# -lt 1 || "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 0
fi

SRC_ARG="$1"
if [[ ! -f "$SRC_ARG" ]]; then
  echo "✖ File tidak ditemukan: $SRC_ARG" >&2
  exit 1
fi
SRC_ABS="$(cd "$(dirname "$SRC_ARG")" && pwd)/$(basename "$SRC_ARG")"

cd "$REPO_ROOT"

PYTHON_BIN="${PYTHON_BIN:-}"
if [[ -z "$PYTHON_BIN" ]]; then
  for candidate in python3 python; do
    if command -v "$candidate" >/dev/null 2>&1; then PYTHON_BIN="$candidate"; break; fi
  done
fi
if [[ -z "$PYTHON_BIN" ]]; then
  echo "✖ python tidak ditemukan di PATH (dibutuhkan untuk menyuntikkan hook)." >&2
  exit 1
fi

mkdir -p input assets build

cp -f "$SRC_ABS" index.html
cp -f "$SRC_ABS" input/source.html

"$PYTHON_BIN" - "$REPO_ROOT" <<'PY'
import pathlib
import re
import sys

root = pathlib.Path(sys.argv[1])
target = root / "index.html"
html = target.read_text(encoding="utf-8")
notes = []

SNIPPET = r"""
/* === autoclaw render hook (auto-injected by autoclaw/publish.sh) === */
(() => {
  const RENDER = new URLSearchParams(location.search).get('render') === '1';
  if (RENDER) {
    document.documentElement.setAttribute('data-autoclaw-render', '');
    const stageEl = document.getElementById('stage');
    if (stageEl) stageEl.classList.add('clean');
  }

  const seekFn = typeof seekTo === 'function' ? seekTo
    : typeof setTime === 'function' ? setTime
    : typeof seek === 'function' ? seek
    : (typeof window.__seek === 'function' ? window.__seek : null);

  // Hentikan loop internal agar tiap frame dirender deterministik oleh hook.
  let loopStopped = false;
  try {
    if (typeof renderer !== 'undefined' && renderer && typeof renderer.setAnimationLoop === 'function') {
      renderer.setAnimationLoop(null);
      loopStopped = true;
    }
  } catch (_) { /* biarkan */ }

  if (!loopStopped && typeof setPlaying === 'function') {
    try { setPlaying(false); } catch (_) { /* biarkan */ }
  }

  window.__renderAt = (msRaw) => {
    let ms = Number(msRaw) || 0;
    if (ms < 0) ms = 0;
    if (typeof DURATION === 'number' && ms > DURATION) ms = DURATION;
    const t = ms / 1000;

    if (seekFn) seekFn(ms);
    else if (typeof timeMs !== 'undefined') { try { timeMs = ms; } catch (_) {} }
    if (typeof now !== 'undefined') { try { now = t; } catch (_) {} }

    if (typeof updateWorld === 'function') updateWorld(t);
    if (typeof updateUI === 'function') updateUI(t);
    if (typeof updateCamera === 'function') updateCamera(t, 1 / (window.__autoclawFPS || 30));

    if (typeof camera !== 'undefined' && camera && camera.updateMatrixWorld) camera.updateMatrixWorld();
    if (typeof updateLabels === 'function') updateLabels(t);

    if (typeof renderer !== 'undefined') {
      if (typeof SHOTS !== 'undefined' && typeof camera !== 'undefined') {
        const i = typeof shotAt === 'function'
          ? shotAt(t)
          : (typeof shotIndex === 'number' && shotIndex >= 0 ? shotIndex : 0);
        const shot = SHOTS[i];
        if (shot && shot.stage && shot.stage.scene) renderer.render(shot.stage.scene, camera);
      } else if (typeof scene !== 'undefined' && typeof camera !== 'undefined') {
        renderer.render(scene, camera);
      }
    }
    return t;
  };
})();
"""

SNIPPET_CLOCK = r"""
/* === autoclaw render hook (clock-driven, auto-injected by autoclaw/publish.sh) === */
(() => {
  const RENDER = new URLSearchParams(location.search).get('render') === '1';
  if (RENDER) {
    document.documentElement.setAttribute('data-autoclaw-render', '');
    const startEl = document.getElementById('start');
    if (startEl) startEl.remove();
  }

  let sceneState = null;
  if (typeof st === 'object' && st) sceneState = st;
  else if (typeof state === 'object' && state) sceneState = state;

  const durSec = typeof DUR === 'number' ? DUR
    : typeof DURATION === 'number' ? (DURATION > 1000 ? DURATION / 1000 : DURATION)
    : null;

  // Jam virtual: loop internal memakai performance.now(), jadi waktunya bisa dikendalikan.
  const base = performance.now() + 5000;
  window.__vtMs = 0;
  try {
    performance.now = () => base + window.__vtMs;
  } catch (_) { /* biarkan */ }

  window.__renderAt = (msRaw) => {
    let ms = Number(msRaw) || 0;
    if (ms < 0) ms = 0;
    if (durSec !== null && ms > durSec * 1000) ms = durSec * 1000;
    const step = 1000 / (window.__autoclawFPS || 30);

    window.__vtMs = ms;
    if (sceneState) {
      sceneState.playing = true;
      sceneState.started = true;
      sceneState.t = Math.max(0, (ms - step) / 1000);
    }

    // Jalur cepat: callback loop sudah ditangkap publish.sh -> satu render per frame.
    if (typeof window.__autoclawFrame === 'function') {
      window.__autoclawFrame(base + ms, 0);
      return ms / 1000;
    }

    // Cadangan: tunggu dua rAF agar loop internal sempat merender.
    return new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(ms / 1000)));
    });
  };
})();
"""

RENDER_CSS = """
<style data-autoclaw-render>
  /* mode render (?render=1): buang chrome UI, pertahankan konten/caption */
  html[data-autoclaw-render] header,
  html[data-autoclaw-render] .top,
  html[data-autoclaw-render] #controls,
  html[data-autoclaw-render] #ctl,
  html[data-autoclaw-render] #start,
  html[data-autoclaw-render] #progress,
  html[data-autoclaw-render] #loading,
  html[data-autoclaw-render] #seek,
  html[data-autoclaw-render] #hideUi,
  html[data-autoclaw-render] #autoCam { display: none !important; }
  html[data-autoclaw-render] #stage { border-radius: 0 !important; box-shadow: none !important; }
  /* blur latar mahal di renderer software; ganti dengan latar solid senada */
  html[data-autoclaw-render] #cap,
  html[data-autoclaw-render] #caption {
    backdrop-filter: none !important;
    -webkit-backdrop-filter: none !important;
  }
  html[data-autoclaw-render] #cap { background: rgba(8, 12, 24, .88) !important; }
  html[data-autoclaw-render], html[data-autoclaw-render] body { cursor: none; }
</style>
"""

def capture_loop(document):
    """Ganti `renderer.setAnimationLoop(fn)` -> `window.__autoclawFrame = fn; renderer.setAnimationLoop(null)`."""
    call = "renderer.setAnimationLoop("
    idx = document.find(call)
    if idx < 0:
        return None
    start = idx + len(call)
    depth = 1
    i = start
    quote = None
    while i < len(document) and depth > 0:
        ch = document[i]
        if quote:
            if ch == "\\":
                i += 2
                continue
            if ch == quote:
                quote = None
        elif ch in "'\"`":
            quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        i += 1
    if depth != 0:
        return None
    arg_end = i - 1
    semi = document.find(";", arg_end)
    if semi < 0 or semi - arg_end > 4:
        return None
    arg = document[start:arg_end].strip()
    replacement = "window.__autoclawFrame = " + arg + ";\nrenderer.setAnimationLoop(null);"
    return document[:idx] + replacement + document[semi + 1:]


if re.search(r"window\.__renderAt\s*=", html):
    notes.append("hook   : sudah ada (tidak disuntik ulang)")
else:
    scripts = list(re.finditer(r"<script\b([^>]*)>(.*?)</script>", html, re.S | re.I))
    module = None
    for match in scripts:
        if "module" in match.group(1).lower():
            module = match
    if module is None:
        sys.stderr.write('✖ Tidak menemukan <script type="module"> untuk menyuntikkan hook.\n')
        sys.exit(3)

    body = module.group(2)
    clock_mode = (
        re.search(r"setAnimationLoop\s*\(", body) is not None
        and re.search(r"performance\.now\s*\(", body) is not None
        and re.search(r"function\s+updateWorld", body) is None
    )

    snippet = SNIPPET_CLOCK if clock_mode else SNIPPET
    if clock_mode:
        captured = capture_loop(html)
        if captured is not None:
            html = captured
            notes.append("loop   : callback setAnimationLoop ditangkap (frame-sync)")
            scripts = list(re.finditer(r"<script\b([^>]*)>(.*?)</script>", html, re.S | re.I))
            module = [m for m in scripts if "module" in m.group(1).lower()][-1]
        else:
            notes.append("loop   : tidak bisa ditangkap, pakai jalur rAF")

    insert_at = module.end(2)
    html = html[:insert_at] + "\n" + snippet + "\n" + html[insert_at:]
    notes.append("hook   : disuntikkan ke <script type=module> (" + ("clock-driven" if clock_mode else "scene-graph") + ")")

if '<style data-autoclaw-render' not in html:
    if "</head>" in html:
        html = html.replace("</head>", RENDER_CSS + "\n</head>", 1)
    else:
        html = RENDER_CSS + html
    notes.append("css    : mode render disuntikkan")
else:
    notes.append("css    : mode render sudah ada")

GENERATOR = '<meta name="generator" content="3d-v2-html-to-mp4">'
if GENERATOR not in html:
    if "</head>" in html:
        html = html.replace("</head>", "  " + GENERATOR + "\n</head>", 1)
    else:
        html = GENERATOR + html
    notes.append("meta   : tag generator ditambahkan")
else:
    notes.append("meta   : tag generator sudah ada")

if not re.search(r"window\.__renderAt\s*=", html):
    sys.stderr.write("✖ Injeksi hook gagal diverifikasi.\n")
    sys.exit(4)

target.write_text(html, encoding="utf-8", newline="")
for note in notes:
    print("  " + note)
PY

git add index.html input/source.html assets 2>/dev/null || git add index.html

if git diff --cached --quiet; then
  echo "• Tidak ada perubahan pada index.html — push dilewati."
  exit 0
fi

STAMP="$(date +%Y-%m-%d_%H:%M)"
git commit -m "render: update index.html ($STAMP)" >/dev/null
COMMIT="$(git rev-parse --short HEAD)"
SUBJECT="$(git log -1 --pretty=%s)"

BRANCH="${PUBLISH_BRANCH:-main}"
REMOTE_URL="$(git config --get remote.origin.url 2>/dev/null || true)"

if [[ -n "$REMOTE_URL" ]]; then
  SLUG="$(printf '%s' "$REMOTE_URL" | sed -E 's#^git@github\.com:##; s#^https://github\.com/##; s#\.git$##')"
  WEB="https://github.com/$SLUG"
else
  SLUG="(remote origin belum diset)"
  WEB=""
fi

echo ""
echo "✔ publish selesai (fire-and-forget)"
echo "  file    : $SRC_ABS"
echo "  commit  : $COMMIT — $SUBJECT"
echo "  repo    : $SLUG"

if [[ "${PUBLISH_NO_PUSH:-0}" == "1" ]]; then
  echo "  push    : dilewati (PUBLISH_NO_PUSH=1)"
  exit 0
fi

if [[ -z "$REMOTE_URL" ]]; then
  echo "✖ remote origin belum diset — commit tersimpan lokal, push dilewati." >&2
  exit 5
fi

git push origin "$BRANCH" >/dev/null
echo "  branch  : $BRANCH (ter-push)"
echo "  actions : $WEB/actions"
echo ""
echo "Workflow render berjalan di GitHub Actions. Tidak perlu menunggu di sini."
exit 0
