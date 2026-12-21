import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inflateRawSync, crc32 } from 'node:zlib';
import vm from 'node:vm';

// The admin page's file writers are plain browser script: load the file as the browser would (no document here,
// so only the writers are set up).
vm.runInThisContext(readFileSync(new URL('../transcript-download-admin.js', import.meta.url), 'utf8'));
const { xlsx, csv, splitSheets } = globalThis.TranscriptFiles;

// Reads a zip back through its central directory, checking every entry's sizes and checksum.
function unzip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = bytes.length - 22;
  assert.equal(view.getUint32(end, true), 0x06054b50, 'end record');
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  assert.equal(at + view.getUint32(end + 12, true), end, 'the directory ends where the end record starts');
  const files = {};
  for (let i = 0; i < count; i += 1) {
    assert.equal(view.getUint32(at, true), 0x02014b50, 'directory entry');
    const [crc, packed, size, nameLength, offset] = [view.getUint32(at + 16, true), view.getUint32(at + 20, true), view.getUint32(at + 24, true), view.getUint16(at + 28, true), view.getUint32(at + 42, true)];
    const name = Buffer.from(bytes.subarray(at + 46, at + 46 + nameLength)).toString('utf8');
    assert.equal(view.getUint32(offset, true), 0x04034b50, `local header of ${name}`);
    assert.equal(view.getUint16(offset + 8, true), 8, 'deflate');
    assert.deepEqual([view.getUint32(offset + 14, true), view.getUint32(offset + 18, true), view.getUint32(offset + 22, true)], [crc, packed, size], `both headers of ${name} agree`);
    const start = offset + 30 + view.getUint16(offset + 26, true) + view.getUint16(offset + 28, true);
    const data = inflateRawSync(bytes.subarray(start, start + packed));
    assert.equal(data.length, size, `size of ${name}`);
    assert.equal(crc32(data), crc, `checksum of ${name}`);
    files[name] = data.toString('utf8');
    at += 46 + nameLength;
  }
  return files;
}
const open = async (blob) => unzip(new Uint8Array(await blob.arrayBuffer()));

test('the Excel file is a valid zip with the parts a workbook needs, one sheet per license', async () => {
  const head = ['license', 'text'];
  const blob = await xlsx([{ name: 'License 1', head, rows: [['lc1', 'hi'], ['lc1', '']] }, { name: 'License 2', head, rows: [['lc2', 'yo']] }]);
  assert.equal(blob.type, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  const files = await open(blob);
  assert.deepEqual(Object.keys(files), ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml']);
  assert.match(files['xl/workbook.xml'], /<sheet name="License 1" sheetId="1" r:id="rId1"\/><sheet name="License 2" sheetId="2" r:id="rId2"\/>/);
  assert.match(files['xl/_rels/workbook.xml.rels'], /Id="rId2"[^>]*Target="worksheets\/sheet2.xml"/);
  assert.match(files['[Content_Types].xml'], /PartName="\/xl\/worksheets\/sheet2.xml"/);
  assert.match(files['_rels/.rels'], /Target="xl\/workbook.xml"/);
  const cell = (text) => `<c t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
  assert.ok(files['xl/worksheets/sheet1.xml'].includes(`<sheetData><row>${cell('license')}${cell('text')}</row><row>${cell('lc1')}${cell('hi')}</row><row>${cell('lc1')}<c/></row></sheetData>`));
  assert.ok(files['xl/worksheets/sheet2.xml'].includes(`<row>${cell('lc2')}${cell('yo')}</row>`));
});

test('what customers type cannot break the file: markup is escaped, characters XML refuses are dropped, a formula stays text, a cell is cut at Excel\'s limit', async () => {
  const nasty = ['<b>&"quotes"</b>', 'bell\u0007 and lone \ud83d surrogate', '=HYPERLINK("http://x")', 'line one\nline two 😀 你好', 'x'.repeat(40000)];
  const files = await open(await xlsx([{ name: 'A/B:C*?[x]', head: ['h'], rows: nasty.map((text) => [text]) }]));
  const sheet = files['xl/worksheets/sheet1.xml'];
  const cells = [...sheet.matchAll(/<t xml:space="preserve">([\s\S]*?)<\/t>/g)].map((m) => m[1]);
  assert.deepEqual(cells.slice(0, 5), ['h', '&lt;b&gt;&amp;"quotes"&lt;/b&gt;', 'bell and lone  surrogate', '=HYPERLINK("http://x")', 'line one\nline two 😀 你好']);
  assert.equal(cells[5].length, 32767);
  assert.ok(!sheet.includes('<f>'), 'no formula cells');
  assert.match(files['xl/workbook.xml'], /<sheet name="A B C   x "/, 'characters a sheet name cannot have are replaced');
});

test('a sheet too long for Excel continues on a second sheet with the heading repeated', async () => {
  const rows = Array.from({ length: 5 }, (_, i) => [`r${i}`]);
  assert.deepEqual(splitSheets([{ name: 'License 1', head: ['h'], rows }, { name: 'License 2', head: ['h'], rows: [] }], 2).map((s) => [s.name, s.rows.length]), [['License 1', 2], ['License 1 (2)', 2], ['License 1 (3)', 1], ['License 2', 0]]);
  const files = await open(await xlsx([{ name: 'License 1', head: ['h'], rows }], { sheetRows: 3 }));
  assert.equal((files['xl/worksheets/sheet1.xml'].match(/<row>/g) || []).length, 4);
  assert.equal((files['xl/worksheets/sheet2.xml'].match(/<row>/g) || []).length, 3);
  assert.match(files['xl/workbook.xml'], /name="License 1 \(2\)"/);
});

test('a large sheet is written in pieces and still reads back whole', async () => {
  const rows = Array.from({ length: 4500 }, (_, i) => ['lc1', `message ${i}`]);
  const files = await open(await xlsx([{ name: 'License 1', head: ['license', 'text'], rows }]));
  assert.equal((files['xl/worksheets/sheet1.xml'].match(/<row>/g) || []).length, 4501);
  assert.ok(files['xl/worksheets/sheet1.xml'].includes('message 4499'));
});

test('the CSV opens in Excel as UTF-8, quotes what needs it and defuses formula-like text', async () => {
  const text = await csv(['a', 'b'], [['x', '=1+1'], ['say "hi", ok', 'two\nlines'], ['-5', '你好']]).text();
  assert.equal(text, 'a,b\r\nx,\'=1+1\r\n"say ""hi"", ok","two\nlines"\r\n\'-5,你好\r\n', 'Blob.text() drops the byte-order mark');
  const bytes = new Uint8Array(await csv(['a'], []).arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
});
