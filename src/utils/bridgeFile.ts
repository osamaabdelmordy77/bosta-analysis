import { BridgeIndexes, buildBridgeIndexes, type BridgeFilter, type SerializedBridgeIndex } from './bridgeIndex';
import type { BridgeMetrics } from '../types/bridge';

const MAGIC_V1 = 'BOSTA001', MAGIC_V2 = 'BOSTA002', HEADER_BYTES = 32;
const MAX_METADATA_BYTES = 32 * 1024 * 1024, MAX_BLOCK_BYTES = 64 * 1024 * 1024;
const CACHE_BLOCKS = 4, BLOCK_ROWS = 256;
// Preserve BOM code points inside later legacy blocks; only the file parser strips the initial BOM.
const encoder = new TextEncoder(), decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export interface BridgeSheetInfo { name: string; firstRow: number; rowCount: number; dateSystem?: string }
interface BlockInfo { firstRow: number; rowCount: number; rawLength: number; compressedLength: number; crc32: number; offset?: number; csvHeader?: boolean }
interface BridgeMetadata {
  version: 2; headers: string[]; rowCount: number; blocks: BlockInfo[];
  indexes: SerializedBridgeIndex[]; sheets?: BridgeSheetInfo[]; sourceName?: string; sourceFormat?: string;
}
export interface BridgeBuildResult { blob: Blob; conversionMs: number; indexBuildMs: number }
export interface BridgeTable { headers: string[]; rows: string[][]; sheets?: BridgeSheetInfo[] }
export function emptyBridgeMetrics(): BridgeMetrics {
  return { conversionMs: 0, indexBuildMs: 0, metadataReadMs: 0, blockReadMs: 0, inflateMs: 0, crcMs: 0, parseMs: 0, queryMs: 0, workerTotalMs: 0, blocksRead: 0, cacheHits: 0, blocksTotal: 0 };
}
const crcTable = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let value = i;
  for (let bit = 0; bit < 8; bit++) value = (value & 1) ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  crcTable[i] = value >>> 0;
}
export function bridgeCrc32(bytes: Uint8Array): number {
  let value = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) value = crcTable[(value ^ bytes[i]) & 255] ^ (value >>> 8);
  return (~value) >>> 0;
}
function buffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer as ArrayBuffer : bytes.slice().buffer as ArrayBuffer;
}
async function compress(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([buffer(bytes)]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
}
async function inflate(bytes: Uint8Array, expected: number, format: 'deflate' | 'deflate-raw'): Promise<Uint8Array> {
  if (!Number.isSafeInteger(expected) || expected < 1 || expected > MAX_BLOCK_BYTES) throw new Error('حجم كتلة البريدج غير صالح.');
  const reader = new Blob([buffer(bytes)]).stream().pipeThrough(new DecompressionStream(format)).getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > expected) throw new Error('تجاوز فك الضغط الحجم المسجل في الفهرس.');
      chunks.push(value);
    }
  } catch (error) { await reader.cancel().catch(() => undefined); throw error; }
  finally { reader.releaseLock(); }
  if (length !== expected) throw new Error('طول الكتلة لا يطابق فهرس البريدج.');
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}
/** Parse complete logical records, including quoted newlines and empty cells. */
export function parseBridgeCsv(text: string, stripBom = true): string[][] {
  if (stripBom && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows: string[][] = [];
  let row: string[] = [], start = 0, quoted = false, quotedField = false;
  const field = (end: number) => {
    if (end === start) return '';
    const raw = text.slice(start, end);
    if (!quotedField) return raw;
    if (raw[raw.length - 1] !== '"') throw new Error('نهاية خلية CSV المقتبسة غير صالحة.');
    return raw.slice(1, -1).replace(/""/g, '"');
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') { if (text[i + 1] === '"') i++; else quoted = false; }
    } else if (ch === '"' && i === start) { quoted = true; quotedField = true; }
    else if (ch === ',') { row.push(field(i)); start = i + 1; quotedField = false; }
    else if (ch === '\r' || ch === '\n') {
      row.push(field(i)); rows.push(row); row = []; quotedField = false;
      if (ch === '\r' && text[i + 1] === '\n') i++;
      start = i + 1;
    }
  }
  if (quoted) throw new Error('انتهى CSV داخل خلية مقتبسة.');
  if (start < text.length || row.length) { row.push(field(text.length)); rows.push(row); }
  return rows;
}
export function bridgeCsvLine(row: string[]): string {
  return row.map(value => /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value).join(',') + '\r\n';
}
async function assembleBridge(metadata: BridgeMetadata, payloads: BlobPart[]): Promise<Blob> {
  const rawMetadata = encoder.encode(JSON.stringify(metadata));
  if (rawMetadata.length > MAX_METADATA_BYTES) throw new Error('فهرس الملف أكبر من الحد المدعوم.');
  const packed = await compress(rawMetadata), prefix = new Uint8Array(HEADER_BYTES);
  prefix.set(encoder.encode(MAGIC_V2));
  const view = new DataView(prefix.buffer);
  view.setUint32(8, 2, true); view.setUint32(12, packed.length, true); view.setUint32(16, rawMetadata.length, true);
  view.setUint32(20, bridgeCrc32(rawMetadata), true); view.setUint32(24, metadata.blocks.length, true); view.setUint32(28, metadata.rowCount, true);
  return new Blob([prefix.buffer, buffer(packed), ...payloads], { type: 'application/octet-stream' });
}
export async function buildBridgeFile(table: BridgeTable, sourceName = 'data.csv', sourceFormat = 'csv', progress?: (message: string) => void): Promise<BridgeBuildResult> {
  const started = performance.now(), { headers, rows } = table;
  if (!headers.length || headers.length > 16384) throw new Error('عدد أعمدة الملف غير صالح.');
  for (const row of rows) {
    if (row.length > headers.length) throw new Error('قيم أو أعمدة البيانات غير صالحة.');
    for (let c = 0; c < row.length; c++) if (typeof row[c] !== 'string') throw new Error('قيم أو أعمدة البيانات غير صالحة.');
  }
  progress?.('بناء فهارس الأعمدة ذات القيم المتكررة…');
  const indexStarted = performance.now();
  const indexes = buildBridgeIndexes(headers, rows), indexBuildMs = performance.now() - indexStarted;
  const blocks: BlockInfo[] = [], payloads: Uint8Array[] = [];
  progress?.('ضغط كتل البريدج وتجهيز الملف المفهرس…');
  // Bounded compression pool, rather than a stream per record or column.
  for (let first = 0; first < rows.length; first += BLOCK_ROWS * 4) {
    const jobs: Array<Promise<{ block: BlockInfo; payload: Uint8Array }>> = [];
    for (let offset = first; offset < Math.min(rows.length, first + BLOCK_ROWS * 4); offset += BLOCK_ROWS) {
      const firstRow = offset;
      jobs.push((async () => {
        const slice = rows.slice(firstRow, firstRow + BLOCK_ROWS), raw = encoder.encode(JSON.stringify(slice));
        if (raw.length > MAX_BLOCK_BYTES) throw new Error('كتلة البيانات أكبر من الحد المدعوم.');
        const checksum = bridgeCrc32(raw), payload = await compress(raw);
        return { block: { firstRow, rowCount: slice.length, rawLength: raw.length, compressedLength: payload.length, crc32: checksum }, payload };
      })());
    }
    for (const result of await Promise.all(jobs)) { blocks.push(result.block); payloads.push(result.payload); }
  }
  const metadata: BridgeMetadata = { version: 2, headers, rowCount: rows.length, blocks, indexes, sheets: table.sheets, sourceName, sourceFormat };
  const blob = await assembleBridge(metadata, payloads.map(buffer));
  return { blob, conversionMs: performance.now() - started, indexBuildMs };
}
export async function bridgeTableFromFile(file: Blob & { name?: string }, progress?: (message: string) => void): Promise<BridgeTable> {
  if (file.size > 128 * 1024 * 1024) throw new Error('يتجاوز الملف حد التحويل المحلي (128 MiB).');
  const name = file.name || 'data.csv';
  if (/\.csv$/i.test(name)) {
    progress?.('قراءة وتحليل CSV كاملًا…');
    const parsed = parseBridgeCsv(decoder.decode(new Uint8Array(await file.arrayBuffer()))), headers = parsed.shift();
    if (!headers?.length) throw new Error('ملف CSV فارغ.');
    if (parsed.some(row => row.length > headers.length)) throw new Error('توجد صفوف بأعمدة أكثر من صف العناوين.');
    return { headers, rows: parsed };
  }
  if (!/\.xlsx?$/i.test(name)) throw new Error('اختر ملف BRI أو CSV أو Excel.');
  progress?.('قراءة Excel واستخراج كل بيانات المصدر…');
  const { parseExcelBuffer } = await import('./excelParser');
  const parsed = parseExcelBuffer(await file.arrayBuffer(), 'bridge-local', name, '2000-01-01', {}, { includeDashboardRecords: false });
  let headers: string[] | undefined;
  const rows: string[][] = [], sheets: BridgeSheetInfo[] = [];
  for (const sheet of parsed.sourceSheets) {
    if (!sheet.headers.length) continue;
    if (headers && (headers.length !== sheet.headers.length || headers.some((header, i) => header !== sheet.headers[i]))) throw new Error('أوراق Excel لها عناوين مختلفة؛ صدّر كل ورقة إلى CSV مستقل للحفاظ على جميع البيانات.');
    headers ||= sheet.headers;
    const firstRow = rows.length;
    for (const row of sheet.rows) rows.push(row.values.map(value => value == null ? '' : String(value)));
    sheets.push({ name: sheet.name, firstRow, rowCount: rows.length - firstRow, dateSystem: sheet.dateSystem });
  }
  if (!headers) throw new Error('لم يتم العثور على ورقة بيانات صالحة.');
  return { headers, rows, sheets };
}

export class BridgeFileReader {
  readonly metrics = emptyBridgeMetrics();
  headers: string[] = []; rowCount = 0; version = 0; sourceName = ''; sourceFormat = 'bri';
  sheets?: BridgeSheetInfo[];
  indexes = new BridgeIndexes(0, []);
  private blocks: BlockInfo[] = [];
  private cache = new Map<number, string[][]>();
  private cacheBytes = new Map<number, number>();
  private patches = new Map<number, Map<number, string>>();
  private originals = new Map<number, Map<number, string>>();
  private indexesDirty = false;
  private revision = 0;
  private exportCache: { revision: number; blob: Blob } | null = null;
  private constructor(readonly file: Blob) {}
  static async open(file: Blob): Promise<BridgeFileReader> {
    const result = new BridgeFileReader(file), started = performance.now();
    const prefix = await file.slice(0, HEADER_BYTES).arrayBuffer();
    if (prefix.byteLength < 28) throw new Error('ترويسة البريدج غير مكتملة.');
    const magic = decoder.decode(new Uint8Array(prefix, 0, 8)), header = new DataView(prefix);
    if (magic === MAGIC_V2 && header.getUint32(8, true) === 2) {
      if (prefix.byteLength !== HEADER_BYTES) throw new Error('ترويسة البريدج غير مكتملة.');
      const packedLength = header.getUint32(12, true), rawLength = header.getUint32(16, true);
      if (!packedLength || rawLength > MAX_METADATA_BYTES || HEADER_BYTES + packedLength > file.size) throw new Error('حجم فهرس البريدج غير صالح.');
      const raw = await inflate(new Uint8Array(await file.slice(HEADER_BYTES, HEADER_BYTES + packedLength).arrayBuffer()), rawLength, 'deflate');
      if (bridgeCrc32(raw) !== header.getUint32(20, true)) throw new Error('فشل فحص سلامة فهرس البريدج.');
      const metadata = JSON.parse(decoder.decode(raw)) as BridgeMetadata;
      if (metadata.version !== 2 || metadata.rowCount !== header.getUint32(28, true) || metadata.blocks?.length !== header.getUint32(24, true)) throw new Error('ترويسة البريدج لا تطابق الفهرس.');
      if (!Array.isArray(metadata.headers) || metadata.headers.length < 1 || metadata.headers.length > 16384 || metadata.headers.some(value => typeof value !== 'string')) throw new Error('عناوين البريدج غير صالحة.');
      result.headers = metadata.headers; result.rowCount = metadata.rowCount; result.version = 2;
      result.sourceName = metadata.sourceName || ''; result.sourceFormat = metadata.sourceFormat || 'bri'; result.sheets = metadata.sheets;
      let offset = HEADER_BYTES + packedLength, firstRow = 0;
      for (const block of metadata.blocks) {
        result.validateBlock(block, firstRow); result.blocks.push({ ...block, offset });
        firstRow += block.rowCount; offset += block.compressedLength;
      }
      if (offset !== file.size || firstRow !== result.rowCount) throw new Error('كتل البريدج لا تطابق طول الملف أو عدد الصفوف.');
      const indexes = metadata.indexes || [];
      if (!Array.isArray(indexes) || indexes.length > result.headers.length || indexes.some(index => !Number.isInteger(index.columnIndex) || index.columnIndex < 0 || index.columnIndex >= result.headers.length || index.name !== result.headers[index.columnIndex])) throw new Error('أعمدة فهرس البريدج غير صالحة.');
      result.indexes = new BridgeIndexes(result.rowCount, indexes);
    } else if (magic === MAGIC_V1 && header.getUint32(8, true) === 1) {
      const sourceBytes = header.getBigInt64(12, true), count = header.getUint32(20, true), records = header.getUint32(24, true);
      if (sourceBytes < 1n || count < 1 || count > 1_000_000 || records < 1 || 28 + count * 28 > file.size) throw new Error('فهرس البريدج القديم غير صالح.');
      const index = new DataView(await file.slice(28, 28 + count * 28).arrayBuffer());
      let offset = 28 + count * 28, nextRecord = 0, rawOffset = 0n;
      for (let i = 0; i < count; i++) {
        const at = i * 28, firstRecord = index.getInt32(at, true), recordCount = index.getInt32(at + 4, true);
        if (firstRecord !== nextRecord || recordCount < 1 || index.getBigInt64(at + 8, true) !== rawOffset) throw new Error('ترتيب كتل البريدج القديم غير صالح.');
        const block: BlockInfo = { firstRow: Math.max(0, firstRecord - 1), rowCount: recordCount - (i === 0 ? 1 : 0), rawLength: index.getInt32(at + 16, true), compressedLength: index.getInt32(at + 20, true), crc32: index.getUint32(at + 24, true), offset, csvHeader: i === 0 };
        if (block.rowCount < 0 || block.rawLength < 1 || block.rawLength > MAX_BLOCK_BYTES || block.compressedLength < 1) throw new Error('مدخل كتلة قديمة غير صالح.');
        result.blocks.push(block); offset += block.compressedLength; nextRecord += recordCount; rawOffset += BigInt(block.rawLength);
      }
      if (offset !== file.size || nextRecord !== records || rawOffset !== sourceBytes) throw new Error('أطوال البريدج القديم غير متطابقة.');
      result.rowCount = records - 1; result.version = 1; result.indexes = new BridgeIndexes(result.rowCount, []);
      await result.readBlock(0);
    } else throw new Error('صيغة البريدج أو إصدارها غير مدعوم.');
    result.metrics.metadataReadMs = performance.now() - started; result.metrics.blocksTotal = result.blocks.length;
    return result;
  }
  private validateBlock(block: BlockInfo, firstRow: number) {
    if (!Number.isInteger(block.firstRow) || block.firstRow !== firstRow || !Number.isInteger(block.rowCount) || block.rowCount < 1 || !Number.isInteger(block.rawLength) || block.rawLength < 1 || block.rawLength > MAX_BLOCK_BYTES || !Number.isInteger(block.compressedLength) || block.compressedLength < 1 || !Number.isInteger(block.crc32) || block.crc32 < 0 || block.crc32 > 0xffffffff) throw new Error('مدخل كتلة البريدج غير صالح.');
  }
  private async readBlock(index: number): Promise<string[][]> {
    const cached = this.cache.get(index);
    if (cached) { this.cache.delete(index); this.cache.set(index, cached); this.metrics.cacheHits++; return cached; }
    const block = this.blocks[index];
    if (!block || block.offset === undefined) throw new Error('الصف المطلوب خارج الملف.');
    let started = performance.now();
    const compressed = new Uint8Array(await this.file.slice(block.offset, block.offset + block.compressedLength).arrayBuffer());
    this.metrics.blockReadMs += performance.now() - started;
    if (compressed.length !== block.compressedLength) throw new Error('كتلة البريدج مبتورة.');
    started = performance.now();
    const raw = await inflate(compressed, block.rawLength, this.version === 1 ? 'deflate-raw' : 'deflate');
    this.metrics.inflateMs += performance.now() - started; started = performance.now();
    if (bridgeCrc32(raw) !== block.crc32) throw new Error('فشل فحص سلامة كتلة البريدج (CRC32).');
    this.metrics.crcMs += performance.now() - started; started = performance.now();
    const rows: string[][] = this.version === 1 ? parseBridgeCsv(decoder.decode(raw), !!block.csvHeader) : JSON.parse(decoder.decode(raw));
    if (block.csvHeader) this.headers = rows.shift() || [];
    if (!Array.isArray(rows) || rows.length !== block.rowCount || rows.some(row => !Array.isArray(row) || row.length > this.headers.length || row.some(value => typeof value !== 'string'))) throw new Error('صفوف كتلة البريدج لا تطابق الفهرس.');
    this.metrics.parseMs += performance.now() - started; this.metrics.blocksRead++;
    this.cache.set(index, rows); this.cacheBytes.set(index, block.rawLength);
    while (this.cache.size > CACHE_BLOCKS || (this.cache.size > 1 && [...this.cacheBytes.values()].reduce((a, b) => a + b, 0) > 16 * 1024 * 1024)) {
      const oldest = this.cache.keys().next().value as number; this.cache.delete(oldest); this.cacheBytes.delete(oldest);
    }
    return rows;
  }
  private blockForRow(rowId: number): number {
    if (!Number.isInteger(rowId) || rowId < 0 || rowId >= this.rowCount) throw new Error('رقم الصف غير صالح.');
    let low = 0, high = this.blocks.length - 1;
    while (low <= high) {
      const middle = (low + high) >>> 1, block = this.blocks[middle];
      if (rowId < block.firstRow) high = middle - 1;
      else if (rowId >= block.firstRow + block.rowCount) low = middle + 1;
      else return middle;
    }
    throw new Error('لم يتم العثور على كتلة الصف.');
  }
  async rowsByIds(rowIds: number[]): Promise<string[][]> {
    const result: string[][] = [];
    for (const rowId of rowIds) {
      const blockIndex = this.blockForRow(rowId), row = (await this.readBlock(blockIndex))[rowId - this.blocks[blockIndex].firstRow];
      result.push(this.patchedRow(row, rowId));
    }
    return result;
  }
  private patchedRow(row: string[], rowId: number): string[] {
    const changes = this.patches.get(rowId);
    if (!changes) return row;
    const copy = row.slice();
    for (const [column, value] of changes) { while (copy.length <= column) copy.push(''); copy[column] = value; }
    return copy;
  }
  private async *rowBatches(): AsyncGenerator<string[][]> {
    for (let first = 0; first < this.blocks.length;) {
      let end = first, bytes = 0;
      while (end < this.blocks.length && end < first + 4 && (end === first || bytes + this.blocks[end].rawLength <= 16 * 1024 * 1024)) bytes += this.blocks[end++].rawLength;
      const batches = await Promise.all(Array.from({ length: end - first }, (_, i) => this.readBlock(first + i)));
      for (let i = 0; i < batches.length; i++) {
        const block = this.blocks[first + i];
        yield batches[i].map((row, offset) => this.patchedRow(row, block.firstRow + offset));
      }
      first = end;
    }
  }
  async query(filters: BridgeFilter[], offset = 0, limit = 100) {
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('حدود صفحة البريدج غير صالحة.');
    const started = performance.now(), match = this.indexes.matchingRows(filters, offset, limit);
    const safeOffset = match.total === 0 ? 0 : Math.min(offset, Math.floor((match.total - 1) / limit) * limit);
    const page = safeOffset === offset ? match : this.indexes.matchingRows(filters, safeOffset, limit), rows = await this.rowsByIds(page.rowIds);
    this.metrics.queryMs = performance.now() - started;
    return { rows, rowIds: page.rowIds, total: page.total, offset: safeOffset, limit };
  }
  async edit(rowId: number, columnIndex: number, value: string) {
    if (!Number.isInteger(columnIndex) || columnIndex < 0 || columnIndex >= this.headers.length || typeof value !== 'string') throw new Error('عمود أو قيمة التعديل غير صالحة.');
    const previous = (await this.rowsByIds([rowId]))[0][columnIndex] ?? '';
    if (previous === value) return;
    this.indexes.applyEdit(rowId, columnIndex, previous, value);
    this.revision++; this.exportCache = null;
    let original = this.originals.get(rowId);
    if (!original) { original = new Map(); this.originals.set(rowId, original); }
    if (!original.has(columnIndex)) original.set(columnIndex, previous);
    let changes = this.patches.get(rowId);
    if (!changes) { changes = new Map(); this.patches.set(rowId, changes); }
    if (original.get(columnIndex) === value) {
      changes.delete(columnIndex); original.delete(columnIndex);
      if (!changes.size) this.patches.delete(rowId);
      if (!original.size) this.originals.delete(rowId);
    } else changes.set(columnIndex, value);
  }
  get dirtyCells() { let count = 0; for (const row of this.patches.values()) count += row.size; return count; }
  async allRows(): Promise<string[][]> {
    const rows: string[][] = [];
    for await (const batch of this.rowBatches()) rows.push(...batch);
    return rows;
  }
  async buildIndexes(progress?: (message: string) => void) {
    progress?.('قراءة كل الصفوف مرة واحدة لبناء الفهارس…');
    const started = performance.now(), rows = await this.allRows();
    this.indexes = new BridgeIndexes(this.rowCount, buildBridgeIndexes(this.headers, rows));
    this.indexesDirty = true;
    this.revision++; this.exportCache = null;
    this.metrics.indexBuildMs += performance.now() - started;
  }
  async exportBri(progress?: (message: string) => void): Promise<Blob> {
    if (this.version === 2 && !this.dirtyCells && !this.indexesDirty) return this.file;
    if (this.exportCache?.revision === this.revision) return this.exportCache.blob;
    if (this.version === 2) {
      progress?.('حفظ الكتل المعدلة فقط وتحديث الفهارس…');
      const dirtyBlocks = new Set([...this.patches.keys()].map(rowId => this.blockForRow(rowId)));
      const blocks: BlockInfo[] = [], payloads: BlobPart[] = [];
      for (let i = 0; i < this.blocks.length; i++) {
        const original = this.blocks[i];
        const block: BlockInfo = { firstRow: original.firstRow, rowCount: original.rowCount, rawLength: original.rawLength, compressedLength: original.compressedLength, crc32: original.crc32 };
        if (dirtyBlocks.has(i)) {
          const rows = (await this.readBlock(i)).map((row, offset) => this.patchedRow(row, original.firstRow + offset));
          const raw = encoder.encode(JSON.stringify(rows)), packed = await compress(raw);
          block.rawLength = raw.length; block.compressedLength = packed.length; block.crc32 = bridgeCrc32(raw);
          payloads.push(buffer(packed));
        } else payloads.push(this.file.slice(original.offset, original.offset! + original.compressedLength));
        blocks.push(block);
      }
      const blob = await assembleBridge({ version: 2, headers: this.headers, rowCount: this.rowCount, blocks, indexes: this.indexes.serialize(), sheets: this.sheets, sourceName: this.sourceName, sourceFormat: this.sourceFormat }, payloads);
      this.exportCache = { revision: this.revision, blob };
      return blob;
    }
    return (await buildBridgeFile({ headers: this.headers, rows: await this.allRows(), sheets: this.sheets }, this.sourceName || 'data.csv', this.sourceFormat, progress)).blob;
  }
  async exportCsv(): Promise<Blob> {
    const parts: BlobPart[] = ['\uFEFF', bridgeCsvLine(this.headers)];
    for await (const rows of this.rowBatches()) {
      parts.push(rows.map(row => bridgeCsvLine(Array.from({ length: this.headers.length }, (_, i) => row[i] ?? ''))).join(''));
    }
    return new Blob(parts, { type: 'text/csv;charset=utf-8' });
  }
}
