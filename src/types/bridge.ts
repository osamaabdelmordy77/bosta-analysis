import type { BridgeFilter, BridgeIndexSummary } from '../utils/bridgeIndex';
export type { BridgeFilter, BridgeIndexSummary } from '../utils/bridgeIndex';
export interface BridgeMetrics {
  conversionMs: number; indexBuildMs: number; metadataReadMs: number;
  blockReadMs: number; inflateMs: number; crcMs: number; parseMs: number;
  queryMs: number; workerTotalMs: number; blocksRead: number;
  cacheHits: number; blocksTotal: number;
}
export interface BridgePageData {
  headers: string[]; rows: string[][]; rowIds: number[];
  totalRows: number; matchedRows: number; offset: number; limit: number;
  indexes: BridgeIndexSummary[]; fileName: string; fileBytes: number;
  formatVersion: number; dirtyCells: number; sourceFormat: string;
  metrics: BridgeMetrics;
}
export type BridgeWorkerRequest =
  | { requestId: number; type: 'open'; file: File; limit?: number }
  | { requestId: number; type: 'query'; filters: BridgeFilter[]; offset: number; limit: number }
  | { requestId: number; type: 'edit'; rowId: number; columnIndex: number; value: string }
  | { requestId: number; type: 'export'; format: 'bri' | 'csv' }
  | { requestId: number; type: 'index' };
export interface BridgeWorkerResponse {
  requestId: number; ok: boolean; data?: BridgePageData; error?: string;
  export?: { blob: Blob; fileName: string }; progress?: string;
}
