// A soft piano piece under the videos: written here as notes, played by FluidSynth with the FluidR3
// General MIDI piano (MIT), with some room, and mixed in with ffmpeg. Our own tune, so no rights to
// clear. It's slow (about 72 to 76 beats a minute), in E flat, with broken chords in the left hand and a
// simple line on top, and ends on a held chord that rings out over the end card.
//
//   node tools/video/music.mjs video-out/your-place-data-changes-16x9.mp4 [more videos]
//        adds the music to each video in place (the silent one is kept as *-silent.mp4)
//   node tools/video/music.mjs --wav=40.7       only the music, 40.7 s long: video-out/music-40.7s.wav
//
// Needs fluidsynth and a General MIDI soundfont (apt-get install fluidsynth fluid-soundfont-gm), and
// ffmpeg. The tune fits the length: 8 bars for a video under 34 s, 12 for longer ones, at the
// tempo that lands the last chord about 3 s before the end.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const out = join(root, 'video-out');
const SOUNDFONT = process.env.SOUNDFONT ?? '/usr/share/sounds/sf2/FluidR3_GM.sf2';
const RING_S = 3; // the last chord rings this long before the video ends
const LOUDNESS = -20; // LUFS: under the pictures, not over them

// ------------------------------------------------------------------ the tune

const NOTE = { C: 0, Db: 1, D: 2, Eb: 3, E: 4, F: 5, Gb: 6, G: 7, Ab: 8, A: 9, Bb: 10, B: 11 };
/** "Eb5" → MIDI note number (C4 = 60) */
const n = (s) => {
  const m = /^([A-G]b?)(\d)$/.exec(s);
  return 12 * (Number(m[2]) + 1) + NOTE[m[1]];
};

/** Each bar: the bass note, the chord tones the left hand breaks (low to high), and the tune: [note, beats]. */
const BARS = [
  { bass: 'Eb2', chord: ['Bb2', 'D3', 'G3', 'F4'], tune: [['G5', 2], ['F5', 1], ['D5', 1]] }, // E♭maj9
  { bass: 'C2', chord: ['G2', 'Eb3', 'Bb3', 'D4'], tune: [['Eb5', 2], ['D5', 1], ['Bb4', 1]] }, // Cm9
  { bass: 'Ab2', chord: ['Eb3', 'G3', 'Bb3', 'C4'], tune: [['C5', 1.5], ['Eb5', 0.5], ['G5', 2]] }, // A♭maj9
  { bass: 'Bb2', chord: ['F3', 'Ab3', 'D4', 'F4'], tune: [['F5', 2], ['D5', 2]] }, // B♭7
  { bass: 'G2', chord: ['Bb2', 'Eb3', 'G3', 'D4'], tune: [['G5', 1], ['Bb5', 1], ['G5', 1], ['F5', 1]] }, // E♭/G
  { bass: 'Ab2', chord: ['Eb3', 'G3', 'Bb3', 'C4'], tune: [['Eb5', 2], ['C5', 1], ['Eb5', 1]] }, // A♭maj9
  { bass: 'F2', chord: ['C3', 'Ab3', 'Eb4', 'G4'], tune: [['Ab5', 1.5], ['G5', 0.5], ['F5', 1], ['Eb5', 1]] }, // Fm9
  { bass: 'Bb2', chord: ['F3', 'Ab3', 'D4', 'F4'], tune: [['F5', 2], ['Eb5', 1], ['D5', 1]] }, // B♭7
  { bass: 'C2', chord: ['G2', 'Eb3', 'Bb3', 'D4'], tune: [['Eb5', 1], ['G5', 1], ['Bb5', 2]] }, // Cm9
  { bass: 'G2', chord: ['D3', 'F3', 'Bb3', 'D4'], tune: [['Bb5', 1], ['F5', 1], ['G5', 2]] }, // Gm7
  { bass: 'Ab2', chord: ['Eb3', 'G3', 'Bb3', 'C4'], tune: [['C6', 2], ['Bb5', 1], ['G5', 1]] }, // A♭maj9
  { bass: 'Bb2', chord: ['F3', 'Ab3', 'D4', 'F4'], tune: [['F5', 2], ['D5', 2]] }, // B♭7
];
/** the last chord, held: E♭maj9 */
const END = { bass: 'Eb2', chord: ['Bb2', 'D3', 'G3', 'F4'], tune: ['Bb4', 'Eb5', 'G5'] };

/** A small, fixed wobble in timing and loudness, so it doesn't sound like a sequencer (same every run). */
function wobble(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32 - 0.5;
  };
}

/** The notes for a video `seconds` long: [{ t, dur, note, vel }] in seconds, plus pedal changes and the tempo. */
function score(seconds) {
  const bars = seconds < 34 ? [...BARS.slice(0, 7), BARS[11]] : BARS;
  const beats = bars.length * 4;
  const bpm = (beats * 60) / (seconds - RING_S - 0.4);
  const beat = 60 / bpm;
  const rnd = wobble(7);
  const notes = [];
  const pedal = [];
  const lead = 0.4; // a breath before the first note
  bars.forEach((bar, i) => {
    const t0 = lead + i * 4 * beat;
    pedal.push([t0 + 0.03, true], [t0 + 4 * beat - 0.04, false]);
    // left hand: bass, then the chord broken up and back down in eighths (8 to a bar)
    const order = [n(bar.bass), ...bar.chord.map(n), ...bar.chord.slice(0, -1).map(n).reverse()];
    order.forEach((note, k) => {
      const swing = k % 2 ? 0.04 * beat : 0; // the off-beats a little late
      notes.push({ t: t0 + k * 0.5 * beat + swing + 0.012 * rnd(), dur: 0.5 * beat * 1.6, note, vel: (k === 0 ? 50 : 37) + Math.round(5 * rnd()) });
    });
    // right hand: the tune, a little louder on the bar's first note
    let at = 0;
    for (const [name, len] of bar.tune) {
      notes.push({ t: t0 + at * beat + 0.015 * rnd(), dur: len * beat * 0.95, note: n(name), vel: (at === 0 ? 66 : 58) + Math.round(6 * rnd()) });
      at += len;
    }
  });
  const tEnd = lead + bars.length * 4 * beat;
  pedal.push([tEnd + 0.03, true]);
  [n(END.bass), ...END.chord.map(n)].forEach((note, k) => notes.push({ t: tEnd + k * 0.09, dur: RING_S + 1, note, vel: k === 0 ? 52 : 44 }));
  END.tune.forEach((name, k) => notes.push({ t: tEnd + 0.5 + k * 0.12, dur: RING_S + 0.6, note: n(name), vel: 54 - 4 * k }));
  return { notes, pedal, bpm };
}

// ------------------------------------------------------------------ a MIDI file

const TPQ = 480;
const vlq = (v) => {
  const bytes = [v & 0x7f];
  while ((v >>= 7)) bytes.unshift((v & 0x7f) | 0x80);
  return bytes;
};

/** A one-track MIDI file of the score; times are kept in seconds by a fixed tempo of 60 bpm (1 beat = 1 s). */
function midi({ notes, pedal }) {
  const events = []; // [tick, bytes]
  const tick = (s) => Math.max(0, Math.round(s * TPQ));
  events.push([0, [0xff, 0x51, 0x03, 0x0f, 0x42, 0x40]]); // 1,000,000 µs a beat
  events.push([0, [0xc0, 0]]); // acoustic grand piano
  events.push([0, [0xb0, 7, 110]]); // channel volume
  events.push([0, [0xb0, 91, 70]]); // reverb send
  for (const [t, down] of pedal) events.push([tick(t), [0xb0, 64, down ? 127 : 0]]);
  for (const { t, dur, note, vel } of notes) {
    events.push([tick(t), [0x90, note, Math.max(1, Math.min(127, vel))]]);
    events.push([tick(t + dur), [0x80, note, 0]]);
  }
  // note-offs before note-ons at the same tick, so a repeated note sounds again
  events.sort((a, b) => a[0] - b[0] || (a[1][0] === 0x80 ? -1 : 0) - (b[1][0] === 0x80 ? -1 : 0));
  const body = [];
  let last = 0;
  for (const [t, bytes] of events) {
    body.push(...vlq(t - last), ...bytes);
    last = t;
  }
  body.push(0, 0xff, 0x2f, 0x00);
  const track = Buffer.from(body);
  const head = Buffer.from([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, (TPQ >> 8) & 0xff, TPQ & 0xff]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(track.length);
  return Buffer.concat([head, Buffer.from('MTrk'), len, track]);
}

// ------------------------------------------------------------------ sound

/** The music as a WAV `seconds` long, faded in and out and at a quiet, even loudness. */
function music(seconds) {
  if (!existsSync(SOUNDFONT)) throw new Error(`no soundfont at ${SOUNDFONT} (apt-get install fluidsynth fluid-soundfont-gm, or set SOUNDFONT)`);
  mkdirSync(out, { recursive: true });
  const s = score(seconds);
  const mid = join(out, `music-${seconds}s.mid`);
  const raw = join(out, `music-${seconds}s-raw.wav`);
  const wav = join(out, `music-${seconds}s.wav`);
  writeFileSync(mid, midi(s));
  execFileSync('fluidsynth', [
    '-ni', '-q', '-r', '48000', '-g', '0.5',
    '-o', 'synth.reverb.active=1', '-o', 'synth.reverb.room-size=0.72', '-o', 'synth.reverb.damp=0.35',
    '-o', 'synth.reverb.width=0.9', '-o', 'synth.reverb.level=0.55', '-o', 'synth.chorus.active=0',
    '-F', raw, SOUNDFONT, mid,
  ]);
  const fadeOut = Math.min(1.6, RING_S - 0.4);
  execFileSync('ffmpeg', [
    '-v', 'error', '-y', '-i', raw,
    '-af', `atrim=0:${seconds},highpass=f=55,equalizer=f=170:t=o:w=1.4:g=-4,afade=t=in:d=0.3,afade=t=out:st=${(seconds - fadeOut).toFixed(2)}:d=${fadeOut},loudnorm=I=${LOUDNESS}:TP=-2:LRA=9,aresample=48000`,
    '-ac', '2', wav,
  ]);
  rmSync(raw);
  rmSync(mid);
  console.log(`music: ${seconds} s at ${s.bpm.toFixed(1)} bpm → ${wav.replace(root + '/', '')}`);
  return wav;
}

const duration = (file) => Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).toString().trim());

const args = process.argv.slice(2);
const only = args.find((a) => a.startsWith('--wav='));
if (only) music(Number(only.slice(6)));
for (const video of args.filter((a) => !a.startsWith('--'))) {
  const file = resolve(video);
  const silent = file.replace(/\.mp4$/, '-silent.mp4');
  if (!existsSync(silent)) copyFileSync(file, silent);
  const seconds = Math.round(duration(silent) * 10) / 10;
  const wav = music(seconds);
  const tmp = file.replace(/\.mp4$/, '-mux.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', silent, '-i', wav, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-shortest', '-movflags', '+faststart', tmp]);
  renameSync(tmp, file);
  console.log(`  → ${file.replace(root + '/', '')} with music`);
}
