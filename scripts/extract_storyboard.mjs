#!/usr/bin/env node
/**
 * extract_storyboard.mjs
 * ------------------------------------------------------------------
 * Membaca file HTML episode dan menghasilkan build/storyboard.json
 * dengan skema yang selalu sama, apa pun format sumbernya.
 *
 * Urutan pencarian:
 *   1. const STORYBOARD = [...]                              (kanonik)
 *   2. const SEGMENTS / SEGS / SEGT / SCENES / TIMELINE = []  (format lama)
 *   3. const DURATION = <ms> saja -> durasi dibagi rata antar segmen
 *
 * Literal array dievaluasi di dalam VM tanpa global apa pun dan dengan
 * timeout 1 detik. Jika literal memakai identifier (bukan data murni),
 * dipakai parser kecil yang hanya menerima data literal.
 *
 * Pemakaian:
 *   node scripts/extract_storyboard.mjs [index.html]
 *   HTML=index.html node scripts/extract_storyboard.mjs
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import vm from 'node:vm';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cliArgs = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const HTML_PATH = resolve(ROOT, cliArgs[0] || process.env.HTML || 'index.html');
const BUILD_DIR = join(ROOT, 'build');
const OUT_PATH = join(BUILD_DIR, 'storyboard.json');

const CANDIDATES = ['STORYBOARD', 'STORY_BOARD', 'SEGT', 'SEGS', 'SEGMENTS', 'SCENES', 'TIMELINE', 'CHAPTERS'];

/* ─────────────────────────── util angka ─────────────────────────── */

const num = (v) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
};

const firstNum = (...values) => {
  for (const v of values) {
    const n = num(v);
    if (n !== null) return n;
  }
  return null;
};

const str = (v) => (typeof v === 'string' ? v.trim() : '');

/* ─────────────────── ekstraksi literal array dari HTML ─────────────────── */

/** Mengambil substring `[...]` yang seimbang, mengabaikan string & komentar. */
function extractBalanced(src, start) {
  let depth = 0;
  let quote = null;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];

    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      if (nl < 0) break;
      i = nl;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (ch === '[' ) depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return null;
}

function findArrayLiteral(src, name) {
  // Menerima `const X = [...]` maupun deklarasi bergabung: `const A = 1, X = [...]`.
  const re = new RegExp(`(?:^|[^\\w$.])${name}\\s*=\\s*\\[`, 'm');
  const m = re.exec(src);
  if (!m) return null;
  const bracket = m.index + m[0].lastIndexOf('[');
  return extractBalanced(src, bracket);
}

function findNumericConst(src, name) {
  const re = new RegExp(`(?:const|let|var)\\s+${name}\\s*=\\s*(-?[0-9]+(?:\\.[0-9]+)?)`);
  const m = re.exec(src);
  return m ? Number(m[1]) : null;
}

/* ─────────────────── evaluasi aman: VM -> parser data ─────────────────── */

function evalInSandbox(literal) {
  try {
    const sandbox = Object.create(null);
    const script = new vm.Script(`(${literal})`, { filename: 'storyboard-literal.js' });
    const value = script.runInNewContext(sandbox, { timeout: 1000 });
    return Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** Parser data-literal kecil: array, objek, string, angka, boolean, null. */
function parseLiteral(text) {
  let i = 0;
  const fail = (msg) => { throw new SyntaxError(`${msg} pada offset ${i}`); };
  const skip = () => {
    for (;;) {
      while (i < text.length && /\s/.test(text[i])) i++;
      if (text[i] === '/' && text[i + 1] === '/') {
        const nl = text.indexOf('\n', i);
        i = nl < 0 ? text.length : nl + 1;
      } else if (text[i] === '/' && text[i + 1] === '*') {
        const end = text.indexOf('*/', i + 2);
        i = end < 0 ? text.length : end + 2;
      } else return;
    }
  };

  function string() {
    const quote = text[i++];
    let out = '';
    while (i < text.length) {
      const ch = text[i++];
      if (ch === quote) return out;
      if (ch !== '\\') { out += ch; continue; }
      const esc = text[i++];
      if (esc === 'n') out += '\n';
      else if (esc === 't') out += '\t';
      else if (esc === 'r') out += '\r';
      else if (esc === 'u') { out += String.fromCharCode(parseInt(text.slice(i, i + 4), 16)); i += 4; }
      else out += esc;
    }
    fail('string tidak tertutup');
  }

  function number() {
    const m = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(text.slice(i));
    if (!m) fail('angka tidak valid');
    i += m[0].length;
    return Number(m[0]);
  }

  function array() {
    i++; // [
    const out = [];
    skip();
    if (text[i] === ']') { i++; return out; }
    for (;;) {
      out.push(value());
      skip();
      if (text[i] === ',') { i++; skip(); if (text[i] === ']') { i++; return out; } continue; }
      if (text[i] === ']') { i++; return out; }
      fail('array tidak valid');
    }
  }

  function object() {
    i++; // {
    const out = {};
    skip();
    if (text[i] === '}') { i++; return out; }
    for (;;) {
      skip();
      let key;
      if (text[i] === '"' || text[i] === "'" || text[i] === '`') key = string();
      else {
        const m = /^[A-Za-z_$][\w$]*/.exec(text.slice(i));
        if (!m) fail('key objek tidak valid');
        key = m[0];
        i += key.length;
      }
      skip();
      if (text[i] !== ':') fail('harus ":" setelah key');
      i++;
      out[key] = value();
      skip();
      if (text[i] === ',') { i++; skip(); if (text[i] === '}') { i++; return out; } continue; }
      if (text[i] === '}') { i++; return out; }
      fail('objek tidak valid');
    }
  }

  function value() {
    skip();
    const ch = text[i];
    if (ch === '{') return object();
    if (ch === '[') return array();
    if (ch === '"' || ch === "'" || ch === '`') return string();
    if (ch === '-' || ch === '+' || ch === '.' || (ch >= '0' && ch <= '9')) return number();
    const id = /^[A-Za-z_$][\w$]*/.exec(text.slice(i));
    if (id) {
      const word = id[0];
      i += word.length;
      if (word === 'true') return true;
      if (word === 'false') return false;
      if (word === 'null') return null;
      if (word === 'undefined') return undefined;
      if (word === 'NaN') return NaN;
      fail(`identifier tidak didukung: ${word}`);
    }
    fail('token tidak dikenal');
  }

  const result = value();
  skip();
  if (i < text.length) fail('sisa teks setelah literal');
  return result;
}

function parseArrayLiteral(literal) {
  if (!literal) return null;
  const viaVm = evalInSandbox(literal);
  if (Array.isArray(viaVm) && viaVm.length) return { value: viaVm, via: 'vm' };
  try {
    const parsed = parseLiteral(literal);
    if (Array.isArray(parsed) && parsed.length) return { value: parsed, via: 'parser' };
  } catch { /* diabaikan, lanjut kandidat berikutnya */ }
  return null;
}

/* ─────────────────── satuan & normalisasi segmen ─────────────────── */

function pickUnit(values, totalMs) {
  const nums = values.filter((n) => Number.isFinite(n));
  if (!nums.length) return 's';
  const max = Math.max(...nums);
  const sum = nums.reduce((a, b) => a + b, 0);
  if (totalMs && totalMs > 1000) {
    const sec = totalMs / 1000;
    if (Math.abs(sum - sec) <= Math.max(2, sec * 0.15)) return 's';
    if (Math.abs(sum - totalMs) <= Math.max(2000, totalMs * 0.15)) return 'ms';
    if (max <= sec * 1.35 + 5) return 's';
    return 'ms';
  }
  return max <= 600 ? 's' : 'ms';
}

const toMs = (value, unit) => (unit === 's' ? value * 1000 : value);

function deriveSfxTrigger(index, count, explicit) {
  const given = str(explicit);
  if (given) return given;
  if (index === 0) return 'hook_impact';
  if (index === count - 1) return 'hum_low';
  return 'whoosh';
}

function resolveTotalMs(durationConst, unit, maxEndMs) {
  if (durationConst === null || durationConst === undefined) return null;
  if (durationConst >= 1000) return Math.round(durationConst); // >= 1 detik: sudah milidetik
  if (maxEndMs && Math.abs(maxEndMs - durationConst * 1000) <= Math.max(1000, maxEndMs * 0.02)) {
    return Math.round(durationConst * 1000);
  }
  if (maxEndMs && Math.abs(maxEndMs - durationConst) <= 2) return Math.round(durationConst);
  return Math.round(toMs(durationConst, unit));
}

function buildSegments(raws, durationConst, boundaries) {
  let starts = raws.map((r) => firstNum(r.start, r.from, r.t0, r.at, r.begin));
  let ends = raws.map((r) => firstNum(r.end, r.to, r.t1, r.finish));

  // Format lama: SEGT = [0, 12, 25, ...] berisi batas segmen dalam detik.
  if (Array.isArray(boundaries) && boundaries.length === raws.length + 1) {
    starts = boundaries.slice(0, -1).map(Number);
    ends = boundaries.slice(1).map(Number);
  }

  const durs = raws.map((r) => firstNum(r.duration, r.dur, r.length, r.seconds, r.sec));
  const hasTimeline = starts.some((n) => n !== null) || ends.some((n) => n !== null);

  let unit;
  if (hasTimeline) {
    unit = pickUnit([...starts, ...ends].filter((n) => n !== null), durationConst);
  } else {
    unit = pickUnit(durs.filter((n) => n !== null), null);
  }

  // Durasi per-item bisa dalam satuan berbeda dari timeline (mis. mulai/detik + durasi/ms).
  const durUnit = hasTimeline ? unit : pickUnit(durs.filter((n) => n !== null), durationConst);

  const maxEndRaw = ends.filter((n) => n !== null);
  const maxEndMs = maxEndRaw.length ? toMs(Math.max(...maxEndRaw), unit) : null;

  const totalMsConst = resolveTotalMs(durationConst, unit, maxEndMs);
  const fallbackDuration = totalMsConst && raws.length
    ? Math.round(totalMsConst / raws.length)
    : (maxEndMs && raws.length ? Math.round(maxEndMs / raws.length) : 3000);

  let cursor = 0;
  const segments = raws.map((raw, index) => {
    const startRaw = starts[index];
    const endRaw = ends[index];
    const durRaw = durs[index];

    let startMs = startRaw !== null ? toMs(startRaw, unit) : cursor;
    let endMs = endRaw !== null ? toMs(endRaw, unit) : null;

    if (endMs !== null && endMs <= startMs) endMs = startMs + fallbackDuration;

    let durationMs;
    if (endMs !== null) durationMs = endMs - startMs;
    else if (durRaw !== null) durationMs = toMs(durRaw, durUnit);
    else durationMs = fallbackDuration;

    if (!Number.isFinite(durationMs) || durationMs <= 0) durationMs = fallbackDuration;
    durationMs = Math.round(durationMs);
    endMs = startMs + durationMs;
    startMs = Math.round(startMs);
    cursor = endMs;

    const title = str(raw.title) || str(raw.t) || str(raw.heading) || str(raw.name) || `Segmen ${index + 1}`;
    const subtitle = str(raw.subtitle) || str(raw.b) || str(raw.text) || str(raw.desc) || str(raw.caption) || str(raw.body) || str(raw.txt);
    const tip = str(raw.tip) || str(raw.note) || str(raw.warning);
    const narration = str(raw.narration) || str(raw.voiceover) || str(raw.vo) || [title, subtitle].filter(Boolean).join('. ');

    return {
      id: str(raw.id) || `seg-${String(index + 1).padStart(2, '0')}`,
      index,
      title,
      subtitle,
      tip,
      narration: narration.replace(/\s+/g, ' ').trim(),
      startMs,
      endMs,
      duration: durationMs,
      sfxTrigger: deriveSfxTrigger(index, raws.length, raw.sfxTrigger ?? raw.sfx ?? raw.trigger),
    };
  });

  const maxEnd = segments.length ? segments[segments.length - 1].endMs : 0;
  const totalDuration = totalMsConst ?? maxEnd;

  return { segments, totalDuration, unit };
}

function parseBoundaries(html) {
  for (const name of ['SEGT', 'SEG_TIMES', 'BOUNDARIES', 'TIMES']) {
    const literal = findArrayLiteral(html, name);
    if (!literal) continue;
    const parsed = parseArrayLiteral(literal);
    if (!parsed) continue;
    const nums = parsed.value.map(Number);
    if (nums.length >= 2 && nums.every((n) => Number.isFinite(n))) return nums;
  }
  return null;
}

/* ─────────────────────────── main ─────────────────────────── */

function main() {
  let html;
  try {
    html = readFileSync(HTML_PATH, 'utf8');
  } catch (err) {
    console.error(`✖ Tidak bisa membaca HTML: ${HTML_PATH}\n  ${err.message}`);
    process.exit(1);
  }

  const durationConst = findNumericConst(html, 'DURATION') ?? findNumericConst(html, 'DUR');
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);

  let picked = null;
  for (const name of CANDIDATES) {
    const literal = findArrayLiteral(html, name);
    if (!literal) continue;
    const parsed = parseArrayLiteral(literal);
    if (!parsed) continue;
    const objects = parsed.value.filter((v) => v && typeof v === 'object' && !Array.isArray(v));
    if (!objects.length) continue;
    picked = { name, raws: objects, via: parsed.via };
    break; // urutan CANDIDATES sudah mencerminkan prioritas
  }

  if (!picked) {
    console.error('✖ Tidak menemukan STORYBOARD / SEGMENTS / SEGS / SEGT / SCENES pada ' + HTML_PATH);
    console.error('  Tambahkan `const STORYBOARD = [{ title, subtitle, duration }]` pada HTML episode.');
    process.exit(2);
  }

  const { segments, totalDuration, unit } = buildSegments(picked.raws, durationConst, parseBoundaries(html));

  if (!segments.length) {
    console.error('✖ Storyboard kosong.');
    process.exit(2);
  }

  const storyboard = {
    version: 1,
    schema: 'storyboard.v1',
    generatedAt: new Date().toISOString(),
    source: {
      file: HTML_PATH.split(/[\\/]/).pop(),
      bytes: Buffer.byteLength(html, 'utf8'),
      sha256: createHash('sha256').update(html).digest('hex'),
      title: titleTag ? titleTag[1].replace(/\s+/g, ' ').trim() : null,
    },
    origin: {
      symbol: picked.name,
      parser: picked.via,
      timelineUnit: unit,
      durationConst,
    },
    voice: process.env.TTS_VOICE || 'id-ID-ArdiNeural',
    fps: Number(process.env.FPS || 30),
    width: Number(process.env.WIDTH || 1080),
    height: Number(process.env.HEIGHT || 1920),
    totalDuration,
    totalDurationSec: Number((totalDuration / 1000).toFixed(3)),
    segments,
  };

  mkdirSync(BUILD_DIR, { recursive: true });
  writeFileSync(OUT_PATH, JSON.stringify(storyboard, null, 2) + '\n', 'utf8');

  const mmss = (ms) => `${String(Math.floor(ms / 60000)).padStart(2, '0')}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, '0')}`;
  console.log(`✔ storyboard: ${segments.length} segmen, total ${mmss(totalDuration)} (${totalDuration} ms)`);
  console.log(`  sumber : ${storyboard.source.file} [${picked.name} via ${picked.via}]`);
  console.log(`  output : build/storyboard.json`);
  for (const s of segments) {
    console.log(`  ${String(s.index + 1).padStart(2, '0')}. ${mmss(s.startMs)}–${mmss(s.endMs)}  ${s.sfxTrigger.padEnd(12)} ${s.title}`);
  }
}

main();
