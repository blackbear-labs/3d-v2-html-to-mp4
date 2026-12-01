#!/usr/bin/env python3
"""
gen_tts.py
==================================================================
Membangun build/audio_master.wav untuk satu episode:

  1. membaca build/storyboard.json
  2. menyintesis VO tiap segmen dengan edge-tts (default id-ID-ArdiNeural)
  3. mengonversi ke WAV 48 kHz mono (loudnorm -16 LUFS)
  4. menempatkan tiap VO tepat pada offset akumulatif `duration`
     segmen sebelumnya (adelay) lalu mencampurnya (amix)
  5. menambahkan SFX dasar (sub-bass drop, whoosh, low drone) pada
     pergantian segmen agar audio tidak sepi
  6. menulis build/audio_master.wav berdurasi tepat totalDuration

Pemakaian:
    python scripts/gen_tts.py [--voice id-ID-ArdiNeural] [--no-sfx] [--strict]

Variabel lingkungan:
    TTS_VOICE      suara edge-tts (default id-ID-ArdiNeural)
    TTS_RATE       laju bicara, mis. "+8%" (default +0%)
    FFMPEG/FFPROBE path biner ffmpeg/ffprobe
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

SAMPLE_RATE = 48000
ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / "build"
WORK = BUILD / "tts"
SFX_DIR = BUILD / "sfx"
FFMPEG = os.environ.get("FFMPEG", "ffmpeg")
FFPROBE = os.environ.get("FFPROBE", "ffprobe")

SFX_GAIN = {"hook_impact": 0.75, "whoosh": 0.5, "hum_low": 0.55}


def log(msg: str) -> None:
    print(msg, flush=True)


def fmt(seconds: float) -> str:
    minutes = int(seconds // 60)
    return f"{minutes:02d}:{seconds % 60:05.2f}"


# ─────────────────────────── ffmpeg helpers ───────────────────────────


def run_ffmpeg(args: list[str], what: str) -> None:
    cmd = [FFMPEG, "-hide_banner", "-loglevel", "error", "-nostdin", "-y", *args]
    proc = subprocess.run(cmd, capture_output=True)
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", "replace").strip()
        raise RuntimeError(f"ffmpeg gagal ({what}):\n{err[-3000:]}")


def probe_duration(path: Path) -> float:
    proc = subprocess.run(
        [FFPROBE, "-v", "error", "-show_entries", "format=duration",
         "-of", "default=noprint_wrappers=1:nokey=1", str(path)],
        capture_output=True, text=True,
    )
    try:
        return float(proc.stdout.strip())
    except (TypeError, ValueError):
        return 0.0


def silence(path: Path, seconds: float) -> None:
    run_ffmpeg(
        ["-f", "lavfi", "-i", f"anullsrc=r={SAMPLE_RATE}:cl=mono",
         "-t", f"{seconds:.3f}", "-c:a", "pcm_s16le", str(path)],
        f"silence {seconds:.1f}s",
    )


def mix_onto(base: Path, clip: Path, delay_ms: int, total_s: float, out: Path, gain: float = 1.0) -> None:
    """Campur `clip` ke `base` pada `delay_ms` milidetik; hasil sepanjang `total_s`."""
    delay = max(0, int(round(delay_ms)))
    graph = (
        f"[1:a]adelay={delay}|{delay},volume={gain:.3f}[c];"
        f"[0:a][c]amix=inputs=2:normalize=0:duration=first:dropout_transition=0[o]"
    )
    # ffmpeg menolak menulis ke file yang sama dengan input -> tulis ke sementara.
    tmp = out.with_name(out.stem + ".mix.wav")
    run_ffmpeg(
        ["-i", str(base), "-i", str(clip),
         "-filter_complex", graph, "-map", "[o]",
         "-ac", "1", "-ar", str(SAMPLE_RATE), "-c:a", "pcm_s16le",
         "-t", f"{total_s:.3f}", str(tmp)],
        f"mix {clip.name} @ {delay}ms",
    )
    os.replace(tmp, out)


# ─────────────────────────── edge-tts ───────────────────────────


async def _edge_save(text: str, voice: str, rate: str, out: Path) -> None:
    import edge_tts

    await edge_tts.Communicate(text, voice, rate=rate).save(str(out))


def synth_voice(text: str, voice: str, rate: str, out: Path) -> None:
    try:
        import edge_tts  # noqa: F401
    except ImportError:
        cmd = [sys.executable, "-m", "edge_tts", "--voice", voice, "--text", text, "--write-media", str(out)]
        if rate and rate != "+0%":
            cmd += ["--rate", rate]
        proc = subprocess.run(cmd, capture_output=True)
        if proc.returncode != 0:
            raise RuntimeError(proc.stderr.decode("utf-8", "replace").strip()[-2000:])
        return

    asyncio.run(_edge_save(text, voice, rate, out))


def to_wav(src: Path, dst: Path) -> None:
    run_ffmpeg(
        ["-i", str(src), "-ac", "1", "-ar", str(SAMPLE_RATE),
         "-af", "loudnorm=I=-16:TP=-1.5:LRA=11",
         "-c:a", "pcm_s16le", str(dst)],
        f"wav {src.name}",
    )


def fit_clip(clip: Path, target_s: float) -> tuple[Path, float]:
    """Percepat (atempo) lalu potong halus agar VO tidak menabrak segmen berikutnya."""
    dur = probe_duration(clip)
    if dur <= 0 or target_s <= 0.2:
        return clip, dur

    current = clip
    if dur > target_s:
        tempo = min(1.6, max(1.0, dur / max(0.2, target_s)))
        sped = clip.with_name(clip.stem + "-fit.wav")
        fade_at = max(0.0, target_s - 0.25)
        run_ffmpeg(
            ["-i", str(clip),
             "-filter:a", f"atempo={tempo:.4f},afade=t=out:st={fade_at:.3f}:d=0.25",
             "-ac", "1", "-ar", str(SAMPLE_RATE), "-c:a", "pcm_s16le", str(sped)],
            f"fit {clip.name}",
        )
        current = sped
        dur = probe_duration(current)

    if dur > target_s:
        trimmed = current.with_name(current.stem + "-trim.wav")
        run_ffmpeg(
            ["-i", str(current), "-t", f"{target_s:.3f}",
             "-ac", "1", "-ar", str(SAMPLE_RATE), "-c:a", "pcm_s16le", str(trimmed)],
            f"trim {current.name}",
        )
        current, dur = trimmed, probe_duration(trimmed)

    return current, dur


# ─────────────────────────── SFX ───────────────────────────


def synth_sfx(kind: str, out: Path) -> None:
    if kind == "hook_impact":
        expr = "0.95*sin(2*PI*(30*t+55*(1-exp(-3.5*t))/3.5))*exp(-2.2*t)"
        run_ffmpeg(
            ["-f", "lavfi", "-i", f"aevalsrc={expr}:s={SAMPLE_RATE}:d=2.8",
             "-af", "alimiter=limit=0.95", "-ac", "1", "-c:a", "pcm_s16le", str(out)],
            "sfx hook_impact",
        )
    elif kind == "whoosh":
        run_ffmpeg(
            ["-f", "lavfi", "-i", f"anoisesrc=color=pink:r={SAMPLE_RATE}:d=1.5:amplitude=0.5",
             "-af", ("highpass=f=180,lowpass=f=3200,"
                     "afade=t=in:st=0:d=0.55,afade=t=out:st=0.55:d=0.9,"
                     "volume=1.2,alimiter=limit=0.9"),
             "-ac", "1", "-c:a", "pcm_s16le", str(out)],
            "sfx whoosh",
        )
    elif kind == "hum_low":
        expr = "0.22*sin(2*PI*46*t)+0.08*sin(2*PI*92*t+1.7)+0.05*sin(2*PI*23*t+0.6)"
        run_ffmpeg(
            ["-f", "lavfi", "-i", f"aevalsrc={expr}:s={SAMPLE_RATE}:d=5.0",
             "-af", "afade=t=in:st=0:d=1.2,afade=t=out:st=3.6:d=1.4,alimiter=limit=0.9",
             "-ac", "1", "-c:a", "pcm_s16le", str(out)],
            "sfx hum_low",
        )


# ─────────────────────────── main ───────────────────────────


def main() -> int:
    parser = argparse.ArgumentParser(description="Bangun build/audio_master.wav (VO + SFX).")
    parser.add_argument("--storyboard", default=str(BUILD / "storyboard.json"))
    parser.add_argument("--out", default=str(BUILD / "audio_master.wav"))
    parser.add_argument("--voice", default=os.environ.get("TTS_VOICE", "id-ID-ArdiNeural"))
    parser.add_argument("--rate", default=os.environ.get("TTS_RATE", "+0%"))
    parser.add_argument("--no-sfx", action="store_true", help="lewati sintesis SFX")
    parser.add_argument("--strict", action="store_true", help="gagal bila satu VO gagal dibuat")
    args = parser.parse_args()

    for binary in (FFMPEG, FFPROBE):
        if shutil.which(binary) is None and not Path(binary).exists():
            log(f"✖ {binary} tidak ditemukan di PATH.")
            return 3

    storyboard_path = Path(args.storyboard)
    if not storyboard_path.exists():
        log(f"✖ {storyboard_path} tidak ada. Jalankan dulu: node scripts/extract_storyboard.mjs")
        return 2

    data = json.loads(storyboard_path.read_text(encoding="utf-8"))
    segments = data.get("segments") or []
    total_ms = int(data.get("totalDuration") or 0)
    if not segments or total_ms <= 0:
        log("✖ storyboard kosong atau totalDuration tidak valid.")
        return 2

    total_s = total_ms / 1000.0
    voice = args.voice or data.get("voice") or "id-ID-ArdiNeural"

    WORK.mkdir(parents=True, exist_ok=True)
    SFX_DIR.mkdir(parents=True, exist_ok=True)

    log(f"▸ audio master: {fmt(total_s)} · {len(segments)} segmen · voice {voice}")

    base = WORK / "silence.wav"
    silence(base, total_s)
    mix_path = WORK / "mix.wav"
    shutil.copyfile(base, mix_path)

    report = {"voice": voice, "rate": args.rate, "totalDuration": total_ms, "segments": [], "sfx": []}
    failures: list[str] = []

    for seg in segments:
        index = seg.get("index", 0)
        text = (seg.get("narration") or "").strip()
        start_ms = int(seg.get("startMs") or 0)
        dur_ms = int(seg.get("duration") or 0)
        label = f"[{index + 1:02d}/{len(segments):02d}]"

        if not text:
            log(f"  {label} tanpa teks narasi — dilewati")
            continue

        target_s = max(0.6, dur_ms / 1000.0 - 0.12)
        mp3 = WORK / f"seg-{index + 1:02d}.mp3"
        wav = WORK / f"seg-{index + 1:02d}.wav"

        try:
            synth_voice(text, voice, args.rate, mp3)
            to_wav(mp3, wav)
            clip, dur = fit_clip(wav, target_s)
            mix_onto(mix_path, clip, start_ms, total_s, mix_path)
            report["segments"].append({
                "index": index, "startMs": start_ms, "segmentMs": dur_ms,
                "voiceSeconds": round(dur, 3), "fits": dur <= target_s + 0.05,
                "text": text,
            })
            log(f"  {label} {fmt(start_ms / 1000)}  VO {dur:5.2f}s / slot {target_s:5.2f}s  {seg.get('title', '')}")
        except Exception as exc:  # noqa: BLE001 - satu segmen gagal tidak boleh menghentikan sisanya
            failures.append(f"segmen {index + 1}: {exc}")
            log(f"  {label} ✖ gagal VO: {exc}")
            if args.strict:
                (BUILD / "tts_report.json").write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
                return 4

    if not args.no_sfx:
        cache: dict[str, Path] = {}
        for seg in segments:
            kind = (seg.get("sfxTrigger") or "").strip()
            if not kind or kind not in SFX_GAIN:
                continue
            start_ms = int(seg.get("startMs") or 0)
            if start_ms >= total_ms:
                continue
            if kind not in cache:
                path = SFX_DIR / f"{kind}.wav"
                synth_sfx(kind, path)
                cache[kind] = path
            try:
                mix_onto(mix_path, cache[kind], start_ms, total_s, mix_path, gain=SFX_GAIN[kind])
            except Exception as exc:  # noqa: BLE001 - SFX bersifat opsional
                log(f"  sfx {kind} ✖ dilewati: {exc}")
                continue
            report["sfx"].append({"kind": kind, "startMs": start_ms, "gain": SFX_GAIN[kind]})
            log(f"  sfx {kind:<12} @ {fmt(start_ms / 1000)} gain {SFX_GAIN[kind]}")

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    run_ffmpeg(
        ["-i", str(mix_path), "-af", "alimiter=limit=0.95",
         "-t", f"{total_s:.3f}", "-ac", "1", "-ar", str(SAMPLE_RATE),
         "-c:a", "pcm_s16le", str(out_path)],
        "audio master",
    )

    final = probe_duration(out_path)
    report.update({
        "output": str(out_path.relative_to(ROOT)) if out_path.is_relative_to(ROOT) else str(out_path),
        "outputSeconds": round(final, 3),
        "failures": failures,
    })
    (BUILD / "tts_report.json").write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")

    size_mb = out_path.stat().st_size / (1024 * 1024)
    log(f"✔ audio master: {out_path.name} · {final:.2f}s · {size_mb:.1f} MB")
    if failures:
        log(f"⚠ {len(failures)} segmen tanpa VO (lihat build/tts_report.json)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
