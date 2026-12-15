import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { extractDocumentText } from '@sanctum/core/capabilities';

/** Build a valid minimal ZIP archive (method 8 deflate) in memory for testing DOCX/XLSX/PPTX/ODT/EPUB. */
function makeZip(entries: Record<string, string>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.from(content, 'utf8');
    const compBuf = zlib.deflateRawSync(rawBuf);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8); // Deflate
    local.writeUInt32LE(0, 14); // CRC (not checked by extractor)
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    localParts.push(local, nameBuf, compBuf);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(compBuf.length, 20);
    cd.writeUInt32LE(rawBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt32LE(offset, 42);

    cdParts.push(cd, nameBuf);
    offset += local.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const count = Object.keys(entries).length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

describe('extractDocumentText (universal zero-dependency extractor)', () => {
  it('extracts text from DOCX (Word)', () => {
    const docx = makeZip({
      'word/document.xml':
        '<w:document><w:body><w:p><w:r><w:t>Q1: Explain Lean Manufacturing &amp; Six Sigma.</w:t></w:r></w:p><w:p><w:r><w:t>Q2: Define EOQ.</w:t></w:r></w:p></w:body></w:document>',
    });
    const res = extractDocumentText('Industrial_Management_Revision.docx', docx);
    expect(res.extracted).toBe(true);
    expect(res.text).toContain('Q1: Explain Lean Manufacturing & Six Sigma.');
    expect(res.text).toContain('Q2: Define EOQ.');
  });

  it('extracts text from PPTX (PowerPoint) slides and notes', () => {
    const pptx = makeZip({
      'ppt/slides/slide1.xml': '<p:sld><a:p><a:r><a:t>Sanctum Pitch Deck</a:t></a:r></a:p></p:sld>',
      'ppt/notesSlides/notesSlide1.xml': '<p:notes><a:p><a:r><a:t>Speaker note here</a:t></a:r></a:p></p:notes>',
    });
    const res = extractDocumentText('deck.pptx', pptx);
    expect(res.extracted).toBe(true);
    expect(res.text).toContain('--- Slide 1 ---');
    expect(res.text).toContain('Sanctum Pitch Deck');
    expect(res.text).toContain('Speaker note here');
  });

  it('extracts text from XLSX (Excel) shared strings and values', () => {
    const xlsx = makeZip({
      'xl/sharedStrings.xml': '<sst><si><t>Product</t></si><si><t>Price</t></si><si><t>Widget</t></si></sst>',
      'xl/worksheets/sheet1.xml':
        '<worksheet><sheetData><row><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row><row><c t="s"><v>2</v></c><c><v>42</v></c></row></sheetData></worksheet>',
    });
    const res = extractDocumentText('budget.xlsx', xlsx);
    expect(res.extracted).toBe(true);
    expect(res.text).toContain('Product\tPrice');
    expect(res.text).toContain('Widget\t42');
  });

  it('extracts text from ODT, EPUB, RTF, IPYNB, HTML, and UTF-16 text files', () => {
    const odt = makeZip({
      'content.xml': '<office:document-content><text:p>OpenDocument paragraph</text:p></office:document-content>',
    });
    expect(extractDocumentText('notes.odt', odt).text).toContain('OpenDocument paragraph');

    const epub = makeZip({
      'OEBPS/ch1.xhtml': '<html><body><h1>Chapter 1</h1><p>Local ebooks work.</p></body></html>',
    });
    expect(extractDocumentText('book.epub', epub).text).toContain('Local ebooks work.');

    const rtf = Buffer.from('{\\rtf1\\ansi{\\fonttbl\\f0 Arial;}Hello\\par World!}', 'utf8');
    const rtfRes = extractDocumentText('memo.rtf', rtf);
    expect(rtfRes.extracted).toBe(true);
    expect(rtfRes.text).toContain('Hello');
    expect(rtfRes.text).toContain('World!');

    const ipynb = Buffer.from(
      JSON.stringify({
        cells: [
          { cell_type: 'markdown', source: ['# Analysis'] },
          { cell_type: 'code', source: ['print(2 + 2)'] },
        ],
      }),
      'utf8',
    );
    const nbRes = extractDocumentText('demo.ipynb', ipynb);
    expect(nbRes.text).toContain('# Analysis');
    expect(nbRes.text).toContain('print(2 + 2)');

    const html = Buffer.from('<html><head><style>body{color:red}</style></head><body><p>Clean HTML</p></body></html>');
    expect(extractDocumentText('page.html', html).text).toBe('Clean HTML');

    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('UTF-16 log line', 'utf16le')]);
    expect(extractDocumentText('app.customlog', utf16).text).toBe('UTF-16 log line');

    // Pure binary image buffer is rejected cleanly
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    expect(extractDocumentText('photo.png', pngHeader).extracted).toBe(false);
  });
});
