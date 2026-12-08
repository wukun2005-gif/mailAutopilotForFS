#!/usr/bin/env python3
"""Synthesise an original 13-second light background track for the demo video.

Nothing is sampled: the tune (C major, 120 BPM, six bars) is written below as
note lists, every instrument is additive noise/sine synthesis. No MIDI file,
sample pack or recording is read from anywhere, so the output is original by
construction and carries no third-party rights.

The mix is deliberately shy — no transients louder than a marimba mallet and
nothing above ~7 kHz once the bus shelf is on — so narration stays on top.

Out:  deck-html/assets/audio/demo-bgm-light-13s.mp3  (44.1 kHz stereo)
Opt:  --wav PATH   also write the lossless render
      --lufs N     integrated loudness target (default -20, broadcast-ish BGM)
Usage: python3 scripts/make-demo-bgm.py
"""
from __future__ import annotations

import argparse
import re
import subprocess
import sys
import tempfile
import wave
from pathlib import Path

import numpy as np

SR = 44100
BPM = 120.0
BEAT = 60.0 / BPM
BAR = 4 * BEAT
BARS = 6
MUSIC = BARS * BAR                      # 12.00 s of notes
TAIL = 0.85                             # note release after the last bar
LEN = MUSIC + TAIL                      # 12.85 s, inside the 10-13 s window

ROOT = Path(__file__).resolve().parent.parent
OUT_MP3 = ROOT / "deck-html" / "assets" / "audio" / "demo-bgm-light-13s.mp3"

PITCH = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}


def f_of(name: str) -> float:
    """'A5' -> 880.0 Hz (scientific pitch, A4 = 440)."""
    semi = PITCH[name[0]] + 12 * (int(name[1:]) + 1)
    return 440.0 * 2.0 ** ((semi - 69) / 12.0)


# --- the tune ---------------------------------------------------------------
# Harmony: Imaj7 - vi7 - IVmaj7 - ii7 - V7 - Imaj7. Roots walk C A F D G C, so
# the last bar lands on the tonic and the 12 s read as a finished phrase rather
# than a loop that got cut.
CHORDS = [
    {"root": "C", "pad": ["C4", "E4", "G4", "B4"], "bass": "C3"},
    {"root": "A", "pad": ["A3", "C4", "E4", "G4"], "bass": "A2"},
    {"root": "F", "pad": ["F3", "A3", "C4", "E4"], "bass": "F2"},
    {"root": "D", "pad": ["D3", "F3", "A3", "C4"], "bass": "D2"},
    {"root": "G", "pad": ["G3", "B3", "D4", "F4"], "bass": "G2"},
    {"root": "C", "pad": ["C3", "E3", "G3", "C4"], "bass": "C2"},
]

# (bar, beat, note, beats held, velocity). Diatonic throughout; the shape rises
# through the first four bars and drops back for the cadence.
LEAD = [
    (0, 0.0, "C5", 0.5, 0.95), (0, 0.5, "E5", 0.5, 0.90),
    (0, 1.0, "G5", 0.5, 0.95), (0, 1.5, "E5", 0.5, 0.85),
    (0, 2.0, "G5", 1.0, 0.95), (0, 3.0, "A5", 0.5, 0.90), (0, 3.5, "G5", 0.5, 0.85),

    (1, 0.0, "E5", 1.0, 0.95), (1, 1.0, "C5", 0.5, 0.90), (1, 1.5, "D5", 0.5, 0.90),
    (1, 2.0, "E5", 1.5, 0.95), (1, 3.5, "G5", 0.5, 0.80),

    (2, 0.0, "F5", 0.5, 0.95), (2, 0.5, "A5", 0.5, 0.90), (2, 1.0, "C6", 1.0, 0.95),
    (2, 2.0, "A5", 0.5, 0.90), (2, 2.5, "G5", 0.5, 0.85), (2, 3.0, "F5", 1.0, 0.90),

    (3, 0.0, "D5", 0.5, 0.90), (3, 0.5, "F5", 0.5, 0.90), (3, 1.0, "A5", 1.0, 0.95),
    (3, 2.0, "G5", 1.0, 0.90), (3, 3.0, "F5", 1.0, 0.90),

    (4, 0.0, "G5", 0.5, 0.95), (4, 0.5, "B5", 0.5, 0.90), (4, 1.0, "D6", 0.5, 0.85),
    (4, 1.5, "B5", 0.5, 0.85), (4, 2.0, "G5", 1.0, 0.95), (4, 3.0, "D5", 0.5, 0.90),
    (4, 3.5, "E5", 0.5, 0.90),

    (5, 0.0, "E5", 0.5, 0.95), (5, 0.5, "G5", 0.5, 0.90), (5, 1.0, "C6", 1.5, 0.95),
    (5, 2.5, "G5", 0.5, 0.85), (5, 3.0, "E5", 1.0, 0.85),
]

SCALE = {0, 2, 4, 5, 7, 9, 11}


def check_diatonic() -> None:
    """Cheap guard against a typo'd note name sneaking a wrong key into the tune."""
    bad = [n for _, _, n, *_ in LEAD if PITCH[n[0]] not in SCALE]
    if bad:
        sys.exit(f"non-diatonic notes in the score: {bad}")


# --- tone generators --------------------------------------------------------
def _t(n: int) -> np.ndarray:
    return np.arange(n) / SR


def pluck(note: str, dur: float, vel: float) -> np.ndarray:
    """Marimba-ish mallet tone: harmonic partials, each decaying at its own rate."""
    f = f_of(note)
    n = int(dur * SR)
    t = _t(n)
    # Fixed bars ring longer than low ones, but only mildly.
    tau = 0.55 * (440.0 / f) ** 0.35 if f > 0 else 0.5
    out = np.zeros(n)
    for mult, amp, extra in ((1, 1.00, 0.0), (2, 0.24, 0.35), (3, 0.09, 0.55),
                            (4.0, 0.02, 0.70)):
        out += amp * np.sin(2 * np.pi * f * mult * t) * np.exp(-t / (tau * (1 - extra * 0.5)))
    out *= np.clip(t / 0.016, 0, 1)          # soft 16 ms swell, no mallet click
    release = np.clip((dur - t) / 0.12, 0, 1)  # avoid a cut on held notes
    return vel * out * release


def chord_hit(notes: list[str], vel: float = 1.0) -> tuple[np.ndarray, ...]:
    """A struck chord that rings out and dies — not a sustained pad.

    A held harmonic stack is a vowel: four of them at once read as a choir, and
    a listener hears that as a whimper or a sigh sitting behind the melody.
    Striking the chord instead (8 ms attack, ~0.75 s decay) keeps the harmony
    but removes the held tone entirely, so nothing wails between notes.
    """
    dur = 1.0
    n = int(dur * SR)
    t = _t(n)
    env = np.clip(t / 0.020, 0, 1) * np.exp(-t / 0.45) * np.clip((dur - t) / 0.12, 0, 1)
    left = np.zeros(n)
    right = np.zeros(n)
    pairs = list(zip(notes, np.linspace(-0.30, 0.30, len(notes))))
    for note, pan in pairs:
        f = f_of(note)
        voice = np.zeros(n)
        # Three partials only. The old 1..5 stack put ~20 lines between 130 and
        # 1300 Hz — dense enough to fuse into a vowel, which reads as a voice
        # humming behind the tune once the melody is on top.
        for k, amp in ((1, 1.0), (2, 0.20), (3, 0.05)):
            voice += amp * np.sin(2 * np.pi * f * k * t)
        left += voice * np.sqrt((1 - pan) / 2)
        right += voice * np.sqrt((1 + pan) / 2)
    scale = vel / max(len(notes), 1)
    return left * env * scale, right * env * scale


def bass(note: str) -> np.ndarray:
    """Short plucked bass. It used to ring for 2.3 s per bar, which turned the
    descending bass line into one long low moan underneath everything; a 0.35 s
    decay keeps the harmony and drops the drone."""
    f = f_of(note)
    dur = 1.1
    n = int(dur * SR)
    t = _t(n)
    body = np.sin(2 * np.pi * f * t) + 0.22 * np.sin(4 * np.pi * f * t)
    env = np.clip(t / 0.02, 0, 1) * np.exp(-t / 0.35) * np.clip((dur - t) / 0.12, 0, 1)
    return body * env


def shaker(vel: float, seed: int) -> np.ndarray:
    """Noise burst high above the speech band, so the 8th-note lift reads as
    air rather than as another voice competing with the narration."""
    rng = np.random.default_rng(seed)
    n = int(0.09 * SR)
    t = _t(n)
    env = np.clip(t / 0.010, 0, 1) * np.exp(-t / 0.034)
    return vel * highpass(rng.standard_normal(n), 5000, 2) * env


def woodblock(note: str, vel: float) -> np.ndarray:
    f = f_of(note)
    n = int(0.12 * SR)
    t = _t(n)
    out = np.sin(2 * np.pi * f * t) + 0.4 * np.sin(2 * np.pi * f * 2.9 * t)
    return vel * out * np.exp(-t / 0.045) * np.clip(t / 0.006, 0, 1)


# --- filtering (numpy only: no scipy in this repo's python) -----------------
def shape(x: np.ndarray, resp) -> np.ndarray:
    """Zero-phase magnitude shaping: the spectrum is scaled, nothing is delayed.

    One channel at a time on purpose — numpy 2.5 takes minutes instead of
    microseconds for a 2-D FFT whose `n` is longer than the data.
    """
    mono = x.ndim == 1
    chans = x.reshape(-1, 1) if mono else x
    n = chans.shape[0]
    padded = 1 << (n + 8192 - 1).bit_length()
    r = resp(np.fft.rfftfreq(padded, 1 / SR))
    out = np.empty_like(chans, dtype=float)
    for c in range(chans.shape[1]):
        out[:, c] = np.fft.irfft(np.fft.rfft(chans[:, c], padded) * r, padded)[:n]
    return out[:, 0] if mono else out


def lowpass(x: np.ndarray, fc: float, order: int = 2) -> np.ndarray:
    return shape(x, lambda f: 1.0 / (1.0 + (f / fc) ** (2 * order)) ** 0.5)


def highpass(x: np.ndarray, fc: float, order: int = 2) -> np.ndarray:
    return shape(x, lambda f: (f / fc) ** order / (1.0 + (f / fc) ** (2 * order)) ** 0.5)


def shelf(x: np.ndarray, fc: float, gain_db: float) -> np.ndarray:
    """Gentle high shelf: 0 dB well below fc, gain_db well above it."""
    g = 10 ** (gain_db / 20)
    return shape(x, lambda f: 1.0 + (g - 1.0) / (1.0 + (fc / np.maximum(f, 1e-6)) ** 4))


# --- arrangement ------------------------------------------------------------
BUSES = ("melody", "chords", "bass", "shaker", "block")


def render_buses() -> dict[str, np.ndarray]:
    total = int(LEN * SR)
    b = {name: np.zeros((total, 2)) for name in BUSES}

    for i, chord in enumerate(CHORDS):
        t0 = i * BAR
        # Two strikes per bar: the chord rings for ~1 s, so it still fills the
        # bar but never holds a tone across the beat.
        for beat, vel in ((0.0, 1.0), (2.0, 0.65)):
            pl, pr = chord_hit(chord["pad"], vel)
            _place(b["chords"], pl * 0.33, t0 + beat * BEAT, 0.0)
            _place(b["chords"], pr * 0.33, t0 + beat * BEAT, 0.0)
        _place(b["bass"], bass(chord["bass"]) * 0.26, t0, 0.0)
        # Shaker: quiet on the beat, a little louder off it — that lift is most
        # of what stops the track sounding flat.
        for eighth in range(8):
            accented = eighth % 2 == 1
            _place(b["shaker"], shaker(0.9 if accented else 0.55, 1000 + 17 * i + eighth) * 0.030,
                   t0 + eighth * 0.5 * BEAT, 0.25)
        _place(b["block"], woodblock("A6", 0.045), t0 + 1 * BEAT, -0.2)

    for bar, beat, note, dur, vel in LEAD:
        _place(b["melody"], pluck(note, dur * BEAT + 0.25, vel) * 0.25,
               bar * BAR + beat * BEAT, -0.1)
    return b


def master(mix: np.ndarray) -> np.ndarray:
    """The one processing chain every mix goes through, so a test mix and the
    finished track are comparable."""
    mix = highpass(mix, 45, 2)
    mix = shelf(mix, 5500, -3.5)          # stay under the narration's sibilance
    mix = shelf(mix, 250, 1.0)            # a touch of warmth/body
    # -1.8 dB bell at 2.5 kHz: the band where consonants live. Ducking the music
    # there is what lets speech sit on top without lowering the track.
    return shape(mix, lambda f: 1.0 - 0.24 / (1.0 + ((f - 2500.0) / 1200.0) ** 2))


def render() -> np.ndarray:
    b = render_buses()
    # Deliberately dry: no reverb return at all.
    return master(b["melody"] + b["chords"] + b["bass"] + b["shaker"] + b["block"])


def _place(buf: np.ndarray, sig: np.ndarray, at_sec: float, pan: float) -> None:
    i = int(at_sec * SR)
    n = min(len(sig), len(buf) - i)
    if n <= 0:
        return
    gl = np.sqrt((1.0 - pan) / 2.0)
    gr = np.sqrt((1.0 + pan) / 2.0)
    buf[i:i + n, 0] += sig[:n] * gl
    buf[i:i + n, 1] += sig[:n] * gr


# --- output -----------------------------------------------------------------
def write_wav(path: Path, audio: np.ndarray) -> None:
    peak = float(np.max(np.abs(audio))) or 1.0
    if peak > 0.999:
        audio = audio * (0.999 / peak)
    data = np.clip(audio, -1.0, 1.0)
    pcm = (data * 32767.0).astype("<i2").tobytes()
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm)


def measure(path: Path) -> tuple[float, float]:
    """(integrated LUFS, true peak dBFS) via ffmpeg's EBU R128 meter."""
    out = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "info", "-i", str(path),
         "-af", "ebur128=peak=true", "-f", "null", "-"],
        capture_output=True, text=True).stderr
    i = re.findall(r"I:\s*(-?\d+\.\d+)\s*LUFS", out)
    p = re.findall(r"Peak:\s*(-?\d+\.\d+)\s*dBFS", out)
    if not i or not p:
        sys.exit("could not read the loudness meter:\n" + out[-1500:])
    return float(i[-1]), float(p[-1])


def write_stems(out_dir: Path, target_lufs: float = -18.0) -> None:
    """One file per instrument bus, each at equal loudness, so a suspicious
    sound can be traced to the thing that makes it."""
    out_dir.mkdir(parents=True, exist_ok=True)
    b = render_buses()
    tmp = Path(tempfile.mkdtemp(prefix="bgm-stems-"))
    for name, sig in b.items():
        raw = tmp / f"{name}.wav"
        write_wav(raw, sig)
        loud, peak = measure(raw)
        gain = min(target_lufs - loud, -2.0 - peak)
        subprocess.run(["ffmpeg", "-nostdin", "-y", "-v", "error", "-i", str(raw),
                        "-af", f"volume={gain:.2f}dB", "-c:a", "libmp3lame",
                        "-b:a", "160k", str(out_dir / f"{name}.mp3")], check=True)
        print(f"  {name}.mp3  {gain:+.1f} dB")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", type=Path, default=OUT_MP3)
    ap.add_argument("--wav", type=Path, default=None)
    ap.add_argument("--lufs", type=float, default=-20.0)
    ap.add_argument("--stems", type=Path, default=None,
                    help="also write one mp3 per instrument bus into this folder")
    args = ap.parse_args()

    check_diatonic()
    mix = render()

    # Fades: 30 ms in so nothing starts on a step, and a long fade on the
    # release so the file ends without a bump.
    fade_in = int(0.03 * SR)
    mix[:fade_in] *= np.linspace(0, 1, fade_in)[:, None]
    fade_out = int(0.55 * SR)
    mix[-fade_out:] *= np.linspace(1, 0, fade_out)[:, None] ** 1.6

    tmp = Path(tempfile.mkdtemp(prefix="demo-bgm-"))
    raw = tmp / "bgm-raw.wav"
    write_wav(raw, mix)

    loud, peak = measure(raw)
    gain = args.lufs - loud
    gain = min(gain, -1.5 - peak)          # never let the peaks go above -1.5 dBTP
    args.out.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(["ffmpeg", "-nostdin", "-y", "-v", "error", "-i", str(raw),
                    "-af", f"volume={gain:.2f}dB", "-c:a", "libmp3lame", "-b:a", "192k",
                    str(args.out)], check=True)
    if args.wav:
        subprocess.run(["ffmpeg", "-nostdin", "-y", "-v", "error", "-i", str(raw),
                        "-af", f"volume={gain:.2f}dB", str(args.wav)], check=True)
    if args.stems:
        print(f"stems -> {args.stems}")
        write_stems(args.stems)

    after_i, after_p = measure(args.out)
    print(f"{args.out}  {LEN:.2f}s  gain {gain:+.2f} dB")
    print(f"  loudness {after_i:.1f} LUFS, true peak {after_p:.1f} dBFS")
    print(f"  {(args.out.stat().st_size / 1024):.0f} KB")


if __name__ == "__main__":
    main()
