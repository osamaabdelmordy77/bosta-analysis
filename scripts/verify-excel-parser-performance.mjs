import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { transform } from 'esbuild';
import * as XLSX from 'xlsx';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const baselineSource = execFileSync('git', ['show', 'HEAD:src/utils/excelParser.ts'], { cwd: root, encoding: 'utf8' });
async function compileReader(source) {
  const compiled = (await transform(source, { loader: 'ts', target: 'es2022', format: 'cjs' })).code;
  const module = { exports: {} };
  // Compile both revisions identically, including SheetJS's CommonJS interop.
  // No source file, input workbook, or generated fixture is overwritten.
  new Function('require', 'module', 'exports', compiled)(require, module, module.exports);
  return module.exports.parseExcelBuffer;
}
const baselineReader = await compileReader(baselineSource);
const parseExcelBuffer = await compileReader(await readFile(path.join(root, 'src/utils/excelParser.ts'), 'utf8'));
const toArrayBuffer = (bytes) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
const parse = (reader, bytes, dashboard) => reader(toArrayBuffer(bytes), 'parity-fixture', 'parity.xlsx', '2026-11-05', {}, { includeDashboardRecords: dashboard });

const results = [];
for (const date1904 of [false, true]) {
  const wb = XLSX.utils.book_new();
  const headers = ['Tracking Number', 'Business', 'Shipment Type', 'Package Size', 'Items', 'Assigned Hub', 'Received Time', 'First Receiving By', ...Array.from({ length: 203 }, (_, i) => `Extra ${i + 1}`)];
  const rows = [
    ['Synthetic report'], [], headers,
    ['00001234', '  Merchant   A  ', 'Delivery', 'Small', 0, 'Alex', 46000.75, 'Operator', null, '', false, 0, 'line 1\nline 2', 'عربي'],
    ['00001234', 'Duplicate raw row remains in source', 'Delivery'],
    [null, 'Missing tracking raw row remains in source'],
    [1234567890123, 'Numeric tracking'],
    [1e22, 'Large numeric tracking'],
    ['  ', 'Whitespace tracking'],
    [],
    ['NULL', 'Null-marker tracking'],
    ['LAST', '', false, 'Large', 2, 'Cairo'],
  ];
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws.I4 = { t: 'e', v: 7 };
  ws.J4 = { t: 'e', v: 0 };
  ws.K4 = { t: 'b', v: false };
  ws.O4 = { t: 'n', v: 3.1415926, z: '0.00' };
  ws.P4 = { t: 'n', v: 46000.75, z: 'yyyy-mm-dd hh:mm:ss' };
  ws.Q4 = { t: 'n', v: 42, f: '40+2' };
  ws.R4 = { t: 'n', f: '1+1' }; // Cached-result behaviour must remain unchanged.
  ws.S4 = { t: 's', v: 'cached text', f: '"cached text"' };
  ws.T4 = { t: 's', v: 'rich text', r: '<r><rPr><b/></rPr><t>rich</t></r><r><t> text</t></r>' };
  ws['!ref'] = 'A1:HC512'; // Large blank used-range tail must not create source rows.
  ws['!rows'] = [{}, {}, {}, { hidden: true }];
  ws['!cols'] = [{ hidden: true }];
  XLSX.utils.book_append_sheet(wb, ws, 'Raw values');

  const offset = XLSX.utils.aoa_to_sheet([
    ['Tracking Number', 'Business', 'Shipment Type', 'Items'],
    ['OFFSET-1', 'Merchant B', 'Exchange', 3],
    [],
    ['OFFSET-2', 'Merchant C', 'Return', 0],
  ], { origin: 'C5' });
  offset['!ref'] = 'C5:Q256';
  XLSX.utils.book_append_sheet(wb, offset, 'Offset range');
  XLSX.utils.book_append_sheet(wb, {}, 'Empty');
  wb.Workbook = { WBProps: { date1904 } };

  for (const bookType of ['xlsx', 'xls', 'xlsb']) {
    const bytes = XLSX.write(wb, { type: 'buffer', bookType, compression: true, bookSST: true });
    for (const dashboard of [false, true]) {
      const expected = parse(baselineReader, bytes, dashboard);
      const actual = parse(parseExcelBuffer, bytes, dashboard);
      assert.deepEqual(actual, expected, `${bookType}, date1904=${date1904}, dashboard=${dashboard}`);
      assert.equal(actual.sourceSheets[0].headers.length, 211);
      assert.ok(actual.sourceSheets[0].rows.some((row) => row.values[1] === 'Missing tracking raw row remains in source'));
      assert.ok(actual.sourceSheets[0].rows.some((row) => row.values[1] === 'Duplicate raw row remains in source'));
      results.push({ format: bookType, date1904, dashboard, source_rows: actual.stats.totalRowsRead, parity: true });
    }
  }
}

for (const { csv, expectedNote } of [
  { csv: '\uFEFFTracking Number,Business,Notes\r\n00001,Merchant,"quoted, comma"\r\n00002,Other,"line 1\r\nline 2"\r\n', expectedNote: 'line 1\r\nline 2' },
  { csv: 'Tracking Number;Business;Items\n00001;Merchant;0\n00002;Other;3\n' },
]) {
  const bytes = Buffer.from(csv, 'utf8');
  for (const dashboard of [false, true]) {
    const actual = parse(parseExcelBuffer, bytes, dashboard);
    assert.deepEqual(actual, parse(baselineReader, bytes, dashboard));
    if (expectedNote !== undefined) assert.equal(actual.sourceSheets[0].rows[1].values[2], expectedNote, 'Quoted CSV cells preserve their original CRLF, not normalized LF');
  }
}
console.log(JSON.stringify({ event: 'excel_parser_parity_passed', cases: results.length + 4, checks: 'all returned fields; formulas and cached values; raw dates/zeroes/errors/booleans; duplicates; missing tracking; 211 columns; quoted CSV CRLF preservation; sparse and offset ranges; both dashboard modes', results }));

const benchmarkAt = process.argv.indexOf('--benchmark');
if (benchmarkAt !== -1) {
  const input = process.argv[benchmarkAt + 1];
  if (!input) throw new Error('Pass an existing local fixture after --benchmark. No file is uploaded or modified.');
  const bytes = await readFile(path.resolve(input));
  const samples = [];
  let expectedDigest;
  for (const [name, reader] of [['baseline', baselineReader], ['optimized', parseExcelBuffer], ['optimized', parseExcelBuffer], ['baseline', baselineReader]]) {
    globalThis.gc?.();
    const started = performance.now();
    const parsed = parse(reader, bytes, false);
    const elapsed = performance.now() - started;
    const hash = createHash('sha256');
    for (const sheet of parsed.sourceSheets) {
      hash.update(JSON.stringify({ index: sheet.index, name: sheet.name, dateSystem: sheet.dateSystem, headerRowNumber: sheet.headerRowNumber, headers: sheet.headers }));
      for (const row of sheet.rows) hash.update(JSON.stringify(row));
    }
    hash.update(JSON.stringify({ records: parsed.records, hubLabels: parsed.hubLabels, allHeaders: parsed.allHeaders, stats: parsed.stats }));
    const digest = hash.digest('hex');
    expectedDigest ??= digest;
    assert.equal(digest, expectedDigest, 'The benchmark must preserve every returned source value and result statistic.');
    samples.push({ reader: name, parse_ms: +elapsed.toFixed(3), source_rows: parsed.sourceSheets.reduce((sum, sheet) => sum + sheet.rows.length, 0), bytes: bytes.length, digest, memory: process.memoryUsage().rss });
  }
  console.log(JSON.stringify({ event: 'excel_parser_benchmark', scope: 'Node raw XLSX parsing and extraction only; excludes network, SQL, browser rendering and editing; ABBA order, no filesystem cache reset', samples }));
}
