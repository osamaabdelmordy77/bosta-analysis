import assert from 'node:assert/strict';
import { BridgeIndexes, buildBridgeIndexes } from '../src/utils/bridgeIndex.ts';

const headers = ['Tracking Number', 'Status', 'Assigned Hub', 'City', 'Shipment Type', 'Notes', 'Business', 'Blank', 'Constant', 'Flag', 'Business ID', 'Exact Values', 'Anything Unique', 'Created At'];
const exactValues = ['', ' x', 'x', 'X', 'القاهرة', '__proto__', 'constructor', 'a\u0000b', '📦'];
const rows = Array.from({ length: 67 }, (_, row) => [
  `TRACK-${row}`, ['Delivered', 'Pending', 'مرتجع', ''][row % 4], ['Alex', 'Cairo', 'Giza'][row % 3],
  ['القاهرة', 'الإسكندرية'][row % 2], ['Delivery', 'Return'][row % 2], `private note ${row % 2}`,
  `Merchant ${row % 5}`, '', 'same', String(row % 2), `business-${row % 3}`, exactValues[row % exactValues.length],
  `unique-${row}`, `2026-12-${String(row % 4 + 1).padStart(2, '0')}`,
]);
const original = structuredClone(rows);
const serialized = buildBridgeIndexes(headers, rows);
assert.deepEqual(rows, original, 'Index creation never modifies source values');
assert.ok(serialized.length > 0 && serialized.length <= 12);
for (const excluded of [0, 5, 7, 8, 10, 12, 13]) assert.ok(!serialized.some((index) => index.columnIndex === excluded), `Excluded unhelpful column ${headers[excluded]}`);
assert.equal(buildBridgeIndexes(headers, rows, { maxColumns: 1 })[0].columnIndex, 1, 'Important operational status outranks generic binary values');
assert.equal(buildBridgeIndexes(headers, rows, { maxColumns: 0 }).length, 0);
assert.equal(buildBridgeIndexes(headers, rows, { maxDistinctValues: 1 }).length, 0);
assert.equal(buildBridgeIndexes(headers, rows, { maxIndexBytes: 0 }).length, 0);
const limited = buildBridgeIndexes(headers, rows, { maxColumns: 2, maxIndexBytes: 90 });
assert.ok(limited.length <= 2 && limited.reduce((sum, index) => sum + index.indexBytes, 0) <= 90, 'Index selection honors a shared byte budget');
assert.deepEqual(buildBridgeIndexes(headers, []), []);
assert.deepEqual(buildBridgeIndexes(['Status'], [['A'], ['B']]), [], 'Unique values are not indexed');
const operationalHeaders = ['Attempt 1 HuB Name', 'Current Hub Display Code', 'Delivery State', 'Assigned Hub', 'Current Hub', 'Package Size'];
const operationalRows = Array.from({ length: 40 }, (_, row) => operationalHeaders.map(() => String(row % 2)));
assert.deepEqual(buildBridgeIndexes(operationalHeaders, operationalRows, { maxColumns: 3 }).map((index) => index.columnIndex), [2, 3, 4], 'Actual Bosta operational fields outrank attempt hubs and redundant display codes');
const lateDifference = Array.from({ length: 257 }, () => ['same', '']);
lateDifference[256][0] = 'last-row difference';
lateDifference[256][1] = 'آخر صف';
const lateIndexes = buildBridgeIndexes(['Status', 'Assigned Hub'], lateDifference);
assert.deepEqual(lateIndexes.map((index) => ({ values: index.values, counts: index.counts })), [
  { values: ['same', 'last-row difference'], counts: [256, 1] },
  { values: ['', 'آخر صف'], counts: [256, 1] },
], 'The constant-column fast path examines the last row and preserves dictionary order and prefix counts');
const lateStore = new BridgeIndexes(lateDifference.length, lateIndexes);
assert.deepEqual(lateStore.matchingRows([{ columnIndex: 0, values: ['last-row difference'] }], 0, 10), { rowIds: [256], total: 1 });
assert.deepEqual(lateStore.matchingRows([{ columnIndex: 1, values: ['آخر صف'] }], 0, 10), { rowIds: [256], total: 1 });
const lateInvalid = Array.from({ length: 257 }, () => ['same']);
lateInvalid[256][0] = 42;
assert.throws(() => buildBridgeIndexes(['Status'], lateInvalid), /strings/, 'A late non-string is not mistaken for a constant column');
lateInvalid[1][0] = 'early difference';
assert.throws(() => buildBridgeIndexes(['Status'], lateInvalid), /strings/, 'A late non-string remains rejected after leaving the constant prefix');

const store = new BridgeIndexes(rows.length, serialized);
const expectedRows = (filters) => rows.flatMap((row, rowId) => filters.every((filter) => !filter.values.length || filter.values.includes(row[filter.columnIndex] ?? '')) ? [rowId] : []);
let comparisons = 0;
function compare(filters, offset = 0, limit = rows.length) {
  const expected = expectedRows(filters);
  assert.deepEqual(store.matchingRows(filters, offset, limit), { rowIds: expected.slice(offset, offset + limit), total: expected.length });
  comparisons++;
}
compare([]);
compare([], 30, 33);
compare([], 100, 5);
compare([], 0, 0);
compare([{ columnIndex: 1, values: ['Delivered', 'مرتجع'] }]);
compare([{ columnIndex: 1, values: ['Delivered', 'Delivered'] }], 3, 6);
compare([{ columnIndex: 1, values: ['Delivered', 'مرتجع'] }, { columnIndex: 2, values: ['Cairo'] }], 2, 4);
compare([{ columnIndex: 1, values: ['Delivered', 'Pending'] }, { columnIndex: 1, values: ['Pending', 'مرتجع'] }]);
compare([{ columnIndex: 1, values: ['Delivered'] }, { columnIndex: 1, values: ['Pending'] }]);
compare([{ columnIndex: 1, values: ['missing value'] }]);
compare([{ columnIndex: 0, values: [] }]);
for (const value of exactValues) compare([{ columnIndex: 11, values: [value] }]);
for (let offset = 0; offset < 75; offset += 3) {
  compare([{ columnIndex: 1, values: ['', 'مرتجع'] }], offset, 4);
  compare([{ columnIndex: 1, values: ['', 'مرتجع'] }, { columnIndex: 2, values: ['Cairo', 'Alex'] }], offset, 4);
}

// Exercise arbitrary filter order, cached pages and independent full-scan results.
let seed = 0x4132ab;
const random = (maximum) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % maximum; };
for (let run = 0; run < 200; run++) {
  const summaries = store.getSummaries();
  const filters = [];
  for (let i = 0, count = random(5); i < count; i++) {
    const column = summaries[random(summaries.length)];
    const values = column.values.filter(() => random(3) === 0).map(({ value }) => value);
    filters.push({ columnIndex: column.columnIndex, values });
  }
  compare(filters, random(80), random(20));
}

// Edits cross word boundaries, add values, remove values and reuse empty slots.
for (const [rowId, columnIndex, value] of [[0, 1, 'جديد'], [31, 1, 'جديد'], [32, 2, 'New hub'], [66, 11, 'emoji 📦'], [1, 1, 'Delivered'], [0, 1, 'Delivered']]) {
  store.applyEdit(rowId, columnIndex, rows[rowId][columnIndex], value);
  rows[rowId][columnIndex] = value;
  for (const index of store.getSummaries()) {
    assert.equal(index.values.reduce((sum, entry) => sum + entry.count, 0), rows.length);
    for (const entry of index.values) compare([{ columnIndex: index.columnIndex, values: [entry.value] }], 1, 8);
  }
  compare([{ columnIndex: 1, values: ['Delivered', 'جديد'] }, { columnIndex: 2, values: ['New hub', 'Cairo'] }]);
}
// Repeated edits gradually make a formerly low-cardinality column unique.
for (let rowId = 0; rowId < rows.length; rowId++) {
  store.applyEdit(rowId, 9, rows[rowId][9], `edited-${rowId}`);
  rows[rowId][9] = `edited-${rowId}`;
}
for (let rowId = 0; rowId < rows.length; rowId++) compare([{ columnIndex: 9, values: [`edited-${rowId}`] }]);
store.applyEdit(0, 0, rows[0][0], 'unindexed edit');
rows[0][0] = 'unindexed edit';
compare([]);
const afterEdits = store.serialize();
const restored = new BridgeIndexes(rows.length, afterEdits);
for (const summary of restored.getSummaries()) for (const entry of summary.values) {
  const filters = [{ columnIndex: summary.columnIndex, values: [entry.value] }];
  assert.deepEqual(restored.matchingRows(filters, 0, rows.length).rowIds, expectedRows(filters));
}
assert.deepEqual(restored.serialize(), afterEdits, 'Edited bitmap serialization is lossless');

const beforeInvalidEdit = store.serialize();
assert.throws(() => store.applyEdit(0, 1, 'stale source value', 'bad'), /stale/);
assert.throws(() => store.applyEdit(67, 1, rows[0][1], 'bad'), /row/);
assert.throws(() => store.applyEdit(0, 1, rows[0][1], null), /strings/);
assert.deepEqual(store.serialize(), beforeInvalidEdit, 'Rejected edits are atomic');
assert.throws(() => store.matchingRows([{ columnIndex: 0, values: ['TRACK-0'] }], 0, 5), /no bridge index/);
assert.throws(() => store.matchingRows([], -1, 5), /offset/);
assert.throws(() => store.matchingRows([], 0, 0.5), /limit/);
assert.throws(() => store.matchingRows([{ columnIndex: 1, values: [null] }], 0, 5), /strings/);
assert.throws(() => buildBridgeIndexes(['Status'], [['a'], ['b'], [42]]), /strings/);
assert.throws(() => buildBridgeIndexes(headers, rows, { maxDistinctValues: -1 }), /distinct/);
assert.deepEqual(new BridgeIndexes(0, []).matchingRows([], 0, 5), { rowIds: [], total: 0 });
assert.throws(() => new BridgeIndexes(0, [{ columnIndex: 0, name: 'Status', values: ['A'], counts: [0], bitmaps: [''], distinctCount: 1, indexBytes: 9 }]), /indexes/);

function corrupt(mutator, message) {
  const data = structuredClone(serialized);
  mutator(data);
  assert.throws(() => new BridgeIndexes(original.length, data), message);
}
corrupt((data) => data.push(structuredClone(data[0])), /Repeated.*column/);
corrupt((data) => data[0].values[1] = data[0].values[0], /Repeated.*value/);
corrupt((data) => data[0].counts[0]++, /count mismatch/);
corrupt((data) => data[0].distinctCount++, /dictionary/);
corrupt((data) => data[0].indexBytes++, /byte size/);
corrupt((data) => data[0].bitmaps[0] = '*'.repeat(data[0].bitmaps[0].length), /encoding/);
corrupt((data) => data[0].bitmaps[0] = data[0].bitmaps[0].slice(0, -1), /length/);
corrupt((data) => data[0].bitmaps[1] = data[0].bitmaps[0], /overlap/);
corrupt((data) => {
  const bytes = Buffer.from(data[0].bitmaps[0], 'base64');
  bytes[bytes.length - 1] |= 128;
  data[0].bitmaps[0] = bytes.toString('base64');
  data[0].counts[0]++;
}, /exactly the source rows/);
// Test both legal padding lengths, and canonical unused padding bits.
for (const count of [3, 31, 32, 33, 63, 64, 65, 95, 96, 97]) {
  const data = Array.from({ length: count }, (_, row) => [String(row % 2)]);
  const index = buildBridgeIndexes(['Status'], data);
  const reopened = new BridgeIndexes(count, index);
  assert.deepEqual(reopened.matchingRows([{ columnIndex: 0, values: ['1'] }], 0, count), {
    rowIds: data.flatMap((row, rowId) => row[0] === '1' ? [rowId] : []), total: Math.floor(count / 2),
  });
}
const padded = buildBridgeIndexes(['Status'], [['A'], ['B'], ['A']]);
const nonCanonical = structuredClone(padded);
const encoded = nonCanonical[0].bitmaps[0];
nonCanonical[0].bitmaps[0] = encoded.slice(0, -3) + 'B==';
assert.throws(() => new BridgeIndexes(3, nonCanonical), /encoding/);

console.log(`Bridge bitmap indexes passed: ${comparisons} full-scan comparisons, exact Unicode/empty values, AND/OR, paged/cached queries, selective bounded indexes, edits and serialization, 32-bit boundaries, corruption and atomic failures.`);
