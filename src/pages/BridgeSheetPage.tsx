import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent } from 'react';
import { FileUp, HardDrive, Loader2, Timer, WifiOff } from 'lucide-react';

interface BridgeMetrics {
  metadataReadMs: number;
  blockReadMs: number;
  inflateMs: number;
  crcMs: number;
  csvParseMs: number;
  workerTotalMs: number;
}

interface BridgeBlockResult {
  headers?: string[];
  rows: string[][];
  blockIndex: number;
  blockCount: number;
  recordCount: number;
  firstDataRecord: number;
  rawBytes: number;
  compressedBytes: number;
  metrics: BridgeMetrics;
}

interface BridgeWorkerResponse {
  requestId: number;
  ok: boolean;
  error?: string;
  data?: BridgeBlockResult;
}

interface BridgeWorkerRequest {
  requestId: number;
  file: File;
  blockIndex: number;
}

interface PendingOpen {
  requestId: number;
  startedAt: number;
  blockIndex: number;
}

const VISIBLE_COLUMNS = 16;

function formatMs(value: number): string {
  return `${value.toFixed(value < 10 ? 2 : 1)} ms`;
}

function columnLabel(index: number): string {
  let value = index + 1;
  let label = '';
  while (value > 0) {
    const remainder = (value - 1) % 26;
    label = String.fromCharCode(65 + remainder) + label;
    value = Math.floor((value - 1) / 26);
  }
  return label;
}

export function BridgeSheetPage() {
  const [file, setFile] = useState<File | null>(null);
  const [headers, setHeaders] = useState<string[]>([]);
  const [rows, setRows] = useState<string[][]>([]);
  const [recordNumbers, setRecordNumbers] = useState<number[]>([]);
  const [activeBlock, setActiveBlock] = useState<BridgeBlockResult | null>(null);
  const [selectedCell, setSelectedCell] = useState<{ row: number; column: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [firstInteractiveMs, setFirstInteractiveMs] = useState<number | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const pendingRef = useRef<PendingOpen | null>(null);
  const nextRequestIdRef = useRef(0);
  const initialStartedAtRef = useRef<number | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const worker = new Worker(new URL('../workers/bridgeSheet.worker.ts', import.meta.url), { type: 'module' });
    workerRef.current = worker;
    worker.onmessage = (event: MessageEvent<BridgeWorkerResponse>) => {
      const pending = pendingRef.current;
      const response = event.data;
      if (!pending || response.requestId !== pending.requestId) return;
      pendingRef.current = null;
      setBusy(false);
      if (!response.ok || !response.data) {
        setError(response.error || 'تعذّر فتح كتلة البريدج.');
        return;
      }

      const result = response.data;
      if (result.headers) {
        setHeaders(result.headers);
        setRows(result.rows);
        setRecordNumbers(result.rows.map((_, index) => result.firstDataRecord + index));
        setSelectedCell({ row: 0, column: 0 });
        setFirstInteractiveMs(null);
        initialStartedAtRef.current = pending.startedAt;
      } else {
        setRows((previous) => [...previous, ...result.rows]);
        setRecordNumbers((previous) => [...previous, ...result.rows.map((_, index) => result.firstDataRecord + index)]);
      }
      setActiveBlock(result);
      setError(null);
    };
    worker.onerror = () => {
      pendingRef.current = null;
      setBusy(false);
      setError('حدث خطأ داخل عامل فك الضغط المحلي.');
    };
    return () => {
      worker.terminate();
      workerRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    if (!headers.length || firstInteractiveMs !== null || initialStartedAtRef.current === null) return;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const startedAt = initialStartedAtRef.current;
      if (startedAt !== null) setFirstInteractiveMs(performance.now() - startedAt);
    }));
  }, [headers, rows.length, firstInteractiveMs]);

  const requestBlock = (sourceFile: File, blockIndex: number, startedAt = performance.now()) => {
    const worker = workerRef.current;
    if (!worker) {
      setError('عامل فك الضغط لم يبدأ بعد. أعد اختيار الملف.');
      return;
    }
    const requestId = ++nextRequestIdRef.current;
    pendingRef.current = { requestId, startedAt, blockIndex };
    setBusy(true);
    setError(null);
    worker.postMessage({ requestId, file: sourceFile, blockIndex } satisfies BridgeWorkerRequest);
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const selectedFile = event.target.files?.[0] || null;
    if (!selectedFile) return;
    setFile(selectedFile);
    setHeaders([]);
    setRows([]);
    setRecordNumbers([]);
    setActiveBlock(null);
    setSelectedCell(null);
    setFirstInteractiveMs(null);
    initialStartedAtRef.current = null;
    requestBlock(selectedFile, 0, performance.now());
    event.target.value = '';
  };

  const loadNextBlock = () => {
    if (!file || !activeBlock || busy || activeBlock.blockIndex + 1 >= activeBlock.blockCount) return;
    requestBlock(file, activeBlock.blockIndex + 1);
  };

  const updateCell = (rowIndex: number, columnIndex: number, value: string) => {
    setRows((previous) => previous.map((row, index) => {
      if (index !== rowIndex) return row;
      const updated = [...row];
      updated[columnIndex] = value;
      return updated;
    }));
  };

  const selectedValue = selectedCell
    ? (rows[selectedCell.row]?.[selectedCell.column] ?? '')
    : '';
  const visibleHeaders = headers.slice(0, VISIBLE_COLUMNS);

  return (
    <section className="bridge-sheet-page" aria-label="Bridge Sheet local preview">
      <div className="bridge-sheet-toolbar">
        <div>
          <span className="bridge-sheet-kicker"><WifiOff size={14} /> يعمل محليًا</span>
          <h2>Bridge Sheet</h2>
          <p>افتح أول كتلة مفهرسة من ملف البريدج، واعرضها وتحرّر خلاياها قبل تحميل بقية الملف.</p>
        </div>
        <div className="bridge-sheet-actions">
          <input
            ref={inputRef}
            className="bridge-sheet-file-input"
            type="file"
            accept=".bri,application/octet-stream"
            onChange={handleFileChange}
            aria-label="اختر ملف بريدج"
          />
          <button type="button" className="btn pri" onClick={() => inputRef.current?.click()} disabled={busy}>
            {busy ? <Loader2 size={16} className="animate-spin" /> : <FileUp size={16} />}
            <span>{file ? 'فتح ملف آخر' : 'اختيار ملف .bri'}</span>
          </button>
        </div>
      </div>

      {error && <div className="bridge-sheet-error" role="alert">{error}</div>}

      {!activeBlock && !busy && !error && (
        <div className="bridge-sheet-empty">
          <HardDrive size={27} />
          <strong>اختر ملف .bri لبدء الفتح المحلي</strong>
          <span>سيُقرأ الفهرس وأول كتلة فقط؛ لا يوجد رفع إلى الخادم في هذا المسار.</span>
        </div>
      )}

      {busy && !activeBlock && (
        <div className="bridge-sheet-empty" role="status"><Loader2 size={22} className="animate-spin" /><span>قراءة الفهرس وفك أول كتلة…</span></div>
      )}

      {activeBlock && (
        <>
          <div className="bridge-sheet-stats">
            <span><HardDrive size={14} />{file?.name} · {file ? (file.size / 1024 / 1024).toFixed(2) : '0'} MB</span>
            <span>الكتلة {activeBlock.blockIndex + 1} من {activeBlock.blockCount}</span>
            {firstInteractiveMs !== null && <span className="bridge-sheet-latency"><Timer size={14} /> أول شبكة قابلة للتحرير: {formatMs(firstInteractiveMs)}</span>}
          </div>

          <div className="bridge-sheet-formula-row">
            <span className="bridge-sheet-cell-address">
              {selectedCell ? `${columnLabel(selectedCell.column)}${(recordNumbers[selectedCell.row] ?? 0) + 1}` : '—'}
            </span>
            <span className="bridge-sheet-formula-label">fx</span>
            <input
              aria-label="قيمة الخلية المحددة"
              value={selectedValue}
              disabled={!selectedCell}
              onChange={(event) => selectedCell && updateCell(selectedCell.row, selectedCell.column, event.target.value)}
            />
          </div>

          <div className="bridge-sheet-grid-wrap">
            <table className="bridge-sheet-grid">
              <thead>
                <tr>
                  <th className="bridge-sheet-row-number" aria-label="رقم الصف"></th>
                  {visibleHeaders.map((header, columnIndex) => (
                    <th key={`${columnIndex}-${header}`} title={header}>
                      <span className="bridge-sheet-column-letter">{columnLabel(columnIndex)}</span>
                      <span>{header || `Column ${columnIndex + 1}`}</span>
                    </th>
                  ))}
                  {headers.length > VISIBLE_COLUMNS && <th className="bridge-sheet-more-columns">+{headers.length - VISIBLE_COLUMNS} عمود</th>}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, rowIndex) => (
                  <tr key={`${activeBlock.blockIndex}-${rowIndex}`}>
                    <th className="bridge-sheet-row-number">{(recordNumbers[rowIndex] ?? rowIndex + 1) + 1}</th>
                    {visibleHeaders.map((_, columnIndex) => (
                      <td key={columnIndex} className={selectedCell?.row === rowIndex && selectedCell.column === columnIndex ? 'is-selected' : undefined}>
                        <input
                          aria-label={`${columnLabel(columnIndex)}${rowIndex + 1}`}
                          value={row[columnIndex] ?? ''}
                          onFocus={() => setSelectedCell({ row: rowIndex, column: columnIndex })}
                          onChange={(event) => updateCell(rowIndex, columnIndex, event.target.value)}
                          title={row[columnIndex] ?? ''}
                          spellCheck={false}
                        />
                      </td>
                    ))}
                    {headers.length > VISIBLE_COLUMNS && <td className="bridge-sheet-more-columns">…</td>}
                  </tr>
                ))}
              </tbody>
            </table>
            {rows.length === 0 && <div className="bridge-sheet-empty-row">لا توجد سجلات للعرض في هذه الكتلة.</div>}
          </div>

          <footer className="bridge-sheet-footer">
            <span>
              {rows.length.toLocaleString()} صفًا معروضًا من الكتلة · {(activeBlock.rawBytes / 1024).toFixed(0)} KB بعد الفك · {(activeBlock.compressedBytes / 1024).toFixed(0)} KB مضغوط
            </span>
            <div className="bridge-sheet-stage-metrics" aria-label="تفاصيل زمن الكتلة">
              <span>الفهرس {formatMs(activeBlock.metrics.metadataReadMs)}</span>
              <span>القراءة {formatMs(activeBlock.metrics.blockReadMs)}</span>
              <span>الفك {formatMs(activeBlock.metrics.inflateMs)}</span>
              <span>CRC {formatMs(activeBlock.metrics.crcMs)}</span>
              <span>CSV {formatMs(activeBlock.metrics.csvParseMs)}</span>
              <strong><Timer size={13} /> العامل {formatMs(activeBlock.metrics.workerTotalMs)}</strong>
            </div>
            <button
              type="button"
              className="btn sm"
              onClick={loadNextBlock}
              disabled={busy || activeBlock.blockIndex + 1 >= activeBlock.blockCount}
            >
              {busy ? <Loader2 size={14} className="animate-spin" /> : null}
              <span>{activeBlock.blockIndex + 1 >= activeBlock.blockCount ? 'وصلت لآخر كتلة' : 'تحميل الكتلة التالية'}</span>
            </button>
          </footer>
          {busy && <div className="bridge-sheet-loading-note" role="status">تحميل الكتلة التالية من القرص المحلي…</div>}
        </>
      )}
    </section>
  );
}
