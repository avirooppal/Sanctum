import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');
const sourceLogo = path.join(repoRoot, 'design-inspirations', 'logo.jpg');
const outDir = path.join(repoRoot, 'apps', 'desktop', 'build');
const outIco = path.join(outDir, 'icon.ico');

if (!fs.existsSync(sourceLogo)) {
  throw new Error(`Source logo not found at ${sourceLogo}`);
}

fs.mkdirSync(outDir, { recursive: true });

const tmpPng = path.join(os.tmpdir(), `sanctum-icon-256-${process.pid}.png`);

try {
  // Convert logo.jpg to a crisp 256x256 32-bit ARGB PNG using built-in Windows System.Drawing
  const psScript = [
    'Add-Type -AssemblyName System.Drawing;',
    `$src = [System.Drawing.Image]::FromFile('${sourceLogo.replace(/'/g, "''")}');`,
    '$bmp = New-Object System.Drawing.Bitmap(256, 256, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb);',
    '$g = [System.Drawing.Graphics]::FromImage($bmp);',
    '$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic;',
    '$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality;',
    '$g.Clear([System.Drawing.Color]::White);',
    '$g.DrawImage($src, 0, 0, 256, 256);',
    `$bmp.Save('${tmpPng.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png);`,
    '$g.Dispose(); $bmp.Dispose(); $src.Dispose();',
  ].join(' ');

  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    stdio: 'pipe',
  });

  const pngBytes = fs.readFileSync(tmpPng);
  // Verify PNG signature
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (pngBytes.length < 8 || !pngBytes.subarray(0, 8).equals(pngSig)) {
    throw new Error('Generated intermediate file is not a valid PNG.');
  }

  // Build standard PNG-in-ICO container (256x256, 32-bit RGBA)
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // Reserved
  header.writeUInt16LE(1, 2); // Type: ICO
  header.writeUInt16LE(1, 4); // Image count: 1

  const entry = Buffer.alloc(16);
  entry.writeUInt8(0, 0); // Width: 0 means 256px
  entry.writeUInt8(0, 1); // Height: 0 means 256px
  entry.writeUInt8(0, 2); // Color palette count
  entry.writeUInt8(0, 3); // Reserved
  entry.writeUInt16LE(1, 4); // Color planes
  entry.writeUInt16LE(32, 6); // Bits per pixel
  entry.writeUInt32LE(pngBytes.length, 8); // Size of image data
  entry.writeUInt32LE(22, 12); // Offset of image data (6 + 16)

  const icoBuffer = Buffer.concat([header, entry, pngBytes]);
  fs.writeFileSync(outIco, icoBuffer);
  console.log(`Generated ${outIco} (${icoBuffer.length} bytes, 256x256 PNG-in-ICO)`);
} finally {
  if (fs.existsSync(tmpPng)) {
    fs.unlinkSync(tmpPng);
  }
}
