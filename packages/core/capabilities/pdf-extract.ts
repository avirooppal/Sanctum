import zlib from 'node:zlib';

function decodePdfLiteralString(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= raw.length) break;
    const esc = raw[i]!;
    switch (esc) {
      case 'n':
        out += '\n';
        break;
      case 'r':
        out += '\r';
        break;
      case 't':
        out += '\t';
        break;
      case 'b':
        out += '\b';
        break;
      case 'f':
        out += '\f';
        break;
      case '(':
        out += '(';
        break;
      case ')':
        out += ')';
        break;
      case '\\':
        out += '\\';
        break;
      case '\r':
        if (raw[i + 1] === '\n') i += 1;
        break;
      case '\n':
        break;
      default: {
        if (esc >= '0' && esc <= '7') {
          let oct = esc;
          if (i + 1 < raw.length && raw[i + 1]! >= '0' && raw[i + 1]! <= '7') {
            oct += raw[++i]!;
            if (i + 1 < raw.length && raw[i + 1]! >= '0' && raw[i + 1]! <= '7') {
              oct += raw[++i]!;
            }
          }
          out += String.fromCharCode(parseInt(oct, 8));
        } else {
          out += esc;
        }
        break;
      }
    }
  }
  return out;
}

function decodePdfHexString(hex: string): string {
  const cleaned = hex.replace(/\s+/g, '');
  if (!cleaned) return '';
  const padded = cleaned.length % 2 === 1 ? `${cleaned}0` : cleaned;
  const bytes = Buffer.from(padded, 'hex');
  // UTF-16BE BOM check
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
    }
    return out;
  }
  return bytes.toString('latin1');
}

const MAX_PDF_INPUT_BYTES = 10 * 1024 * 1024;
const MAX_PDF_INFLATE_BYTES = 4 * 1024 * 1024;
const MAX_PDF_STREAMS = 512;
const MAX_PDF_TEXT_CHARS = 4 * 1024 * 1024;

function extractBtEtBlocks(content: string): string[] {
  const blocks: string[] = [];
  let cursor = 0;
  while (cursor < content.length) {
    const btIdx = content.indexOf('BT', cursor);
    if (btIdx === -1) break;
    const beforeOk = btIdx === 0 || /[\s/<>[\]()]/.test(content[btIdx - 1]!);
    const afterOk = btIdx + 2 >= content.length || /[\s/<>[\]()]/.test(content[btIdx + 2]!);
    if (!beforeOk || !afterOk) {
      cursor = btIdx + 2;
      continue;
    }
    const etIdx = content.indexOf('ET', btIdx + 2);
    if (etIdx === -1) {
      blocks.push(content.slice(btIdx + 2));
      break;
    }
    blocks.push(content.slice(btIdx + 2, etIdx));
    cursor = etIdx + 2;
  }
  if (blocks.length === 0) {
    blocks.push(content);
  }
  return blocks;
}

function extractTextOperatorsFromStream(content: string): string[] {
  const lines: string[] = [];
  const blocks = extractBtEtBlocks(content);

  for (const block of blocks) {
    let currentLine = '';
    let i = 0;
    while (i < block.length) {
      const ch = block[i]!;

      // Skip comments
      if (ch === '%') {
        while (i < block.length && block[i] !== '\n' && block[i] !== '\r') i += 1;
        continue;
      }

      // Literal string (...)
      if (ch === '(') {
        let depth = 1;
        let raw = '';
        i += 1;
        while (i < block.length && depth > 0) {
          const c = block[i]!;
          if (c === '\\') {
            raw += c;
            if (i + 1 < block.length) {
              raw += block[i + 1]!;
              i += 2;
            } else {
              i += 1;
            }
            continue;
          }
          if (c === '(') depth += 1;
          else if (c === ')') {
            depth -= 1;
            if (depth === 0) {
              i += 1;
              break;
            }
          }
          raw += c;
          i += 1;
        }
        // Check following operator
        const rest = block.slice(i, i + 16).trimStart();
        if (/^(Tj|'|")/.test(rest)) {
          currentLine += decodePdfLiteralString(raw);
          if (rest.startsWith("'") || rest.startsWith('"')) {
            if (currentLine.trim()) lines.push(currentLine.trim());
            currentLine = '';
          }
        }
        continue;
      }

      // Hex string <...> (not << >> dict)
      if (ch === '<' && block[i + 1] !== '<') {
        const end = block.indexOf('>', i + 1);
        if (end !== -1) {
          const hex = block.slice(i + 1, end);
          i = end + 1;
          const rest = block.slice(i, i + 16).trimStart();
          if (/^(Tj|'|")/.test(rest)) {
            currentLine += decodePdfHexString(hex);
          }
          continue;
        }
      }

      // Array [...] TJ
      if (ch === '[') {
        let arrText = '';
        i += 1;
        while (i < block.length && block[i] !== ']') {
          const ac = block[i]!;
          if (ac === '(') {
            let depth = 1;
            let raw = '';
            i += 1;
            while (i < block.length && depth > 0) {
              const c = block[i]!;
              if (c === '\\') {
                raw += c;
                if (i + 1 < block.length) {
                  raw += block[i + 1]!;
                  i += 2;
                } else {
                  i += 1;
                }
                continue;
              }
              if (c === '(') depth += 1;
              else if (c === ')') {
                depth -= 1;
                if (depth === 0) {
                  i += 1;
                  break;
                }
              }
              raw += c;
              i += 1;
            }
            arrText += decodePdfLiteralString(raw);
            continue;
          }
          if (ac === '<' && block[i + 1] !== '<') {
            const end = block.indexOf('>', i + 1);
            if (end !== -1) {
              arrText += decodePdfHexString(block.slice(i + 1, end));
              i = end + 1;
              continue;
            }
          }
          // Large negative kerning indicates a word space
          if (ac === '-' || (ac >= '0' && ac <= '9')) {
            let numStr = ac;
            let j = i + 1;
            while (j < block.length && /[0-9.]/.test(block[j]!)) {
              numStr += block[j]!;
              j += 1;
            }
            const num = Number(numStr);
            if (Number.isFinite(num) && num <= -120 && arrText && !arrText.endsWith(' ')) {
              arrText += ' ';
            }
            i = j;
            continue;
          }
          i += 1;
        }
        if (block[i] === ']') i += 1;
        const rest = block.slice(i, i + 16).trimStart();
        if (rest.startsWith('TJ')) {
          currentLine += arrText;
        }
        continue;
      }

      // Line positioning operators Td, TD, T*, Tm
      if (
        (ch === 'T' && (block[i + 1] === 'd' || block[i + 1] === 'D' || block[i + 1] === '*')) &&
        (i === 0 || /\s/.test(block[i - 1]!)) &&
        (i + 2 >= block.length || /\s/.test(block[i + 2]!))
      ) {
        if (currentLine.trim()) {
          lines.push(currentLine.trim());
          currentLine = '';
        }
        i += 2;
        continue;
      }

      i += 1;
    }

    if (currentLine.trim()) {
      lines.push(currentLine.trim());
    }
  }

  return lines;
}

/**
 * Zero-dependency offline PDF text extractor using Node's built-in `zlib.inflateSync`
 * to decompress `FlateDecode` content streams and parse PDF text operators (`Tj`, `TJ`, `'`, `"`).
 */
export function extractPdfText(buffer: Buffer): string {
  if (!Buffer.isBuffer(buffer) || buffer.length < 5) {
    throw new Error('Invalid PDF buffer.');
  }
  if (buffer.length > MAX_PDF_INPUT_BYTES) {
    throw new Error(`PDF exceeds maximum supported size of ${MAX_PDF_INPUT_BYTES} bytes.`);
  }
  const header = buffer.subarray(0, 16).toString('latin1');
  if (!header.includes('%PDF-')) {
    throw new Error('File does not have a valid %PDF- header.');
  }

  const latin = buffer.toString('latin1');
  if (/\/Encrypt\b/.test(latin)) {
    throw new Error('Encrypted PDFs cannot be extracted locally.');
  }

  const collectedLines: string[] = [];
  let totalChars = 0;
  let streamCount = 0;
  let cursor = 0;
  while (cursor < latin.length) {
    const streamIdx = latin.indexOf('stream', cursor);
    if (streamIdx === -1) break;

    // Ensure 'stream' is followed by CRLF or LF
    let dataStart = streamIdx + 6;
    if (latin[dataStart] === '\r' && latin[dataStart + 1] === '\n') {
      dataStart += 2;
    } else if (latin[dataStart] === '\n') {
      dataStart += 1;
    } else {
      cursor = streamIdx + 6;
      continue;
    }

    const endIdx = latin.indexOf('endstream', dataStart);
    if (endIdx === -1) break;

    streamCount += 1;
    if (streamCount > MAX_PDF_STREAMS) break;

    let dataEnd = endIdx;
    if (dataEnd > dataStart && latin[dataEnd - 1] === '\n') dataEnd -= 1;
    if (dataEnd > dataStart && latin[dataEnd - 1] === '\r') dataEnd -= 1;

    // Inspect stream dictionary right before `stream`
    const dictRegion = latin.slice(Math.max(0, streamIdx - 512), streamIdx);
    const isFlate = /\/Filter\s*(?:\[[^\]]*\/FlateDecode[^\]]*\]|\/FlateDecode\b|\/Fl\b)/.test(
      dictRegion,
    );

    const rawBytes = buffer.subarray(dataStart, dataEnd);
    let decodedStream: string | null = null;

    if (isFlate) {
      try {
        decodedStream = zlib
          .inflateSync(rawBytes, { maxOutputLength: MAX_PDF_INFLATE_BYTES })
          .toString('latin1');
      } catch {
        try {
          decodedStream = zlib
            .inflateRawSync(rawBytes, { maxOutputLength: MAX_PDF_INFLATE_BYTES })
            .toString('latin1');
        } catch {
          decodedStream = null;
        }
      }
    } else if (rawBytes.length <= MAX_PDF_INFLATE_BYTES) {
      decodedStream = rawBytes.toString('latin1');
    }

    if (decodedStream) {
      const lines = extractTextOperatorsFromStream(decodedStream);
      for (const line of lines) {
        if (line) {
          collectedLines.push(line);
          totalChars += line.length;
          if (totalChars >= MAX_PDF_TEXT_CHARS) break;
        }
      }
      if (totalChars >= MAX_PDF_TEXT_CHARS) break;
    }

    cursor = endIdx + 9;
  }

  const result = collectedLines.join('\n').trim();
  if (!result) {
    throw new Error(
      'No extractable text found in PDF (it may be a scanned image-only PDF or empty).',
    );
  }
  return result;
}
