interface BridgeBlock {
  firstRecord: number;
  recordCount: number;
  rawOffset: bigint;
  rawLength: number;
  compressedLength: number;
  crc32: number;
}

interface BridgeRequest {
  requestId: number;
  file: File;
  blockIndex: number;
}

interface BridgeResponse {
  requestId: number;
  ok: boolean;
  error?: string;
  data?: {
    headers?: string[];
    rows: string[][];
    blockIndex: number;
    blockCount: number;
    recordCount: number;
    firstDataRecord: number;
    rawBytes: number;
    compressedBytes: number;
    metrics: {
      metadataReadMs: number;
      blockReadMs: number;
      inflateMs: number;
      crcMs: number;
      csvParseMs: number;
      workerTotalMs: number;
    };
  };
}

const HEADER_SIZE = 28;
const BLOCK_ENTRY_SIZE = 28;
const MAX_PREVIEW_ROWS = 24;
const MAGIC = 'BOSTA001';

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < table.length; i += 1) {
    let value = i;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[i] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (~crc) >>> 0;
}

function parseCsvRows(text: string, maximumRows: number): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += character;
      }
      continue;
    }

    if (character === '"' && field.length === 0) {
      quoted = true;
    } else if (character === ',') {
      row.push(field);
      field = '';
    } else if (character === '\r' || character === '\n') {
      row.push(field);
      field = '';
      if (row.some((value) => value.length > 0) || row.length > 1) rows.push(row);
      row = [];
      if (character === '\r' && text[index + 1] === '\n') index += 1;
      if (rows.length >= maximumRows) break;
    } else {
      field += character;
    }
  }

  if (rows.length < maximumRows && (field.length > 0 || row.length > 0)) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function readBlockEntry(view: DataView, offset: number): BridgeBlock {
  return {
    firstRecord: view.getInt32(offset, true),
    recordCount: view.getInt32(offset + 4, true),
    rawOffset: view.getBigInt64(offset + 8, true),
    rawLength: view.getInt32(offset + 16, true),
    compressedLength: view.getInt32(offset + 20, true),
    crc32: view.getUint32(offset + 24, true),
  };
}

async function readBlock(file: File, blockIndex: number): Promise<BridgeResponse['data']> {
  const workerStarted = performance.now();
  const metadataStarted = performance.now();
  const prefix = await file.slice(0, HEADER_SIZE).arrayBuffer();
  if (prefix.byteLength !== HEADER_SIZE) throw new Error('الملف أقصر من ترويسة البريدج.');

  const header = new DataView(prefix);
  const magic = new TextDecoder('ascii').decode(new Uint8Array(prefix, 0, 8));
  const version = header.getInt32(8, true);
  const sourceLength = header.getBigInt64(12, true);
  const blockCount = header.getInt32(20, true);
  const recordCount = header.getInt32(24, true);
  if (magic !== MAGIC || version !== 1) throw new Error('صيغة البريدج أو إصدارها غير مدعوم.');
  if (sourceLength <= 0n || blockCount < 1 || recordCount < 1 || blockCount > 1_000_000) {
    throw new Error('فهرس الملف غير صالح.');
  }
  if (blockIndex < 0 || blockIndex >= blockCount) throw new Error('رقم الكتلة خارج نطاق الملف.');

  const indexEnd = HEADER_SIZE + BLOCK_ENTRY_SIZE * blockCount;
  const indexBuffer = await file.slice(HEADER_SIZE, indexEnd).arrayBuffer();
  if (indexBuffer.byteLength !== BLOCK_ENTRY_SIZE * blockCount) throw new Error('فهرس الكتل غير مكتمل.');
  const index = new DataView(indexBuffer);
  const blocks: BridgeBlock[] = [];
  let compressedOffset = indexEnd;
  for (let i = 0; i < blockCount; i += 1) {
    const block = readBlockEntry(index, i * BLOCK_ENTRY_SIZE);
    if (block.firstRecord < 0 || block.recordCount < 1 || block.rawLength < 1 || block.compressedLength < 1) {
      throw new Error(`مدخل الكتلة ${i + 1} غير صالح.`);
    }
    blocks.push(block);
  }
  const metadataReadMs = performance.now() - metadataStarted;

  for (let i = 0; i < blockIndex; i += 1) compressedOffset += blocks[i].compressedLength;
  const block = blocks[blockIndex];
  const blockReadStarted = performance.now();
  const compressedBuffer = await file.slice(compressedOffset, compressedOffset + block.compressedLength).arrayBuffer();
  const blockReadMs = performance.now() - blockReadStarted;
  if (compressedBuffer.byteLength !== block.compressedLength) throw new Error(`الكتلة ${blockIndex + 1} مبتورة.`);

  const inflateStarted = performance.now();
  if (!('DecompressionStream' in self)) throw new Error('هذا المتصفح لا يدعم فك كتل البريدج محليًا.');
  const inflatedStream = new Blob([compressedBuffer]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const rawBuffer = await new Response(inflatedStream).arrayBuffer();
  const inflateMs = performance.now() - inflateStarted;
  if (rawBuffer.byteLength !== block.rawLength) throw new Error(`طول الكتلة ${blockIndex + 1} لا يطابق الفهرس.`);

  const rawBytes = new Uint8Array(rawBuffer);
  const crcStarted = performance.now();
  const actualCrc = crc32(rawBytes);
  const crcMs = performance.now() - crcStarted;
  if (actualCrc !== block.crc32) throw new Error(`فشل فحص سلامة الكتلة ${blockIndex + 1} (CRC32).`);

  const parseStarted = performance.now();
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
  } catch {
    throw new Error('الكتلة ليست نص CSV بترميز UTF-8 صالح.');
  }
  if (blockIndex === 0) text = text.replace(/^\uFEFF/, '');
  const parsed = parseCsvRows(text, MAX_PREVIEW_ROWS + (blockIndex === 0 ? 1 : 0));
  const headers = blockIndex === 0 ? parsed.shift() : undefined;
  const rows = parsed.slice(0, MAX_PREVIEW_ROWS);
  const csvParseMs = performance.now() - parseStarted;

  return {
    headers,
    rows,
    blockIndex,
    blockCount,
    recordCount,
    firstDataRecord: block.firstRecord + (blockIndex === 0 ? 1 : 0),
    rawBytes: block.rawLength,
    compressedBytes: block.compressedLength,
    metrics: {
      metadataReadMs,
      blockReadMs,
      inflateMs,
      crcMs,
      csvParseMs,
      workerTotalMs: performance.now() - workerStarted,
    },
  };
}

self.onmessage = (event: MessageEvent<BridgeRequest>) => {
  const { requestId, file, blockIndex } = event.data;
  void readBlock(file, blockIndex).then(
    (data) => self.postMessage({ requestId, ok: true, data } satisfies BridgeResponse),
    (error: unknown) => self.postMessage({
      requestId,
      ok: false,
      error: error instanceof Error ? error.message : 'تعذّر فتح كتلة البريدج.',
    } satisfies BridgeResponse),
  );
};
