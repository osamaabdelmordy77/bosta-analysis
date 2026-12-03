import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { ChevronLeft, ChevronRight, Download, FileUp, Filter, HardDrive, Loader2, Plus, Timer, WifiOff, X } from 'lucide-react';
import type { BridgeFilter, BridgePageData, BridgeWorkerRequest, BridgeWorkerResponse } from '../types/bridge';

const PAGE_SIZE = 100;
const VISIBLE_COLUMNS = 16;
type Command =
  | { type: 'open'; file: File; limit?: number }
  | { type: 'query'; filters: BridgeFilter[]; offset: number; limit: number }
  | { type: 'edit'; rowId: number; columnIndex: number; value: string }
  | { type: 'export'; format: 'bri' | 'csv' }
  | { type: 'index' };
interface CellAddress { rowId: number; columnIndex: number }
interface CellDraft extends CellAddress { value: string; version: number }
interface QueuedCommand { command: Command; startedAt: number }
interface ActiveCommand extends QueuedCommand { requestId: number; edit?: CellDraft; exportVersion?: number }

function formatMs(value: number): string { return `${value.toFixed(value < 10 ? 2 : 1)} ms`; }
function cellKey(rowId: number, columnIndex: number): string { return `${rowId}:${columnIndex}`; }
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

interface GridRowProps {
  rowId: number; row: string[]; columns: number[]; drafts: Map<string, CellDraft>; revision: number;
  selectedColumn: number; disabled: boolean;
  onSelect: (rowId: number, columnIndex: number) => void;
  onDraft: (rowId: number, columnIndex: number, value: string) => void;
  onCommit: (rowId: number, columnIndex: number) => void;
}
const GridRow = memo(function GridRow({ rowId, row, columns, drafts, selectedColumn, disabled, onSelect, onDraft, onCommit }: GridRowProps) {
  return <tr>
    <th className="bridge-sheet-row-number">{rowId + 2}</th>
    {columns.map((columnIndex) => {
      const value = drafts.get(cellKey(rowId, columnIndex))?.value ?? row[columnIndex] ?? '';
      return <td key={columnIndex} className={selectedColumn === columnIndex ? 'is-selected' : undefined}>
        <input aria-label={`${columnLabel(columnIndex)}${rowId + 2}`} value={value} disabled={disabled}
          onFocus={() => onSelect(rowId, columnIndex)}
          onChange={(event) => onDraft(rowId, columnIndex, event.target.value)}
          onBlur={() => onCommit(rowId, columnIndex)}
          onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur(); }}
          title={value} spellCheck={false} />
      </td>;
    })}
  </tr>;
});

export function BridgeSheetPage({ onDirtyChange }: { onDirtyChange?: (dirty: boolean) => void } = {}) {
  const [page, setPage] = useState<BridgePageData | null>(null);
  const [selectedCell, setSelectedCell] = useState<CellAddress | null>(null);
  const [columnStart, setColumnStart] = useState(0);
  const [filterDrafts, setFilterDrafts] = useState<BridgeFilter[]>([]);
  const [pageNumber, setPageNumber] = useState('1');
  const [activeOperation, setActiveOperation] = useState<Command['type'] | null>(null);
  const [actionQueued, setActionQueued] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [localOpenMs, setLocalOpenMs] = useState<number | null>(null);
  const [exportMessage, setExportMessage] = useState('');
  const [, setDraftRevision] = useState(0);
  const workerRef = useRef<Worker | null>(null);
  const activeRef = useRef<ActiveCommand | null>(null);
  const actionsRef = useRef<QueuedCommand[]>([]);
  const draftsRef = useRef(new Map<string, CellDraft>());
  const editsRef = useRef(new Map<string, CellDraft>());
  const rowRevisionsRef = useRef(new Map<number, number>());
  const appliedFiltersRef = useRef<BridgeFilter[]>([]);
  const nextRequestIdRef = useRef(0);
  const nextDraftVersionRef = useRef(0);
  const lastExportVersionRef = useRef(0);
  const localStartedAtRef = useRef<number | null>(null);
  const downloadsRef = useRef(new Set<string>());
  const inputRef = useRef<HTMLInputElement>(null);
  const onDirtyChangeRef = useRef(onDirtyChange);
  useEffect(() => { onDirtyChangeRef.current = onDirtyChange; }, [onDirtyChange]);

  const pumpQueue = useCallback(() => {
    const worker = workerRef.current;
    if (!worker || activeRef.current) return;
    let next: QueuedCommand | undefined;
    let edit: CellDraft | undefined;
    const pendingEdit = editsRef.current.entries().next();
    if (!pendingEdit.done) {
      const [key, draft] = pendingEdit.value;
      editsRef.current.delete(key);
      edit = draft;
      next = { command: { type: 'edit', rowId: draft.rowId, columnIndex: draft.columnIndex, value: draft.value }, startedAt: performance.now() };
    } else next = actionsRef.current.shift();
    if (!next) { setActiveOperation(null); setActionQueued(false); setProgress(''); return; }
    const requestId = ++nextRequestIdRef.current;
    activeRef.current = { ...next, requestId, edit, exportVersion: next.command.type === 'export' ? nextDraftVersionRef.current : undefined };
    setActiveOperation(next.command.type);
    setError(null);
    if (next.command.type === 'open') {
      localStartedAtRef.current = next.startedAt;
      setProgress('قراءة الملف وتجهيز الفهارس المحلية…');
    } else if (next.command.type === 'query') setProgress('جلب الصفحة المطلوبة…');
    else if (next.command.type === 'index') setProgress('إنشاء الفهارس من بيانات الملف…');
    else if (next.command.type === 'export') setProgress('تجهيز نسخة بكل الصفوف والتعديلات…');
    else if (next.command.type === 'edit') setProgress('تطبيق التعديل وتحديث الفهرس…');
    worker.postMessage({ ...next.command, requestId } satisfies BridgeWorkerRequest);
  }, []);

  const flushDrafts = useCallback(() => {
    for (const [key, draft] of draftsRef.current) {
      const active = activeRef.current?.edit;
      if (active && cellKey(active.rowId, active.columnIndex) === key && active.version === draft.version) continue;
      editsRef.current.set(key, draft);
    }
  }, []);
  const request = useCallback((command: Exclude<Command, { type: 'edit' }>) => {
    if (!workerRef.current) { setError('عامل المعالجة غير متاح. أعد تحميل الصفحة ثم اختر الملف.'); return; }
    flushDrafts();
    actionsRef.current.push({ command, startedAt: performance.now() });
    setActionQueued(true);
    pumpQueue();
  }, [flushDrafts, pumpQueue]);

  useEffect(() => {
    const worker = new Worker(new URL('../workers/bridgeSheet.worker.ts', import.meta.url), { type: 'module' });
    workerRef.current = worker;
    worker.onmessage = (event: MessageEvent<BridgeWorkerResponse>) => {
      const response = event.data;
      const active = activeRef.current;
      if (!active || response.requestId !== active.requestId) return;
      if (response.progress) { setProgress(response.progress); return; }
      activeRef.current = null;
      if (!response.ok) {
        // Preserve failed drafts; the next retry/export submits them again.
        actionsRef.current = []; editsRef.current.clear();
        if (active.command.type === 'open') localStartedAtRef.current = null;
        setActiveOperation(null); setActionQueued(false); setProgress(''); setError(response.error || 'تعذّرت معالجة الطلب المحلي.');
        return;
      }
      if (active.command.type === 'open') {
        // Replace the visible session only after the worker validates the new file.
        draftsRef.current.clear(); rowRevisionsRef.current.clear(); appliedFiltersRef.current = [];
        nextDraftVersionRef.current = 0; lastExportVersionRef.current = 0;
        onDirtyChangeRef.current?.(false);
        setSelectedCell(null); setColumnStart(0); setFilterDrafts([]); setExportMessage(''); setLocalOpenMs(null);
      }
      if (active.edit) {
        const key = cellKey(active.edit.rowId, active.edit.columnIndex);
        if (draftsRef.current.get(key)?.version === active.edit.version) draftsRef.current.delete(key);
        rowRevisionsRef.current.set(active.edit.rowId, (rowRevisionsRef.current.get(active.edit.rowId) || 0) + 1);
        setDraftRevision((revision) => revision + 1);
      }
      if (active.command.type === 'query') appliedFiltersRef.current = active.command.filters;
      if (response.data) {
        const result = response.data;
        setPage(result);
        setPageNumber(String(Math.floor(result.offset / result.limit) + 1));
        setSelectedCell((previous) => previous && result.rowIds.includes(previous.rowId)
          ? previous : result.rowIds.length ? { rowId: result.rowIds[0], columnIndex: 0 } : null);
      }
      if (response.export) {
        const url = URL.createObjectURL(response.export.blob);
        downloadsRef.current.add(url);
        const anchor = document.createElement('a');
        anchor.href = url; anchor.download = response.export.fileName;
        document.body.appendChild(anchor); anchor.click(); anchor.remove();
        lastExportVersionRef.current = active.exportVersion ?? lastExportVersionRef.current;
        onDirtyChangeRef.current?.(nextDraftVersionRef.current > lastExportVersionRef.current);
        setExportMessage(`تم تجهيز ${response.export.fileName} بكل الصفوف والتعديلات للتنزيل.`);
        window.setTimeout(() => { URL.revokeObjectURL(url); downloadsRef.current.delete(url); }, 10_000);
      }
      pumpQueue();
    };
    worker.onerror = () => {
      activeRef.current = null; actionsRef.current = []; editsRef.current.clear(); workerRef.current = null;
      setActiveOperation(null); setActionQueued(false); setProgress('');
      setError('توقف عامل المعالجة. التعديلات غير المصدّرة تخص هذه الجلسة؛ أعد تحميل الصفحة لفتح ملف جديد.');
    };
    return () => {
      worker.terminate(); workerRef.current = null;
      for (const url of downloadsRef.current) URL.revokeObjectURL(url);
      downloadsRef.current.clear();
    };
  }, [pumpQueue]);

  useEffect(() => {
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      if (nextDraftVersionRef.current <= lastExportVersionRef.current) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warnBeforeUnload);
    return () => { window.removeEventListener('beforeunload', warnBeforeUnload); onDirtyChangeRef.current?.(false); };
  }, []);

  useLayoutEffect(() => {
    if (!page || localOpenMs !== null || localStartedAtRef.current === null) return;
    let secondFrame = 0;
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => {
        const startedAt = localStartedAtRef.current;
        if (startedAt !== null) setLocalOpenMs(performance.now() - startedAt);
      });
    });
    return () => { cancelAnimationFrame(firstFrame); cancelAnimationFrame(secondFrame); };
  }, [page, localOpenMs]);

  const selectCell = useCallback((rowId: number, columnIndex: number) => setSelectedCell({ rowId, columnIndex }), []);
  const updateDraft = useCallback((rowId: number, columnIndex: number, value: string) => {
    draftsRef.current.set(cellKey(rowId, columnIndex), { rowId, columnIndex, value, version: ++nextDraftVersionRef.current });
    onDirtyChangeRef.current?.(true);
    rowRevisionsRef.current.set(rowId, (rowRevisionsRef.current.get(rowId) || 0) + 1);
    setDraftRevision((revision) => revision + 1); setExportMessage('');
  }, []);
  const commitCell = useCallback((rowId: number, columnIndex: number) => {
    const key = cellKey(rowId, columnIndex);
    const draft = draftsRef.current.get(key);
    if (!draft) return;
    const active = activeRef.current?.edit;
    if (active && active.rowId === rowId && active.columnIndex === columnIndex && active.version === draft.version) return;
    editsRef.current.set(key, draft); pumpQueue();
  }, [pumpQueue]);
  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file && (nextDraftVersionRef.current <= lastExportVersionRef.current
      || window.confirm('توجد تعديلات لم تُصدَّر بعد. فتح ملف آخر سيغلق هذه الجلسة. هل تريد المتابعة؟'))) {
      request({ type: 'open', file, limit: PAGE_SIZE });
    }
    event.target.value = '';
  };

  const rowsById = useMemo(() => new Map(page?.rowIds.map((rowId, index) => [rowId, page.rows[index]]) || []), [page]);
  const columns = useMemo(() => Array.from({ length: Math.min(VISIBLE_COLUMNS, Math.max(0, (page?.headers.length || 0) - columnStart)) }, (_, index) => columnStart + index), [page?.headers.length, columnStart]);
  const busy = activeOperation !== null;
  const blockingBusy = busy && activeOperation !== 'edit';
  const controlsBusy = blockingBusy || actionQueued;
  const pageCount = Math.max(1, Math.ceil((page?.matchedRows || 0) / (page?.limit || PAGE_SIZE)));
  const currentPage = page ? Math.floor(page.offset / page.limit) + 1 : 1;
  const selectedValue = selectedCell ? draftsRef.current.get(cellKey(selectedCell.rowId, selectedCell.columnIndex))?.value ?? rowsById.get(selectedCell.rowId)?.[selectedCell.columnIndex] ?? '' : '';
  const queryPage = (offset: number, filters = appliedFiltersRef.current) => request({ type: 'query', filters, offset, limit: PAGE_SIZE });
  const jumpToPage = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const requested = Number(pageNumber);
    if (!Number.isInteger(requested) || requested < 1 || requested > pageCount) { setPageNumber(String(currentPage)); return; }
    queryPage((requested - 1) * PAGE_SIZE);
  };
  const addFilter = () => {
    const column = page?.indexes.find((index) => !filterDrafts.some((filter) => filter.columnIndex === index.columnIndex));
    if (column) setFilterDrafts((previous) => [...previous, { columnIndex: column.columnIndex, values: [] }]);
  };

  return <section className="bridge-sheet-page" aria-label="Bridge Sheet local workspace" aria-busy={controlsBusy}>
    <div className="bridge-sheet-toolbar">
      <div><span className="bridge-sheet-kicker"><WifiOff size={14} /> معالجة محلية</span><h2>Bridge Sheet</h2><p>فهارس للقيم المتكررة، وجلب صفحات محدودة، وتحرير كل الصفوف والأعمدة.</p></div>
      <div className="bridge-sheet-actions">
        <input ref={inputRef} className="bridge-sheet-file-input" type="file" accept=".bri,.csv,.xlsx,.xls" onChange={handleFileChange} aria-label="اختر ملف بريدج أو CSV أو Excel" disabled={controlsBusy} />
        <button type="button" className="btn pri" onClick={() => inputRef.current?.click()} disabled={controlsBusy}>{activeOperation === 'open' ? <Loader2 size={16} className="animate-spin" /> : <FileUp size={16} />}<span>{page ? 'فتح ملف آخر' : 'فتح ملف'}</span></button>
        {page && <><button type="button" className="btn sm" onClick={() => request({ type: 'export', format: 'bri' })} disabled={controlsBusy}><Download size={14} /> حفظ نسخة .bri</button><button type="button" className="btn sm" onClick={() => request({ type: 'export', format: 'csv' })} disabled={controlsBusy}><Download size={14} /> تصدير CSV</button></>}
      </div>
    </div>
    <p className="bridge-sheet-local-notice">القياسات تخص الفتح والتحويل والعرض المحلي؛ لا تتضمن رفعًا إلى خادم. طبّق التعديل بـEnter أو بمغادرة الخلية؛ التنقل والتصدير يطبّقان التعديلات المعلّقة أولًا. نزّل نسخة لحفظ تعديلات الجلسة.</p>
    {error && <div className="bridge-sheet-error" role="alert">{error}</div>}
    {exportMessage && <p className="bridge-sheet-export-note" role="status">{exportMessage}</p>}
    {!page && !busy && !error && <div className="bridge-sheet-empty"><HardDrive size={27} /><strong>اختر ملف بريدج أو تقرير CSV / Excel</strong><span>تُحوّل التقارير محليًا إلى كتل مفهرسة؛ لا تُرفع بيانات الملف إلى خادم من هذا التبويب.</span></div>}
    {!page && busy && <div className="bridge-sheet-empty" role="status"><Loader2 size={22} className="animate-spin" /><span>{progress || 'تجهيز الملف…'}</span></div>}
    {page && <>
      <div className="bridge-sheet-stats">
        <span><HardDrive size={14} />{page.fileName} · {(page.fileBytes / 1024 / 1024).toFixed(2)} MiB</span>
        <span>{page.totalRows.toLocaleString()} صف × {page.headers.length.toLocaleString()} عمود</span><span>{page.indexes.length} أعمدة مفهرسة · BRI v{page.formatVersion}</span>
        {localOpenMs !== null && <span className="bridge-sheet-latency"><Timer size={14} /> الفتح والتحويل حتى العرض المحلي: {formatMs(localOpenMs)}</span>}
      </div>
      <div className="bridge-sheet-filter-bar"><span><Filter size={14} /> فلاتر الفهرس</span><span className="bridge-sheet-filter-help">القيم داخل العمود «أو»، وبين الأعمدة «و».</span>
        <button type="button" className="btn sm" onClick={addFilter} disabled={controlsBusy || filterDrafts.length >= page.indexes.length}><Plus size={13} /> إضافة فلتر</button>
        {!page.indexes.length && <button type="button" className="btn sm" onClick={() => request({ type: 'index' })} disabled={controlsBusy}>إنشاء فهارس للملف</button>}
      </div>
      {filterDrafts.length > 0 && <div className="bridge-sheet-filters">
        {filterDrafts.map((filter) => {
          const index = page.indexes.find((candidate) => candidate.columnIndex === filter.columnIndex);
          const knownValues = new Set(index?.values.map((entry) => entry.value));
          const values = [...(index?.values || []), ...filter.values.filter((value) => !knownValues.has(value)).map((value) => ({ value, count: 0 }))];
          return <div className="bridge-sheet-filter" key={filter.columnIndex}>
            <select aria-label="عمود الفلتر" value={filter.columnIndex} disabled={controlsBusy} onChange={(event) => {
              const nextColumn = Number(event.target.value);
              setFilterDrafts((previous) => previous.map((entry) => entry.columnIndex === filter.columnIndex ? { columnIndex: nextColumn, values: [] } : entry));
            }}>{page.indexes.filter((candidate) => candidate.columnIndex === filter.columnIndex || !filterDrafts.some((entry) => entry.columnIndex === candidate.columnIndex)).map((candidate) => <option value={candidate.columnIndex} key={candidate.columnIndex}>{candidate.name} · {candidate.distinctCount} قيم</option>)}</select>
            <select multiple size={Math.min(4, Math.max(2, values.length))} aria-label={`قيم فلتر ${index?.name || filter.columnIndex + 1}`} value={filter.values} disabled={controlsBusy} onChange={(event) => {
              const nextValues = Array.from(event.currentTarget.selectedOptions, (option) => option.value);
              setFilterDrafts((previous) => previous.map((entry) => entry.columnIndex === filter.columnIndex ? { ...entry, values: nextValues } : entry));
            }}>{values.map(({ value, count }) => <option key={value} value={value}>{value === '' ? '(قيمة فارغة)' : value} ({count.toLocaleString()})</option>)}</select>
            <button type="button" className="btn icon" aria-label={`إزالة فلتر ${index?.name || ''}`} onClick={() => setFilterDrafts((previous) => previous.filter((entry) => entry.columnIndex !== filter.columnIndex))} disabled={controlsBusy}><X size={14} /></button>
          </div>;
        })}
        <div className="bridge-sheet-filter-actions"><span>اترك القيم دون تحديد لعرض الكل. استخدم Ctrl / ⌘ لاختيار أكثر من قيمة.</span><button type="button" className="btn sm pri" onClick={() => queryPage(0, filterDrafts.filter((filter) => filter.values.length))} disabled={controlsBusy}>تطبيق الفلاتر</button><button type="button" className="btn sm" onClick={() => { setFilterDrafts([]); queryPage(0, []); }} disabled={controlsBusy}>مسح الكل</button></div>
      </div>}
      {!filterDrafts.length && appliedFiltersRef.current.length > 0 && <button type="button" className="btn sm bridge-sheet-clear-filters" onClick={() => queryPage(0, [])} disabled={controlsBusy}>مسح الفلاتر المطبّقة</button>}
      <div className="bridge-sheet-navigation">
        <div className="bridge-sheet-column-navigation"><span>الأعمدة {page.headers.length ? columnStart + 1 : 0}–{columnStart + columns.length} من {page.headers.length}</span>
          <button type="button" className="btn sm" aria-label="الأعمدة السابقة" disabled={columnStart === 0 || controlsBusy} onClick={() => setColumnStart((previous) => Math.max(0, previous - VISIBLE_COLUMNS))}><ChevronLeft size={14} /></button>
          <select aria-label="الانتقال إلى عمود" value={columnStart} disabled={controlsBusy || !page.headers.length} onChange={(event) => setColumnStart(Math.min(Number(event.target.value), Math.max(0, page.headers.length - VISIBLE_COLUMNS)))}>{page.headers.map((header, index) => <option key={index} value={index}>{columnLabel(index)} · {header || `Column ${index + 1}`}</option>)}</select>
          <button type="button" className="btn sm" aria-label="الأعمدة التالية" disabled={columnStart + VISIBLE_COLUMNS >= page.headers.length || controlsBusy} onClick={() => setColumnStart((previous) => Math.min(previous + VISIBLE_COLUMNS, Math.max(0, page.headers.length - VISIBLE_COLUMNS)))}><ChevronRight size={14} /></button>
        </div>
        <span className="bridge-sheet-dirty-status" role="status">{draftsRef.current.size ? `${draftsRef.current.size} تعديل قيد التطبيق · ` : ''}{page.dirtyCells.toLocaleString()} خلايا معدّلة في الجلسة</span>
      </div>
      <div className="bridge-sheet-formula-row"><span className="bridge-sheet-cell-address">{selectedCell ? `${columnLabel(selectedCell.columnIndex)}${selectedCell.rowId + 2}` : '—'}</span><span className="bridge-sheet-formula-label">fx</span>
        <input aria-label="قيمة الخلية المحددة" value={selectedValue} disabled={!selectedCell || controlsBusy} onChange={(event) => selectedCell && updateDraft(selectedCell.rowId, selectedCell.columnIndex, event.target.value)} onBlur={() => selectedCell && commitCell(selectedCell.rowId, selectedCell.columnIndex)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur(); }} />
      </div>
      <div className="bridge-sheet-grid-wrap"><table className="bridge-sheet-grid">
        <thead><tr><th className="bridge-sheet-row-number" aria-label="رقم الصف"></th>{columns.map((columnIndex) => <th key={columnIndex} title={page.headers[columnIndex]}><span className="bridge-sheet-column-letter">{columnLabel(columnIndex)}</span><span>{page.headers[columnIndex] || `Column ${columnIndex + 1}`}</span></th>)}</tr></thead>
        <tbody>{page.rowIds.map((rowId, rowIndex) => <GridRow key={rowId} rowId={rowId} row={page.rows[rowIndex]} columns={columns} drafts={draftsRef.current} revision={rowRevisionsRef.current.get(rowId) || 0} selectedColumn={selectedCell?.rowId === rowId ? selectedCell.columnIndex : -1} disabled={controlsBusy} onSelect={selectCell} onDraft={updateDraft} onCommit={commitCell} />)}</tbody>
      </table>{!page.rows.length && <div className="bridge-sheet-empty-row">لا توجد صفوف تطابق الفلاتر الحالية.</div>}</div>
      <footer className="bridge-sheet-footer">
        <span>الصفوف {page.rows.length ? page.offset + 1 : 0}–{page.rows.length ? page.offset + page.rows.length : 0} من {page.matchedRows.toLocaleString()} مطابق · إجمالي الملف {page.totalRows.toLocaleString()}</span>
        <form className="bridge-sheet-pagination" onSubmit={jumpToPage}><button type="button" className="btn sm" onClick={() => queryPage(Math.max(0, page.offset - PAGE_SIZE))} disabled={controlsBusy || page.offset === 0}>السابقة</button><label>صفحة <input type="number" min={1} max={pageCount} value={pageNumber} onChange={(event) => setPageNumber(event.target.value)} disabled={controlsBusy} aria-label="رقم الصفحة" /> من {pageCount.toLocaleString()}</label><button type="submit" className="btn sm" disabled={controlsBusy}>انتقال</button><button type="button" className="btn sm" onClick={() => queryPage(page.offset + PAGE_SIZE)} disabled={controlsBusy || page.offset + page.rows.length >= page.matchedRows}>التالية</button></form>
      </footer>
      <div className="bridge-sheet-stage-metrics bridge-sheet-metrics-row" aria-label="تفاصيل زمن المعالجة المحلية"><span>التحويل {formatMs(page.metrics.conversionMs)}</span><span>بناء الفهارس {formatMs(page.metrics.indexBuildMs)}</span><span>قراءة الفهرس {formatMs(page.metrics.metadataReadMs)}</span><span>القراءة {formatMs(page.metrics.blockReadMs)}</span><span>الفك {formatMs(page.metrics.inflateMs)}</span><span>CRC {formatMs(page.metrics.crcMs)}</span><span>التحليل {formatMs(page.metrics.parseMs)}</span><span>الاستعلام {formatMs(page.metrics.queryMs)}</span><span>الكتل المقروءة {page.metrics.blocksRead} / {page.metrics.blocksTotal} · من الذاكرة {page.metrics.cacheHits}</span><strong><Timer size={13} /> العامل {formatMs(page.metrics.workerTotalMs)}</strong></div>
      {busy && <div className="bridge-sheet-loading-note" role="status"><Loader2 size={13} className="animate-spin" /> {progress || 'تطبيق التعديل وتحديث الفهرس…'}</div>}
    </>}
  </section>;
}
