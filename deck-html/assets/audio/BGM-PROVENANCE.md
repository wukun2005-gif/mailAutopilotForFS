# Demo BGM provenance

`demo-bgm-light-13s.mp3` is the 12.85 s music bed for the demo video. It is
synthesised from scratch; nothing is licensed, sampled or downloaded.

## How it was made

Every sample is computed at render time by `scripts/make-demo-bgm.py`:

- The score is written in that file: 35 melody notes in `LEAD`, 6 chords in
  `CHORDS`. C major, 120 BPM, six bars.
- Each note is a sum of sine partials with its own envelope. There is no sampled
  instrument and no MIDI file anywhere in the chain.
- The script opens no audio file for reading, makes no network request, and
  loads no library beyond numpy. Its only file I/O is writing the WAV/MP3 out.
- The shaker noise comes from a seeded generator, so even the noise repeats
  exactly on every render.

## Reproduce it

```bash
python3 scripts/make-demo-bgm.py --wav /tmp/bgm.wav
```

Two independent runs produce byte-identical WAV output, which is what
distinguishes "computed from a score" from "assembled out of a recording":

| file | SHA-256 |
| --- | --- |
| `scripts/make-demo-bgm.py` | `98860a81ede33bf73d8b90bc65e2b45ae2e8f9d114617cc3f293c35203e3553e` |
| WAV render (`/tmp/bgm.wav`) | `984dd170a895f8c8562888d1b9d9b74a54830f6e7ac1610b656a45eefa85685b` |
| `demo-bgm-light-13s.mp3` | `a02fe2a4ee3b01381df84d3103d7e5d4cdb160c416ae0927824796753f59ada3` |

## What this establishes

- No third-party recording, sample pack, MIDI file or downloaded material is
  present in the output. The whole signal path is arithmetic on a score that
  lives in this repository.
- The score and the render are committed together, so the git history dates the
  work.

## What this does not establish

Code can show that no external *recording* was used. It cannot show that the
melody resembles no existing song. That requires an external comparison:

- an audio-fingerprint scan against a commercial catalogue (Audible Magic, Pex,
  or a platform Content ID system), and/or
- a copyright registration that timestamps the work with a registry.

Neither can be performed from this repository.
