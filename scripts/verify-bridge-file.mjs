import assert from 'node:assert/strict';
import { deflateRawSync, deflateSync, inflateSync } from 'node:zlib';
import { BridgeFileReader, bridgeCrc32, bridgeCsvLine, bridgeTableFromFile, buildBridgeFile, parseBridgeCsv } from '../src/utils/bridgeFile.ts';

const encoder = new TextEncoder();
const headers = Array.from({ length: 211 }, (_, column) => `Column ${column + 1}`);
headers[0] = 'Tracking Number'; headers[1] = 'Status'; headers[2] = 'Assigned Hub'; headers[3] = 'Notes';
const rows = Array.from({ length: 600 }, (_, rowId) => {
  if (rowId === 3) return [];
  const row = Array.from({ length: rowId % 19 === 0 ? 8 : headers.length }, (_, column) => `r${rowId}c${column}`);
  row[0] = `TRACK-${rowId}`;
  row[1] = rowId < 256 ? 'Delivered' : rowId < 512 ? 'Pending' : 'مرتجع';
  row[2] = ['Alex', 'القاهرة', 'Giza'][rowId % 3];
  row[3] = ['', 'line one\nline two', 'comma,quote"', '\r\n', '📦 العربية'][rowId % 5];
  if (row.length === headers.length) row[210] = `آخر عمود ${rowId}\r\n"مقتبس",📦`;
  return row;
});
const original = structuredClone(rows);
const built = await buildBridgeFile({ headers, rows, sheets: [{ name: 'المصدر', firstRow: 0, rowCount: rows.length }] }, 'synthetic.csv', 'csv');
assert.ok(built.conversionMs >= 0 && built.indexBuildMs >= 0);
const reader = await BridgeFileReader.open(built.blob);
assert.equal(reader.version, 2);
assert.equal(reader.rowCount, rows.length);
assert.deepEqual(reader.headers, headers);
assert.deepEqual(reader.sheets, [{ name: 'المصدر', firstRow: 0, rowCount: rows.length }]);
assert.equal(reader.sourceName, 'synthetic.csv');
assert.equal(reader.metrics.blocksRead, 0, 'Opening indexed BRI reads metadata without inflating data blocks');

let fullScanComparisons = 0;
const expectedIds = (filters) => rows.flatMap((row, rowId) => filters.every(({ columnIndex, values }) => !values.length || values.includes(row[columnIndex] ?? '')) ? [rowId] : []);
async function compare(filters, offset = 0, limit = 100) {
  const ids = expectedIds(filters);
  const safeOffset = ids.length ? Math.min(offset, Math.floor((ids.length - 1) / limit) * limit) : 0;
  const page = await reader.query(filters, offset, limit);
  assert.deepEqual(page, { rowIds: ids.slice(safeOffset, safeOffset + limit), rows: ids.slice(safeOffset, safeOffset + limit).map((id) => rows[id]), total: ids.length, offset: safeOffset, limit });
  fullScanComparisons++;
  return page;
}
await compare([{ columnIndex: 1, values: ['مرتجع'] }], 0, 10);
assert.equal(reader.metrics.blocksRead, 1, 'Selective filter only decompresses the block containing its requested rows');
assert.equal(reader.metrics.blocksTotal, 3);
const readsBeforeCache = reader.metrics.blocksRead;
await compare([{ columnIndex: 1, values: ['مرتجع'] }], 10, 10);
assert.equal(reader.metrics.blocksRead, readsBeforeCache, 'Changing pages within a cached block does not reread or decompress it');
await compare([], 250, 20);
assert.equal(reader.metrics.blocksRead, 3, 'Page across row 256 reads exactly the two additional blocks');
await compare([], 590, 100);
await compare([{ columnIndex: 1, values: ['Delivered', 'مرتجع'] }, { columnIndex: 2, values: ['القاهرة'] }], 17, 31);
await compare([{ columnIndex: 1, values: ['does not exist'] }]);
assert.deepEqual(await reader.rowsByIds([599, 0, 255, 256, 511, 512, 599]), [599, 0, 255, 256, 511, 512, 599].map((id) => rows[id]));
assert.deepEqual(await reader.allRows(), original, 'All rows, variable lengths and all 211 columns round-trip');
assert.strictEqual(await reader.exportBri(), built.blob, 'Unchanged v2 file exports without rebuilding its blocks');

await reader.edit(30, 1, 'New status'); rows[30][1] = 'New status';
await compare([{ columnIndex: 1, values: ['New status'] }]);
await compare([{ columnIndex: 1, values: ['Delivered'] }]);
await reader.edit(599, 210, 'تم التعديل,"quoted"\nnew line'); rows[599][210] = 'تم التعديل,"quoted"\nnew line';
await reader.edit(3, 210, 'value inserted into an empty row'); rows[3] = Array(211).fill(''); rows[3][210] = 'value inserted into an empty row';
assert.equal(reader.dirtyCells, 3);
const exported = await reader.exportBri();
const reopened = await BridgeFileReader.open(exported);
assert.deepEqual(await reopened.allRows(), rows, 'Edited BRI export preserves full data, including edits beyond a short row length');
assert.deepEqual((await reopened.query([{ columnIndex: 1, values: ['New status'] }])).rowIds, [30]);
const csv = parseBridgeCsv(await (await reader.exportCsv()).text());
assert.deepEqual(csv.shift(), headers);
assert.deepEqual(csv, rows.map((row) => Array.from({ length: headers.length }, (_, column) => row[column] ?? '')), 'CSV export pads missing trailing fields while retaining every exact cell value');
await reader.edit(30, 1, original[30][1]); rows[30][1] = original[30][1];
assert.equal(reader.dirtyCells, 2, 'Reverting a cell removes its dirty marker');
await compare([{ columnIndex: 1, values: ['New status'] }]);
await compare([{ columnIndex: 1, values: ['Delivered'] }]);
await assert.rejects(() => reader.edit(600, 1, 'bad'));
await assert.rejects(() => reader.edit(0, 211, 'bad'));
await assert.rejects(() => reader.query([], 0, 501));
await assert.rejects(() => reader.query([], -1, 100));

const empty = await buildBridgeFile({ headers: ['Status', 'Notes'], rows: [] });
const emptyReader = await BridgeFileReader.open(empty.blob);
assert.deepEqual(await emptyReader.query([]), { rows: [], rowIds: [], total: 0, offset: 0, limit: 100 });
assert.deepEqual(parseBridgeCsv(await (await emptyReader.exportCsv()).text()), [['Status', 'Notes']]);
const csvText = '\uFEFFStatus,Notes\r\nA,"line one\nline two"\r\n,"comma, quote ""x"""\r\n\r\n';
assert.deepEqual(await bridgeTableFromFile(new File([csvText], 'synthetic.csv')), { headers: ['Status', 'Notes'], rows: [['A', 'line one\nline two'], ['', 'comma, quote "x"'], ['']] });
assert.deepEqual(parseBridgeCsv('"",\r\n'), [['', '']]);
assert.throws(() => parseBridgeCsv('a\r\n"unterminated'), /CSV/);
await assert.rejects(() => bridgeTableFromFile(new File([''], 'empty.csv')));
await assert.rejects(() => buildBridgeFile({ headers: ['A'], rows: [['too', 'wide']] }));
await assert.rejects(() => buildBridgeFile({ headers: ['A'], rows: [[42]] }));
const sparseRow = Array(3); sparseRow[2] = 'value';
await assert.rejects(() => buildBridgeFile({ headers: ['A', 'B', 'C'], rows: [sparseRow] }), 'Sparse input must never serialize as unreadable JSON nulls');

// A small independent v1 writer verifies compatibility with native DeflateStream.
function v1File(header, data, groupSizes = [3, 2, 100]) {
  const records = [header, ...data];
  const blocks = [];
  let firstRecord = 0, rawOffset = 0;
  for (const size of groupSizes) {
    if (firstRecord >= records.length) break;
    const group = records.slice(firstRecord, firstRecord + size);
    const raw = encoder.encode((firstRecord === 0 ? '\uFEFF' : '') + group.map(bridgeCsvLine).join(''));
    const payload = deflateRawSync(raw);
    blocks.push({ firstRecord, recordCount: group.length, rawOffset, raw, payload });
    firstRecord += group.length; rawOffset += raw.length;
  }
  assert.equal(firstRecord, records.length);
  const prefix = new Uint8Array(28 + blocks.length * 28);
  prefix.set(encoder.encode('BOSTA001'));
  const view = new DataView(prefix.buffer);
  view.setUint32(8, 1, true); view.setBigInt64(12, BigInt(rawOffset), true);
  view.setUint32(20, blocks.length, true); view.setUint32(24, records.length, true);
  blocks.forEach((block, i) => {
    const at = 28 + i * 28;
    view.setInt32(at, block.firstRecord, true); view.setInt32(at + 4, block.recordCount, true);
    view.setBigInt64(at + 8, BigInt(block.rawOffset), true); view.setInt32(at + 16, block.raw.length, true);
    view.setInt32(at + 20, block.payload.length, true); view.setUint32(at + 24, bridgeCrc32(block.raw), true);
  });
  return new Blob([prefix, ...blocks.map((block) => block.payload)]);
}
const legacyHeaders = ['Status', 'Assigned Hub', 'Notes'];
const legacyRows = [['A', 'Alex', 'quoted "x", y'], ['', 'القاهرة', 'multiline\nvalue'], ['B', '', '📦'], ['B', 'Giza'], ['A', 'Alex', 'last']];
const legacyFile = v1File(legacyHeaders, legacyRows);
const legacy = await BridgeFileReader.open(legacyFile);
assert.equal(legacy.version, 1);
assert.deepEqual(legacy.headers, legacyHeaders);
assert.equal(legacy.metrics.blocksRead, 1, 'Legacy open only reads its header block');
assert.deepEqual(await legacy.allRows(), legacyRows);
assert.equal(legacy.indexes.getSummaries().length, 0);
await legacy.buildIndexes();
assert.deepEqual((await legacy.query([{ columnIndex: 0, values: ['B'] }])).rowIds, [2, 3]);
assert.deepEqual(await (await BridgeFileReader.open(await legacy.exportBri())).allRows(), legacyRows, 'Legacy file upgrades to v2 without dropping values');
const headerOnlyBlock = await BridgeFileReader.open(v1File(legacyHeaders, legacyRows, [1, 2, 100]));
assert.deepEqual(await headerOnlyBlock.rowsByIds([0, 4]), [legacyRows[0], legacyRows[4]], 'Header-only first block is supported');
const bomValueRows = [['\uFEFFpart of data', 'Alex', 'literal BOM'], ['B', 'Alex', 'end']];
const bomValues = await BridgeFileReader.open(v1File(legacyHeaders, bomValueRows, [1, 100]));
assert.deepEqual(await bomValues.allRows(), bomValueRows, 'BOM is stripped from the first file header only, never from later data blocks');

async function rewriteMetadata(blob, change) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const old = new DataView(bytes.buffer);
  const packedLength = old.getUint32(12, true);
  const metadata = JSON.parse(inflateSync(bytes.subarray(32, 32 + packedLength)).toString('utf8'));
  change(metadata);
  const raw = encoder.encode(JSON.stringify(metadata)), packed = deflateSync(raw);
  const prefix = bytes.slice(0, 32), view = new DataView(prefix.buffer);
  view.setUint32(12, packed.length, true); view.setUint32(16, raw.length, true); view.setUint32(20, bridgeCrc32(raw), true);
  return new Blob([prefix, packed, bytes.subarray(32 + packedLength)]);
}
const v2Bytes = new Uint8Array(await built.blob.arrayBuffer());
await assert.rejects(() => BridgeFileReader.open(built.blob.slice(0, 20)));
await assert.rejects(() => BridgeFileReader.open(built.blob.slice(0, built.blob.size - 1)));
await assert.rejects(() => BridgeFileReader.open(new Blob([built.blob, new Uint8Array([0])])));
const unknownVersion = v2Bytes.slice(); new DataView(unknownVersion.buffer).setUint32(8, 77, true);
await assert.rejects(() => BridgeFileReader.open(new Blob([unknownVersion])));
const badMetadataCrc = v2Bytes.slice(); badMetadataCrc[20] ^= 1;
await assert.rejects(() => BridgeFileReader.open(new Blob([badMetadataCrc])));
await assert.rejects(async () => BridgeFileReader.open(await rewriteMetadata(built.blob, (metadata) => metadata.blocks[1].firstRow++)));
await assert.rejects(async () => BridgeFileReader.open(await rewriteMetadata(built.blob, (metadata) => metadata.indexes[0].counts[0]++)));
await assert.rejects(async () => BridgeFileReader.open(await rewriteMetadata(built.blob, (metadata) => metadata.indexes[0].name = 'Wrong column')));
const badBlockCrc = await BridgeFileReader.open(await rewriteMetadata(built.blob, (metadata) => metadata.blocks[1].crc32 = (metadata.blocks[1].crc32 ^ 1) >>> 0));
await assert.rejects(() => badBlockCrc.rowsByIds([256]));
const legacyBytes = new Uint8Array(await legacyFile.arrayBuffer());
const badLegacyCrc = legacyBytes.slice(); badLegacyCrc[52] ^= 1;
await assert.rejects(() => BridgeFileReader.open(new Blob([badLegacyCrc])));
const badLegacyOffset = legacyBytes.slice(); new DataView(badLegacyOffset.buffer).setBigInt64(28 + 28 + 8, 1n, true);
await assert.rejects(() => BridgeFileReader.open(new Blob([badLegacyOffset])));
await assert.rejects(() => BridgeFileReader.open(legacyFile.slice(0, legacyFile.size - 1)));

// LRU eviction is bounded and never loses a patch on an evicted block.
const cacheRows = Array.from({ length: 6 * 256 + 1 }, (_, row) => [String(row), row % 2 ? 'A' : 'B']);
const cached = await BridgeFileReader.open((await buildBridgeFile({ headers: ['Tracking Number', 'Status'], rows: cacheRows })).blob);
await cached.edit(0, 1, 'Changed');
await cached.rowsByIds([256, 512, 768, 1024, 1280, 1536]);
const beforeReread = cached.metrics.blocksRead;
assert.deepEqual(await cached.rowsByIds([0]), [['0', 'Changed']]);
assert.equal(cached.metrics.blocksRead, beforeReread + 1, 'An evicted block is read once on demand');
assert.deepEqual((await cached.query([{ columnIndex: 1, values: ['Changed'] }])).rowIds, [0]);

// Keep 79 blocks while using only two columns, so this is a small correctness
// test, not another 211-column performance benchmark.
const partialRows = Array.from({ length: 20_000 }, (_, row) => [String(row), row % 2 ? 'A' : 'B']);
const partialBlob = (await buildBridgeFile({ headers: ['Tracking Number', 'Status'], rows: partialRows })).blob;
const partial = await BridgeFileReader.open(partialBlob);
assert.equal(partial.metrics.blocksTotal, 79);
assert.equal(partial.metrics.blocksRead, 0);
await partial.edit(257, 1, 'Changed');
const readsBeforeExport = partial.metrics.blocksRead;
assert.equal(readsBeforeExport, 1, 'A cold single-cell edit reads exactly its own block');
const firstExport = await partial.exportBri();
assert.equal(partial.metrics.blocksRead, readsBeforeExport, 'Export reuses the edited cached block and never decodes the other 78 blocks');
assert.strictEqual(await partial.exportBri(), firstExport, 'Repeated export with no intervening edit returns the same cached Blob');
assert.equal(partial.metrics.blocksRead, readsBeforeExport);

function compressedBlockPayloads(bytes) {
  const packedLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(12, true);
  const metadata = JSON.parse(inflateSync(bytes.subarray(32, 32 + packedLength)).toString('utf8'));
  let offset = 32 + packedLength;
  return metadata.blocks.map((block) => {
    const payload = bytes.slice(offset, offset + block.compressedLength);
    offset += block.compressedLength;
    return payload;
  });
}
const originalPayloads = compressedBlockPayloads(new Uint8Array(await partialBlob.arrayBuffer()));
const editedPayloads = compressedBlockPayloads(new Uint8Array(await firstExport.arrayBuffer()));
assert.equal(editedPayloads.length, originalPayloads.length);
for (let block = 0; block < originalPayloads.length; block++) {
  if (block === 1) assert.notDeepEqual(editedPayloads[block], originalPayloads[block]);
  else assert.deepEqual(editedPayloads[block], originalPayloads[block], `Unchanged compressed block ${block} is copied byte-for-byte`);
}
await partial.edit(600, 1, 'Second change');
const secondExport = await partial.exportBri();
assert.notStrictEqual(secondExport, firstExport, 'A subsequent edit invalidates the export cache');
assert.strictEqual(await partial.exportBri(), secondExport, 'The refreshed export is cached');
const firstSnapshot = await BridgeFileReader.open(firstExport);
const secondSnapshot = await BridgeFileReader.open(secondExport);
assert.deepEqual(await firstSnapshot.rowsByIds([257, 600]), [['257', 'Changed'], ['600', 'B']], 'Earlier exported Blob remains an immutable snapshot');
assert.deepEqual(await secondSnapshot.rowsByIds([257, 600]), [['257', 'Changed'], ['600', 'Second change']]);
assert.deepEqual((await secondSnapshot.query([{ columnIndex: 1, values: ['Second change'] }])).rowIds, [600], 'Incremental export serializes updated indexes');
assert.strictEqual(await secondSnapshot.exportBri(), secondExport, 'Reopened unchanged v2 file exports its original Blob');

// If the dirty block has been evicted, export only re-decodes that one block.
await partial.rowsByIds([1024, 1280, 1536, 1792]);
await partial.edit(257, 1, 'Changed again');
await partial.rowsByIds([2048, 2304, 2560, 2816]);
const readsAfterEviction = partial.metrics.blocksRead;
await partial.exportBri();
assert.equal(partial.metrics.blocksRead, readsAfterEviction + 2, 'Only the two dirty blocks are re-read after eviction, never all 79');

console.log(`Bridge files passed: v2 full-cell/variable-row round-trip, ${fullScanComparisons} indexed full-scan comparisons, selective reads and bounded cache, incremental 79-block export/cache invalidation, edit/export/reopen, CSV quoting/Unicode, empty data, v1 compatibility, corruption/truncation and unknown versions.`);
