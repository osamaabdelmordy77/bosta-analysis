import { BridgeFileReader, bridgeTableFromFile, buildBridgeFile } from '../utils/bridgeFile';
import type { BridgeFilter, BridgePageData, BridgeWorkerRequest, BridgeWorkerResponse } from '../types/bridge';

let reader: BridgeFileReader | null = null;
let fileName = '';
let sourceFormat = 'bri';
let filters: BridgeFilter[] = [];
let offset = 0;
let limit = 100;
let queue = Promise.resolve();

async function handle(request: BridgeWorkerRequest) {
  const started = performance.now();
  const progress = (message: string) => self.postMessage({ requestId: request.requestId, ok: true, progress: message } satisfies BridgeWorkerResponse);
  if (request.type === 'open') {
    // Keep the previous session intact if opening its replacement fails.
    const name = request.file.name;
    let next: BridgeFileReader;
    if (/\.bri$/i.test(name)) next = await BridgeFileReader.open(request.file);
    else {
      const table = await bridgeTableFromFile(request.file, progress);
      const result = await buildBridgeFile(table, name, name.split('.').pop()?.toLowerCase() || 'csv', progress);
      next = await BridgeFileReader.open(result.blob);
      next.metrics.conversionMs = performance.now() - started;
      next.metrics.indexBuildMs = result.indexBuildMs;
    }
    reader = next; fileName = name; sourceFormat = name.split('.').pop()?.toLowerCase() || 'bri';
    filters = []; offset = 0; limit = Math.max(1, Math.min(500, request.limit || 100));
  }
  if (!reader) throw new Error('اختر ملفًا أولًا.');
  if (request.type === 'query') { filters = request.filters; offset = request.offset; limit = request.limit; }
  if (request.type === 'edit') await reader.edit(request.rowId, request.columnIndex, request.value);
  if (request.type === 'index') await reader.buildIndexes(progress);
  if (request.type === 'export') {
    const blob = request.format === 'bri' ? await reader.exportBri(progress) : await reader.exportCsv();
    self.postMessage({ requestId: request.requestId, ok: true, export: { blob, fileName: fileName.replace(/\.[^.]+$/, '') + '.' + request.format } } satisfies BridgeWorkerResponse);
    return;
  }
  const page = await reader.query(filters, offset, limit);
  offset = page.offset;
  reader.metrics.workerTotalMs = performance.now() - started;
  const data: BridgePageData = {
    headers: reader.headers, rows: page.rows, rowIds: page.rowIds,
    totalRows: reader.rowCount, matchedRows: page.total, offset: page.offset, limit: page.limit,
    indexes: reader.indexes.getSummaries(), fileName, fileBytes: reader.file.size,
    formatVersion: reader.version, dirtyCells: reader.dirtyCells, sourceFormat,
    metrics: { ...reader.metrics },
  };
  self.postMessage({ requestId: request.requestId, ok: true, data } satisfies BridgeWorkerResponse);
}

self.onmessage = (event: MessageEvent<BridgeWorkerRequest>) => {
  const request = event.data;
  // Serialize reads and edits to prevent races with filters and exports.
  queue = queue.then(() => handle(request)).catch((error: unknown) => {
    self.postMessage({ requestId: request.requestId, ok: false, error: error instanceof Error ? error.message : 'تعذرت معالجة البريدج.' } satisfies BridgeWorkerResponse);
  });
};
