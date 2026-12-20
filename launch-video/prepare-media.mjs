import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const thisDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(thisDir, '..');
const shotsSrc = path.join(thisDir, 'capture/shots');
const clipsSrc = path.join(thisDir, 'capture/clips');
const sharedAssets = path.join(thisDir, 'shared-assets');
const targets = [
  path.join(thisDir, 'landscape/assets'),
  path.join(thisDir, 'portrait/assets'),
];

fs.mkdirSync(sharedAssets, { recursive: true });
fs.mkdirSync(path.join(sharedAssets, 'fonts'), { recursive: true });

// 1. Copy local fonts
const fontFiles = [
  ['@fontsource/inter/files/inter-latin-400-normal.woff2', 'inter-400.woff2'],
  ['@fontsource/inter/files/inter-latin-500-normal.woff2', 'inter-500.woff2'],
  ['@fontsource/inter/files/inter-latin-600-normal.woff2', 'inter-600.woff2'],
  ['@fontsource/inter/files/inter-latin-700-normal.woff2', 'inter-700.woff2'],
  ['@fontsource/jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff2', 'jbmono-400.woff2'],
  ['@fontsource/jetbrains-mono/files/jetbrains-mono-latin-500-normal.woff2', 'jbmono-500.woff2'],
  ['@fontsource/jetbrains-mono/files/jetbrains-mono-latin-600-normal.woff2', 'jbmono-600.woff2'],
  ['@fontsource/jetbrains-mono/files/jetbrains-mono-latin-700-normal.woff2', 'jbmono-700.woff2'],
];
for (const [rel, outName] of fontFiles) {
  fs.copyFileSync(path.join(repoRoot, 'node_modules', rel), path.join(sharedAssets, 'fonts', outName));
}

// 2. Copy logo & PNG shots
fs.copyFileSync(
  path.join(repoRoot, 'apps/desktop/renderer/assets/logo.jpg'),
  path.join(sharedAssets, 'logo.jpg'),
);
for (const f of fs.readdirSync(shotsSrc)) {
  if (f.endsWith('.png')) {
    fs.copyFileSync(path.join(shotsSrc, f), path.join(sharedAssets, f));
  }
}

// 3. Process real captured MP4 clips to exact storyboard durations
function getDuration(filePath) {
  const out = execFileSync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    filePath,
  ], { encoding: 'utf8' }).trim();
  return Number(out);
}

function buildClip({ srcName, outName, activeDur, holdDur }) {
  const inPath = path.join(clipsSrc, srcName);
  const outPath = path.join(sharedAssets, outName);
  const srcDur = getDuration(inPath);
  const factor = activeDur / srcDur; // < 1 speeds up
  const vf = [
    `setpts=${factor.toFixed(6)}*PTS`,
    `tpad=stop_mode=clone:stop_duration=${holdDur.toFixed(2)}`,
    'fps=30',
    'format=yuv420p',
  ].join(',');
  execFileSync('ffmpeg', [
    '-y',
    '-i', inPath,
    '-an',
    '-vf', vf,
    '-t', (activeDur + holdDur).toFixed(2),
    '-c:v', 'libx264',
    '-crf', '17',
    '-preset', 'fast',
    '-movflags', '+faststart',
    outPath,
  ], { stdio: 'ignore' });
  console.log(`Built ${outName}: src=${srcDur.toFixed(1)}s -> active=${activeDur}s (${(srcDur / activeDur).toFixed(1)}x) + hold=${holdDur}s`);
}

buildClip({ srcName: '01-bot-picker.mp4', outName: 'clip-picker.mp4', activeDur: 3.4, holdDur: 0.8 });
buildClip({ srcName: '02-sage.mp4', outName: 'clip-sage.mp4', activeDur: 5.5, holdDur: 1.7 });
buildClip({ srcName: '03-forge.mp4', outName: 'clip-forge.mp4', activeDur: 8.0, holdDur: 2.2 });
buildClip({ srcName: '04-dawn.mp4', outName: 'clip-dawn.mp4', activeDur: 5.2, holdDur: 2.0 });

// 4. Synthesize calm, warm minimal ambient BGM (42.5s, 48kHz stereo, 100% original)
function generateCalmAmbientWav(wavPath, durationSec = 42.5) {
  const sr = 48000;
  const totalSamples = Math.floor(sr * durationSec);
  const numChannels = 2;
  const buf = Buffer.alloc(44 + totalSamples * numChannels * 2);

  // WAV header
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + totalSamples * numChannels * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * numChannels * 2, 28);
  buf.writeUInt16LE(numChannels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(totalSamples * numChannels * 2, 40);

  // Calm minimal chord progression (Hz): Dm9 -> Bbmaj7 -> Fmaj7 -> Asus4 -> Dm9 -> C6 -> Bbmaj7 -> Dm9
  const chords = [
    { start: 0.0, end: 5.5, notes: [146.83, 220.0, 261.63, 329.63], bass: 73.42 },
    { start: 5.5, end: 11.0, notes: [116.54, 174.61, 220.0, 293.66], bass: 58.27 },
    { start: 11.0, end: 16.5, notes: [174.61, 220.0, 261.63, 329.63], bass: 87.31 },
    { start: 16.5, end: 22.0, notes: [164.81, 220.0, 293.66, 329.63], bass: 82.41 },
    { start: 22.0, end: 27.5, notes: [146.83, 220.0, 261.63, 349.23], bass: 73.42 },
    { start: 27.5, end: 33.0, notes: [130.81, 196.0, 220.0, 329.63], bass: 65.41 },
    { start: 33.0, end: 37.5, notes: [116.54, 174.61, 220.0, 293.66], bass: 58.27 },
    { start: 37.5, end: 42.5, notes: [146.83, 220.0, 293.66, 329.63], bass: 73.42 },
  ];

  // Soft Rhodes-like bell accents on key scene transitions
  const bells = [
    { t: 3.5, f: 587.33 }, // D5 (bot picker)
    { t: 7.5, f: 523.25 }, // C5 (Sage)
    { t: 14.5, f: 440.0 }, // A4 (Forge)
    { t: 24.5, f: 523.25 }, // C5 (Dawn)
    { t: 31.5, f: 659.25 }, // E5 (Scout)
    { t: 37.0, f: 587.33 }, // D5 (Sanctum end)
  ];

  const TWO_PI = Math.PI * 2;
  for (let i = 0; i < totalSamples; i += 1) {
    const t = i / sr;
    let l = 0;
    let r = 0;

    // Pad synthesis with smooth crossfades between chords
    for (const c of chords) {
      if (t < c.start - 1.2 || t > c.end + 1.2) continue;
      let env = 1.0;
      if (t < c.start + 1.2) env = Math.max(0, (t - (c.start - 1.2)) / 2.4);
      if (t > c.end - 1.2) env = Math.min(env, Math.max(0, (c.end + 1.2 - t) / 2.4));
      env = env * env * (3 - 2 * env); // smoothstep

      const breath = 0.85 + 0.15 * Math.sin(TWO_PI * 0.18 * t);
      const bassSig = Math.sin(TWO_PI * c.bass * t) * 0.24 * env;
      l += bassSig;
      r += bassSig;

      for (let nIdx = 0; nIdx < c.notes.length; nIdx += 1) {
        const f = c.notes[nIdx];
        const detuneL = f * (1 - 0.0018);
        const detuneR = f * (1 + 0.0018);
        const sigL = (Math.sin(TWO_PI * detuneL * t) + 0.18 * Math.sin(TWO_PI * detuneL * 2 * t)) * 0.11 * env * breath;
        const sigR = (Math.sin(TWO_PI * detuneR * t) + 0.18 * Math.sin(TWO_PI * detuneR * 2 * t)) * 0.11 * env * breath;
        const pan = (nIdx % 2 === 0) ? 0.62 : 0.38;
        l += sigL * pan + sigR * (1 - pan) * 0.4;
        r += sigR * (1 - pan) + sigL * pan * 0.4;
      }
    }

    // Soft bell chimes
    for (const b of bells) {
      const dt = t - b.t;
      if (dt < 0 || dt > 3.5) continue;
      const attack = Math.min(1, dt / 0.025);
      const decay = Math.exp(-dt * 1.45);
      const tone = (Math.sin(TWO_PI * b.f * dt) + 0.22 * Math.sin(TWO_PI * b.f * 2 * dt) * Math.exp(-dt * 3)) * 0.14 * attack * decay;
      l += tone * 0.85;
      r += tone * 1.0;
    }

    // Master envelope (1.6s fade in, 3.2s fade out)
    let master = 0.72;
    if (t < 1.6) master *= t / 1.6;
    if (t > durationSec - 3.2) master *= Math.max(0, (durationSec - t) / 3.2);

    const outL = Math.max(-0.98, Math.min(0.98, l * master));
    const outR = Math.max(-0.98, Math.min(0.98, r * master));
    const off = 44 + i * 4;
    buf.writeInt16LE(Math.round(outL * 32767), off);
    buf.writeInt16LE(Math.round(outR * 32767), off + 2);
  }
  fs.writeFileSync(wavPath, buf);
}

const rawWav = path.join(sharedAssets, 'bgm-raw.wav');
const bgmMp3 = path.join(sharedAssets, 'bgm.mp3');
generateCalmAmbientWav(rawWav, 42.5);
execFileSync('ffmpeg', [
  '-y',
  '-i', rawWav,
  '-af', 'lowpass=f=2600,aecho=0.8:0.75:45|70:0.22|0.18,volume=0.85',
  '-t', '42.0',
  '-c:a', 'libmp3lame',
  '-b:a', '192k',
  bgmMp3,
], { stdio: 'ignore' });
fs.unlinkSync(rawWav);
console.log('Built bgm.mp3 (42.0s calm ambient)');

// 5. Copy all shared assets into landscape/assets and portrait/assets
function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

for (const t of targets) {
  copyDirRecursive(sharedAssets, t);
  console.log(`Synced assets -> ${t}`);
}
