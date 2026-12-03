/** Exact-value, low-cardinality indexes. Row IDs are zero-based data rows. */
export interface BridgeFilter { columnIndex: number; values: string[] }

export interface SerializedBridgeIndex {
  columnIndex: number;
  name: string;
  values: string[];
  counts: number[];
  /** Base64 of little-endian UInt32 bitmap words, one bitmap per value. */
  bitmaps: string[];
  distinctCount: number;
  /** Decoded bitmap bytes plus UTF-8 dictionary bytes and two UInt32s/value. */
  indexBytes: number;
}

export interface BridgeIndexSummary {
  columnIndex: number;
  name: string;
  distinctCount: number;
  values: Array<{ value: string; count: number }>;
}

interface IndexOptions { maxColumns?: number; maxDistinctValues?: number; maxIndexBytes?: number }
interface MutableIndex {
  columnIndex: number;
  name: string;
  values: string[];
  counts: number[];
  bitmaps: Uint32Array[];
  byValue: Map<string, number>;
  freeSlots: number[];
}
interface Candidate { columnIndex: number; name: string; priority: number; values: string[]; codes: Uint16Array; dictionaryBytes: number; indexBytes: number }

const DEFAULT_MAX_COLUMNS = 12;
const DEFAULT_MAX_DISTINCT = 128;
const DEFAULT_MAX_INDEX_BYTES = 4 * 1024 * 1024;
// Independently bound untrusted metadata and indexes that grow through editing.
const MAX_LOADED_INDEX_BYTES = 64 * 1024 * 1024;
const MAX_ROW_COUNT = 0x7fffffff;
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_CODES = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE64.length; i++) BASE64_CODES[BASE64.charCodeAt(i)] = i;
const utf8 = new TextEncoder();

function nonnegativeInteger(value: number, name: string, maximum = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) throw new Error(`Invalid ${name}.`);
  return value;
}

function popcount(value: number): number {
  value -= (value >>> 1) & 0x55555555;
  value = (value & 0x33333333) + ((value >>> 2) & 0x33333333);
  return (((value + (value >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function encodedWords(words: Uint32Array): string {
  const bytes = new Uint8Array(words.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < words.length; i++) view.setUint32(i * 4, words[i], true);
  let result = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = bytes[i + 1] ?? 0;
    const c = bytes[i + 2] ?? 0;
    result += BASE64[a >>> 2] + BASE64[((a & 3) << 4) | (b >>> 4)]
      + (i + 1 < bytes.length ? BASE64[((b & 15) << 2) | (c >>> 6)] : '=')
      + (i + 2 < bytes.length ? BASE64[c & 63] : '=');
  }
  return result;
}

function decodedWords(encoded: string, wordCount: number): Uint32Array {
  const byteCount = wordCount * 4;
  if (typeof encoded !== 'string' || encoded.length !== Math.ceil(byteCount / 3) * 4) throw new Error('Invalid bridge bitmap length.');
  const words = new Uint32Array(wordCount);
  let byteIndex = 0;
  for (let i = 0; i < encoded.length; i += 4) {
    const last = i + 4 === encoded.length;
    const third = encoded.charCodeAt(i + 2);
    const fourth = encoded.charCodeAt(i + 3);
    const a = BASE64_CODES[encoded.charCodeAt(i)] ?? -1;
    const b = BASE64_CODES[encoded.charCodeAt(i + 1)] ?? -1;
    const c = third === 61 && last ? 0 : (BASE64_CODES[third] ?? -1);
    const d = fourth === 61 && last ? 0 : (BASE64_CODES[fourth] ?? -1);
    const remaining = byteCount - byteIndex;
    if (a < 0 || b < 0 || c < 0 || d < 0
      || (third === 61 && (remaining !== 1 || fourth !== 61 || (b & 15) !== 0))
      || (fourth === 61 && third !== 61 && (remaining !== 2 || (c & 3) !== 0))
      || (remaining < 3 && fourth !== 61)) throw new Error('Invalid bridge bitmap encoding.');
    const packed = (a << 18) | (b << 12) | (c << 6) | d;
    const count = Math.min(3, remaining);
    for (let j = 0; j < count; j++) {
      const value = (packed >>> (16 - j * 8)) & 255;
      words[byteIndex >>> 2] |= value << ((byteIndex & 3) * 8);
      byteIndex++;
    }
  }
  return words;
}

function dictionarySize(values: string[]): number {
  let result = values.length * 8;
  for (const value of values) result += utf8.encode(value).byteLength;
  return result;
}

function byteSize(values: string[], wordCount: number): number {
  return values.length * wordCount * 4 + dictionarySize(values);
}

function columnPriority(header: string): number | null {
  // Only the header is normalized for selection; cell values remain untouched.
  const name = header.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/[_-]+/g, ' ').trim();
  if (/\b(tracking|id|identifier|reference|phone|mobile|address|notes?|date|time|timestamp|email|url)\b|\bdisplay code\b|\b(created|updated|received|delivered|modified|opened|closed|completed|assigned)\s+at\b|عنوان|هاتف|موبايل|ملاحظ|تاريخ|تتبع/.test(name)) return null;
  if (/^(?:(?:shipment|delivery|package|current)\s+)?(?:status|state)$|^(الحالة|حالة الشحنة)$/.test(name)) return 0;
  if (/^(assigned|current) hub$/.test(name)) return 1;
  if (/\bcity\b|\bgovernorate\b|\barea\b|مدينة|محافظة|منطقة/.test(name)) return 2;
  if (/\btype\b|\bsize\b|نوع|حجم/.test(name)) return 3;
  if (/\bbusiness\b|\bmerchant\b|تاجر|متجر/.test(name)) return 4;
  if (/\bstatus\b|\breason\b|حالة|سبب/.test(name)) return 5;
  if (/\bhub\b|\bfacility\b|\bbranch\b|مركز|فرع/.test(name)) return 6;
  if (/\bname\b|اسم/.test(name)) return null;
  return 10;
}

/** Profile actual distinct values, then materialize only useful, bounded indexes. */
export function buildBridgeIndexes(headers: string[], rows: string[][], options: IndexOptions = {}): SerializedBridgeIndex[] {
  const maxColumns = nonnegativeInteger(options.maxColumns ?? DEFAULT_MAX_COLUMNS, 'maximum index columns', 65536);
  const maxDistinct = nonnegativeInteger(options.maxDistinctValues ?? DEFAULT_MAX_DISTINCT, 'maximum distinct values', 65535);
  const maxBytes = nonnegativeInteger(options.maxIndexBytes ?? DEFAULT_MAX_INDEX_BYTES, 'index byte budget', MAX_LOADED_INDEX_BYTES);
  const rowCount = nonnegativeInteger(rows.length, 'row count', MAX_ROW_COUNT);
  if (rowCount < 3 || maxColumns === 0 || maxDistinct < 2 || maxBytes === 0) return [];
  const wordCount = Math.ceil(rowCount / 32);
  const candidates: Candidate[] = [];
  for (let columnIndex = 0; columnIndex < headers.length; columnIndex++) {
    const name = headers[columnIndex];
    if (typeof name !== 'string') throw new Error('Bridge headers must be strings.');
    const priority = columnPriority(name);
    if (priority === null) continue;
    const firstValue = rows[0]?.[columnIndex] ?? '';
    if (typeof firstValue !== 'string') throw new Error('Bridge index values must be strings.');
    // Most exports have many completely empty columns. Check every value in a
    // constant prefix without allocating dictionaries/codes or doing Map lookups.
    // A late difference resumes profiling at that row, not at a sampled cutoff.
    let firstDifferent = 1;
    for (; firstDifferent < rowCount; firstDifferent++) {
      const value = rows[firstDifferent]?.[columnIndex] ?? '';
      if (typeof value !== 'string') throw new Error('Bridge index values must be strings.');
      if (value !== firstValue) break;
    }
    if (firstDifferent === rowCount) continue;
    let dictionaryBytes = utf8.encode(firstValue).byteLength + 8;
    if (dictionaryBytes + wordCount * 4 > maxBytes) continue;
    const values: string[] = [firstValue];
    const byValue = new Map<string, number>([[firstValue, 0]]);
    // Typed arrays start at zero, which already encodes the constant prefix.
    const codes = new Uint16Array(rowCount);
    let exceeded = false;
    for (let rowId = firstDifferent; rowId < rowCount; rowId++) {
      const value = rows[rowId]?.[columnIndex] ?? '';
      if (typeof value !== 'string') throw new Error('Bridge index values must be strings.');
      let code = byValue.get(value);
      if (code === undefined) {
        if (values.length >= maxDistinct) { exceeded = true; break; }
        code = values.length;
        values.push(value);
        byValue.set(value, code);
        dictionaryBytes += utf8.encode(value).byteLength + 8;
        if (dictionaryBytes + values.length * wordCount * 4 > maxBytes) { exceeded = true; break; }
      }
      codes[rowId] = code;
    }
    if (!exceeded && values.length > 1 && values.length < rowCount) {
      candidates.push({ columnIndex, name, priority, values, codes, dictionaryBytes, indexBytes: dictionaryBytes + values.length * wordCount * 4 });
    }
  }
  candidates.sort((a, b) => a.priority - b.priority || a.values.length - b.values.length || a.indexBytes - b.indexBytes || a.columnIndex - b.columnIndex);
  const result: SerializedBridgeIndex[] = [];
  let usedBytes = 0;
  for (const candidate of candidates) {
    if (result.length >= maxColumns) break;
    if (usedBytes + candidate.indexBytes > maxBytes) continue;
    const bitmaps = candidate.values.map(() => new Uint32Array(wordCount));
    const counts = candidate.values.map(() => 0);
    for (let rowId = 0; rowId < rowCount; rowId++) {
      const code = candidate.codes[rowId];
      bitmaps[code][rowId >>> 5] |= 1 << (rowId & 31);
      counts[code]++;
    }
    result.push({ columnIndex: candidate.columnIndex, name: candidate.name, values: candidate.values, counts,
      bitmaps: bitmaps.map(encodedWords), distinctCount: candidate.values.length, indexBytes: candidate.indexBytes });
    usedBytes += candidate.indexBytes;
  }
  return result;
}

/** Queries reuse decoded indexes and cache the last intersection across pages. */
export class BridgeIndexes {
  private readonly indexes = new Map<number, MutableIndex>();
  private readonly wordCount: number;
  private allocatedBitmapBytes = 0;
  private cachedQuery: { key: string; bitmap: Uint32Array; total: number } | null = null;

  constructor(private readonly rowCount: number, indexes: SerializedBridgeIndex[]) {
    nonnegativeInteger(rowCount, 'row count', MAX_ROW_COUNT);
    if (!Array.isArray(indexes) || indexes.length > 65536 || (rowCount === 0 && indexes.length !== 0)) throw new Error('Invalid bridge indexes.');
    this.wordCount = Math.ceil(rowCount / 32);
    for (const source of indexes) {
      if (!source || typeof source !== 'object') throw new Error('Invalid bridge index.');
      const columnIndex = nonnegativeInteger(source.columnIndex, 'column index', 65535);
      if (this.indexes.has(columnIndex)) throw new Error('Repeated bridge index column.');
      if (typeof source.name !== 'string' || !Array.isArray(source.values) || !Array.isArray(source.counts) || !Array.isArray(source.bitmaps)
        || source.values.length < 1 || source.values.length > Math.max(1, rowCount)
        || source.distinctCount !== source.values.length || source.counts.length !== source.values.length || source.bitmaps.length !== source.values.length) throw new Error('Invalid bridge index dictionary.');
      const loadedBytes = this.wordCount * 4 * source.values.length;
      this.allocatedBitmapBytes += loadedBytes;
      if (this.allocatedBitmapBytes > MAX_LOADED_INDEX_BYTES) throw new Error('Bridge indexes exceed the memory limit.');
      const seen = new Map<string, number>();
      for (let code = 0; code < source.values.length; code++) {
        const value = source.values[code];
        if (typeof value !== 'string' || seen.has(value)) throw new Error('Repeated or invalid bridge index value.');
        seen.set(value, code);
        nonnegativeInteger(source.counts[code], 'bridge value count', rowCount);
      }
      if (source.indexBytes !== byteSize(source.values, this.wordCount) || source.indexBytes > MAX_LOADED_INDEX_BYTES) throw new Error('Invalid bridge index byte size.');
      const covered = new Uint32Array(this.wordCount);
      const bitmaps = source.bitmaps.map((encoded, code) => {
        const bitmap = decodedWords(encoded, this.wordCount);
        let actualCount = 0;
        for (let word = 0; word < bitmap.length; word++) {
          if ((covered[word] & bitmap[word]) !== 0) throw new Error('Bridge index values overlap.');
          covered[word] |= bitmap[word];
          actualCount += popcount(bitmap[word]);
        }
        if (actualCount !== source.counts[code]) throw new Error('Bridge index value count mismatch.');
        return bitmap;
      });
      for (let word = 0; word < this.wordCount; word++) {
        const remaining = rowCount - word * 32;
        const expected = remaining >= 32 ? 0xffffffff : (0xffffffff >>> (32 - remaining));
        if (covered[word] !== expected) throw new Error('Bridge index does not cover exactly the source rows.');
      }
      this.indexes.set(columnIndex, { columnIndex, name: source.name, values: [...source.values], counts: [...source.counts], bitmaps,
        byValue: seen, freeSlots: source.counts.flatMap((count, code) => count === 0 ? [code] : []) });
      // A dictionary may contain an empty value bitmap after a prior edit.
      const index = this.indexes.get(columnIndex)!;
      for (const code of index.freeSlots) index.byValue.delete(index.values[code]);
    }
  }

  getSummaries(): BridgeIndexSummary[] {
    return [...this.indexes.values()].map((index) => ({ columnIndex: index.columnIndex, name: index.name, distinctCount: index.byValue.size,
      values: index.values.flatMap((value, code) => index.counts[code] > 0 ? [{ value, count: index.counts[code] }] : []) }));
  }

  matchingRows(filters: BridgeFilter[], offset: number, limit: number): { rowIds: number[]; total: number } {
    nonnegativeInteger(offset, 'query offset');
    nonnegativeInteger(limit, 'query limit');
    if (!Array.isArray(filters)) throw new Error('Invalid bridge filters.');
    const normalized = new Map<number, Set<string>>();
    for (const filter of filters) {
      if (!filter || !Array.isArray(filter.values)) throw new Error('Invalid bridge filter.');
      const columnIndex = nonnegativeInteger(filter.columnIndex, 'filter column', 65535);
      if (filter.values.some((value) => typeof value !== 'string')) throw new Error('Bridge filter values must be strings.');
      if (filter.values.length === 0) continue;
      if (!this.indexes.has(columnIndex)) throw new Error(`Column ${columnIndex} has no bridge index.`);
      const previous = normalized.get(columnIndex);
      const values = new Set(filter.values);
      normalized.set(columnIndex, previous ? new Set([...previous].filter((value) => values.has(value))) : values);
    }
    if (normalized.size === 0) return this.unfilteredRows(offset, limit);
    const key = JSON.stringify([...normalized].sort(([a], [b]) => a - b).map(([column, values]) => [column, [...values].sort()]));
    if (this.cachedQuery?.key === key) return this.collectRows(this.cachedQuery.bitmap, offset, limit, this.cachedQuery.total);
    const plans: Array<{ index: MutableIndex; codes: number[]; count: number }> = [];
    for (const [column, values] of normalized) {
      const index = this.indexes.get(column)!;
      const codes: number[] = [];
      let count = 0;
      for (const value of values) {
        const code = index.byValue.get(value);
        if (code !== undefined) { codes.push(code); count += index.counts[code]; }
      }
      if (count === 0) return { rowIds: [], total: 0 };
      if (count !== this.rowCount) plans.push({ index, codes, count });
    }
    if (plans.length === 0) return this.unfilteredRows(offset, limit);
    plans.sort((a, b) => a.count - b.count);
    const first = plans[0];
    const bitmap = first.codes.length === 1 && plans.length === 1
      ? first.index.bitmaps[first.codes[0]] : new Uint32Array(this.wordCount);
    if (bitmap !== first.index.bitmaps[first.codes[0]] || first.codes.length !== 1) {
      for (const code of first.codes) {
        const source = first.index.bitmaps[code];
        for (let word = 0; word < bitmap.length; word++) bitmap[word] |= source[word];
      }
    }
    for (let position = 1; position < plans.length; position++) {
      const plan = plans[position];
      let any = 0;
      if (plan.codes.length === 1) {
        const source = plan.index.bitmaps[plan.codes[0]];
        for (let word = 0; word < bitmap.length; word++) { bitmap[word] &= source[word]; any |= bitmap[word]; }
      } else {
        for (let word = 0; word < bitmap.length; word++) {
          if (bitmap[word] === 0) continue;
          let union = 0;
          for (const code of plan.codes) union |= plan.index.bitmaps[code][word];
          bitmap[word] &= union;
          any |= bitmap[word];
        }
      }
      if (any === 0) return { rowIds: [], total: 0 };
    }
    const result = this.collectRows(bitmap, offset, limit, plans.length === 1 ? first.count : undefined);
    this.cachedQuery = { key, bitmap, total: result.total };
    return result;
  }

  /** Update the index atomically; callers keep the authoritative edit value. */
  applyEdit(rowId: number, columnIndex: number, previousValue: string, nextValue: string): void {
    nonnegativeInteger(rowId, 'edited row', this.rowCount - 1);
    nonnegativeInteger(columnIndex, 'edited column', 65535);
    if (typeof previousValue !== 'string' || typeof nextValue !== 'string') throw new Error('Bridge edit values must be strings.');
    const index = this.indexes.get(columnIndex);
    if (!index) return;
    const previousCode = index.byValue.get(previousValue);
    const word = rowId >>> 5;
    const mask = (1 << (rowId & 31)) >>> 0;
    if (previousCode === undefined || (index.bitmaps[previousCode][word] & mask) === 0) throw new Error('Bridge index edit has a stale previous value.');
    if (previousValue === nextValue) return;
    let nextCode = index.byValue.get(nextValue);
    const reusePrevious = nextCode === undefined && index.counts[previousCode] === 1;
    const freeCode = nextCode === undefined && !reusePrevious ? index.freeSlots.at(-1) : undefined;
    if (nextCode === undefined && !reusePrevious && freeCode === undefined) {
      if (this.allocatedBitmapBytes + this.wordCount * 4 > MAX_LOADED_INDEX_BYTES) throw new Error('Edited bridge indexes exceed the memory limit.');
      // Allocate before changing the old value, so an allocation failure is safe.
      nextCode = index.values.length;
      index.bitmaps.push(new Uint32Array(this.wordCount));
      index.values.push(nextValue);
      index.counts.push(0);
      this.allocatedBitmapBytes += this.wordCount * 4;
    } else if (nextCode === undefined) {
      nextCode = reusePrevious ? previousCode : index.freeSlots.pop()!;
      index.values[nextCode] = nextValue;
    }
    index.bitmaps[previousCode][word] &= ~mask;
    index.counts[previousCode]--;
    if (index.counts[previousCode] === 0) {
      index.byValue.delete(previousValue);
      if (nextCode !== previousCode) index.freeSlots.push(previousCode);
    }
    index.values[nextCode] = nextValue;
    index.byValue.set(nextValue, nextCode);
    index.bitmaps[nextCode][word] |= mask;
    index.counts[nextCode]++;
    this.cachedQuery = null;
  }

  serialize(): SerializedBridgeIndex[] {
    return [...this.indexes.values()].map((index) => {
      const codes = index.values.flatMap((_, code) => index.counts[code] > 0 ? [code] : []);
      const values = codes.map((code) => index.values[code]);
      return { columnIndex: index.columnIndex, name: index.name, values, counts: codes.map((code) => index.counts[code]),
        bitmaps: codes.map((code) => encodedWords(index.bitmaps[code])), distinctCount: values.length, indexBytes: byteSize(values, this.wordCount) };
    });
  }

  private unfilteredRows(offset: number, limit: number): { rowIds: number[]; total: number } {
    const count = Math.min(limit, Math.max(0, this.rowCount - offset));
    return { rowIds: Array.from({ length: count }, (_, index) => offset + index), total: this.rowCount };
  }

  private collectRows(bitmap: Uint32Array, offset: number, limit: number, totalHint?: number): { rowIds: number[]; total: number } {
    const rowIds: number[] = [];
    let skipped = offset;
    let total = 0;
    for (let wordIndex = 0; wordIndex < bitmap.length; wordIndex++) {
      let word = bitmap[wordIndex];
      const count = popcount(word);
      total += count;
      if (rowIds.length === limit || skipped >= count) { skipped = Math.max(0, skipped - count); continue; }
      while (word !== 0 && rowIds.length < limit) {
        const bit = 31 - Math.clz32((word & -word) >>> 0);
        if (skipped > 0) skipped--; else rowIds.push(wordIndex * 32 + bit);
        word = (word & (word - 1)) >>> 0;
      }
      if (totalHint !== undefined && rowIds.length === limit) break;
    }
    return { rowIds, total: totalHint ?? total };
  }
}
