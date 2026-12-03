import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile, unlink, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { BridgeFileReader, bridgeTableFromFile, buildBridgeFile, bridgeCsvLine } from '../src/utils/bridgeFile.ts';

const inputIndex = process.argv.indexOf('--input');
const input = inputIndex < 0 ? null : process.argv[inputIndex + 1];
const round = value => +value.toFixed(3);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const headers = ['Tracking Number', 'Delivery State', 'Current Hub', 'DropOff City', 'Shipment Type', 'Package Size', 'Business', 'Notes', ...Array.from({ length: 203 }, (_, i) => `Source Column ${i + 9}`)];
const states = ['Delivered', 'In Transit', 'Returned', 'Pending'];
let file;
if (input) file = new File([await readFile(input)], path.basename(input));
else {
  // Fixture generation is outside the measured workflow. The resulting CSV is exactly 18 MB.
  const rows = Array.from({ length: 20_000 }, (_, i) => {
    const row = Array(211).fill('');
    row[0] = `SYN-${String(i).padStart(8, '0')}`; row[1] = states[i % states.length];
    row[2] = `Hub ${i % 8}`; row[3] = ['Cairo', 'Giza', 'Alexandria', 'Tanta', 'Aswan', 'Mansoura'][i % 6];
    row[4] = ['Delivery', 'Exchange', 'Return'][i % 3]; row[5] = ['Small', 'Medium', 'Large'][i % 3]; row[6] = `Merchant ${i % 31}`;
    for (let c = 8; c < row.length; c += 20) row[c] = String((i * 17 + c) % 10_000);
    return row;
  });
  let remaining = 18_000_000 - Buffer.byteLength(bridgeCsvLine(headers)) - rows.reduce((sum, row) => sum + Buffer.byteLength(bridgeCsvLine(row)), 0);
  for (let i = 0; i < rows.length; i++) {
    const length = Math.floor(remaining / (rows.length - i));
    const bytes = Buffer.allocUnsafe(Math.ceil(length * 3 / 4) + 3);
    let state = (i + 1) | 0;
    for (let n = 0; n < bytes.length; n++) { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; bytes[n] = state & 255; }
    rows[i][7] = bytes.toString('base64').slice(0, length); remaining -= length;
  }
  const csv = bridgeCsvLine(headers) + rows.map(bridgeCsvLine).join('');
  assert.equal(Buffer.byteLength(csv), 18_000_000);
  file = new File([csv], 'synthetic-20000x211-18mb.csv');
}

const tempDir = await mkdtemp(path.join(os.tmpdir(), 'bosta-bridge-benchmark-'));
const savedFile = path.join(tempDir, 'uploaded.bri');
let saved = false;
const server = createServer(async (request, response) => {
  try {
    if (request.method !== 'POST' || request.url !== '/bridge') { response.writeHead(404).end(); return; }
    const chunks = []; let size = 0;
    for await (const chunk of request) { size += chunk.length; if (size > 128 * 1024 * 1024) throw new Error('Upload too large'); chunks.push(chunk); }
    const bytes = Buffer.concat(chunks);
    await writeFile(savedFile, bytes, { mode: 0o600 }); saved = true;
    response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ bytes: size, sha256: hash(bytes) }));
  } catch (error) { response.writeHead(500).end(JSON.stringify({ error: String(error) })); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
  const started = performance.now();
  const table = await bridgeTableFromFile(file);
  const parsedAt = performance.now();
  const result = await buildBridgeFile(table, file.name, path.extname(file.name).slice(1));
  const convertedAt = performance.now();
  const expectedHash = hash(new Uint8Array(await result.blob.arrayBuffer()));
  const uploadStarted = performance.now();
  const response = await fetch(`http://127.0.0.1:${server.address().port}/bridge`, { method: 'POST', body: result.blob });
  assert.equal(response.status, 200);
  const upload = await response.json();
  assert.equal(upload.sha256, expectedHash); assert.equal(upload.bytes, result.blob.size);
  const uploadedAt = performance.now();
  const reader = await BridgeFileReader.open(result.blob);
  const openedAt = performance.now();
  const decoded = await reader.allRows();
  const decodedAt = performance.now();
  const page = await reader.query([], 0, 100);
  assert.equal(page.rows.length, Math.min(100, table.rows.length));
  if (reader.rowCount) {
    const lastRow = reader.rowCount - 1, lastColumn = reader.headers.length - 1;
    const original = decoded[lastRow][lastColumn] ?? '';
    await reader.edit(lastRow, lastColumn, original + ' verified edit');
    assert.equal((await reader.rowsByIds([lastRow]))[0][lastColumn], original + ' verified edit');
    await reader.edit(lastRow, lastColumn, original);
  }
  const readyAt = performance.now();
  // Verify content outside the timing window. A shortened preview cannot pass this check.
  assert.deepEqual(reader.headers, table.headers); assert.deepEqual(decoded, table.rows);
  const candidate = reader.indexes.getSummaries()[0];
  let indexedQuery = null;
  if (candidate) {
    const filter = [{ columnIndex: candidate.columnIndex, values: [candidate.values[0].value] }];
    const queryStarted = performance.now();
    const selected = reader.indexes.matchingRows(filter, 0, 100);
    const indexOnlyMs = performance.now() - queryStarted;
    const scanStarted = performance.now();
    const expected = table.rows.flatMap((row, rowId) => (row[candidate.columnIndex] ?? '') === filter[0].values[0] ? [rowId] : []);
    const fullScanMs = performance.now() - scanStarted;
    assert.equal(selected.total, expected.length); assert.deepEqual(selected.rowIds, expected.slice(0, 100));
    const cold = await BridgeFileReader.open(result.blob), before = cold.metrics.blocksRead;
    const dataStarted = performance.now(); await cold.query(filter, 0, 100);
    indexedQuery = { column: candidate.name, distinct_values: candidate.distinctCount, matches: selected.total, index_only_ms: round(indexOnlyMs), full_scan_ms: round(fullScanMs), cold_matching_page_ms: round(performance.now() - dataStarted), blocks_read: cold.metrics.blocksRead - before, blocks_total: cold.metrics.blocksTotal };
  }
  console.log(JSON.stringify({
    file: file.name, source_bytes: file.size, rows: reader.rowCount, columns: reader.headers.length,
    bri_bytes: result.blob.size, compression_ratio: round(result.blob.size / file.size),
    indexed_columns: reader.indexes.getSummaries().map(({ name, distinctCount }) => ({ name, distinctCount })),
    phases_ms: { source_read_and_parse: round(parsedAt - started), conversion_with_indexes: round(convertedAt - parsedAt), index_build_included_in_conversion: round(result.indexBuildMs), isolated_loopback_upload_and_file_write: round(uploadedAt - uploadStarted), metadata_open: round(openedAt - uploadedAt), decode_all_rows: round(decodedAt - openedAt), first_page_and_verified_edit: round(readyAt - decodedAt), total_node_proxy_pipeline: round(readyAt - started) },
    indexed_query: indexedQuery, all_rows_verified: true, upload_bytes_verified: true,
    proxy_within_1000ms: readyAt - started <= 1000,
    measurement_scope: 'Node proxy, isolated loopback HTTP and temporary file storage. Includes full decode and an edit. Does NOT measure browser rendering/input, production Laravel upload/auth/database, or a real LAN. Not an end-to-end acceptance pass.',
  }, null, 2));
} finally {
  await new Promise(resolve => server.close(resolve));
  if (saved) await unlink(savedFile);
  await rmdir(tempDir);
}
