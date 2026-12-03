import { useCallback, useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { AlertTriangle, Check, Download, FileSpreadsheet, FileUp, Loader2, Plus, RotateCw, Timer, WifiOff } from 'lucide-react';
import { CommandType, LocaleType, createUniver, type FUniver, type IDisposable, type IWorkbookData } from '@univerjs/presets';
import { FormulaExecutedStateType, UniverSheetsCorePreset } from '@univerjs/preset-sheets-core';
import UniverSheetsCoreEnUS from '@univerjs/preset-sheets-core/locales/en-US';
import '@univerjs/preset-sheets-core/lib/index.css';
import { createEmptyExcelWorkbook, exportExcelWorkbook, importExcelWorkbook } from '../utils/excelWorkbookAdapter';
import { analyzeExcelFormulas, registerExcelFunctions, type ExcelFunctionExtension } from '../utils/excelFunctions';
import { LOCAL_EXCEL_FORMULA_OVERRIDES } from '../utils/excelFormulaPolicy';

type Operation = 'initializing' | 'importing' | 'creating' | 'exporting' | 'calculating' | null;
type CalculationStatus = 'ready' | 'calculating' | 'stopped' | 'error';
type UniverHandle = ReturnType<typeof createUniver>;
interface EditorSession extends UniverHandle { disposables: IDisposable[]; functionRegistration?: IDisposable; registeredExtensions: ExcelFunctionExtension[] }
interface ExcelWorkbookPageProps {
  onDirtyChange?: (dirty: boolean) => void;
  functionExtensions?: ExcelFunctionExtension[];
  onReady?: (api: FUniver) => void;
}
const EMPTY_EXTENSIONS: ExcelFunctionExtension[] = [];

const OPERATION_LABELS: Record<Exclude<Operation, null>, string> = {
  initializing: 'تجهيز محرر المصنفات…', importing: 'قراءة ملف Excel وتجهيز المصنف…',
  creating: 'إنشاء مصنف جديد…', exporting: 'تثبيت التعديلات وحساب الصيغ وتجهيز XLSX…',
  calculating: 'إعادة حساب الصيغ…',
};

function afterPaint(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

function downloadName(name: string): string {
  const safeName = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().replace(/\.xlsx$/i, '') || 'Workbook';
  return `${safeName}.xlsx`;
}

export default function ExcelWorkbookPage({ onDirtyChange, functionExtensions = EMPTY_EXTENSIONS, onReady }: ExcelWorkbookPageProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const sessionRef = useRef<EditorSession | null>(null);
  const busyRef = useRef(true);
  const ignoreMutationsRef = useRef(true);
  const dirtyRef = useRef(false);
  const revisionRef = useRef(0);
  const onDirtyChangeRef = useRef(onDirtyChange);
  const onReadyRef = useRef(onReady);
  const functionExtensionsRef = useRef(functionExtensions);
  const downloadsRef = useRef(new Set<string>());
  const [initializationVersion, setInitializationVersion] = useState(0);
  const [ready, setReady] = useState(false);
  const [operation, setOperation] = useState<Operation>('initializing');
  const [dirty, setDirty] = useState(false);
  const [workbookName, setWorkbookName] = useState('Workbook');
  const [sheetCount, setSheetCount] = useState(0);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [showAllWarnings, setShowAllWarnings] = useState(false);
  const [calculationStatus, setCalculationStatus] = useState<CalculationStatus>('ready');
  const [localOpenMs, setLocalOpenMs] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [formulaSummary, setFormulaSummary] = useState<ReturnType<typeof analyzeExcelFormulas> | null>(null);

  useEffect(() => { onDirtyChangeRef.current = onDirtyChange; }, [onDirtyChange]);
  useEffect(() => { onReadyRef.current = onReady; }, [onReady]);
  const markDirty = useCallback((value: boolean) => {
    if (value) revisionRef.current += 1;
    dirtyRef.current = value;
    setDirty(value);
    onDirtyChangeRef.current?.(value);
  }, []);

  const replaceWorkbook = useCallback(async (session: EditorSession, snapshot: IWorkbookData, nextWarnings: string[], startedAt: number) => {
    if (sessionRef.current !== session) return;
    ignoreMutationsRef.current = true;
    try {
      const previousWorkbook = session.univerAPI.getActiveWorkbook();
      const previousId = previousWorkbook?.getId();
      // Create the replacement first so a rejected snapshot does not discard the open workbook.
      const nextSnapshot = previousId === snapshot.id ? { ...snapshot, id: crypto.randomUUID() } : snapshot;
      const workbook = session.univerAPI.createWorkbook(nextSnapshot);
      if (previousId && previousId !== workbook.getId()) session.univerAPI.disposeUnit(previousId);
      setWorkbookName(workbook.getName());
      setSheetCount(workbook.getNumSheets());
      setWarnings(nextWarnings);
      setShowAllWarnings(false);
      setFormulaSummary(analyzeExcelFormulas(snapshot, session.registeredExtensions.map((extension) => extension.name)));
      setReady(true);
      markDirty(false);
      const formula = session.univerAPI.getFormula();
      formula.executeCalculation();
      await formula.onCalculationResultApplied(30_000);
      if (sessionRef.current !== session) return;
      await afterPaint();
      if (sessionRef.current === session) setLocalOpenMs(performance.now() - startedAt);
    } finally {
      if (sessionRef.current === session) ignoreMutationsRef.current = false;
    }
  }, [markDirty]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    // A mount per session keeps React's development effect replay isolated.
    const mount = document.createElement('div');
    mount.style.width = '100%'; mount.style.height = '100%';
    container.appendChild(mount);
    let session: EditorSession | null = null;
    busyRef.current = true;
    ignoreMutationsRef.current = true;
    setOperation('initializing');
    setError(null);
    setReady(false);
    const startedAt = performance.now();
    try {
      const preset = UniverSheetsCorePreset({ container: mount, header: true, toolbar: true, formulaBar: true, formula: { function: LOCAL_EXCEL_FORMULA_OVERRIDES } });
      // 1.6.2 has no disableTelemetry option. The OSS core preset contains no telemetry
      // plugin; exclude one explicitly if a later preset adds it. No Pro/network import API is used.
      const localPreset = {
        ...preset,
        plugins: preset.plugins.filter((entry) => !/telemetry/i.test((Array.isArray(entry) ? entry[0] : entry).pluginName)),
      };
      const handle = createUniver({
        locale: LocaleType.EN_US,
        direction: 'ltr',
        locales: { [LocaleType.EN_US]: UniverSheetsCoreEnUS },
        undoRedoHistoryLimit: 50,
        presets: [localPreset],
      });
      session = { ...handle, disposables: [], registeredExtensions: functionExtensionsRef.current };
      sessionRef.current = session;
      const activeSession = session;
      const formula = session.univerAPI.getFormula();
      session.functionRegistration = registerExcelFunctions(formula, session.registeredExtensions);
      session.disposables.push(
        formula.calculationStart(() => { if (sessionRef.current === activeSession) setCalculationStatus('calculating'); }),
        formula.calculationEnd((state) => {
          if (sessionRef.current !== activeSession) return;
          setCalculationStatus(state === FormulaExecutedStateType.STOP_EXECUTION ? 'stopped' : 'ready');
        }),
        session.univerAPI.addEvent(session.univerAPI.Event.CommandExecuted, (event) => {
          if (sessionRef.current !== activeSession || ignoreMutationsRef.current) return;
          // Operations such as selecting/scrolling do not change the saved workbook.
          // Computed formula results are tracked by the calculation lifecycle, not as user edits.
          if (event.type !== CommandType.MUTATION || /formula|calculation/i.test(event.id)) return;
          markDirty(true);
          const workbook = activeSession.univerAPI.getActiveWorkbook();
          if (workbook) { setWorkbookName(workbook.getName()); setSheetCount(workbook.getNumSheets()); }
          setNotice('');
        }),
      );
      void replaceWorkbook(session, createEmptyExcelWorkbook(), [], startedAt)
        .then(() => { if (sessionRef.current === activeSession) onReadyRef.current?.(activeSession.univerAPI); })
        .catch((reason: unknown) => {
          if (sessionRef.current === activeSession) {
            setCalculationStatus('error');
            setError(reason instanceof Error ? reason.message : 'تعذّر تجهيز المصنف.');
          }
        })
        .finally(() => {
          if (sessionRef.current === activeSession) { busyRef.current = false; setOperation(null); }
        });
    } catch (reason) {
      busyRef.current = false;
      setOperation(null);
      setError(reason instanceof Error ? reason.message : 'تعذّر تشغيل محرر Excel.');
    }
    return () => {
      if (sessionRef.current === session) sessionRef.current = null;
      session?.disposables.forEach((disposable) => disposable.dispose());
      session?.functionRegistration?.dispose();
      mount.remove();
      // Univer owns a separate React root; unmount it after this root's commit.
      queueMicrotask(() => session?.univer.dispose());
      for (const url of downloadsRef.current) URL.revokeObjectURL(url);
      downloadsRef.current.clear();
      onDirtyChangeRef.current?.(false);
    };
  }, [initializationVersion, markDirty, replaceWorkbook]);

  useEffect(() => {
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!dirtyRef.current) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warnBeforeUnload);
    return () => window.removeEventListener('beforeunload', warnBeforeUnload);
  }, []);

  const runOperation = async (next: Exclude<Operation, null>, action: (session: EditorSession) => Promise<void>) => {
    const session = sessionRef.current;
    if (!session || busyRef.current) return;
    busyRef.current = true;
    setOperation(next); setError(null); setNotice('');
    try { await action(session); }
    catch (reason) {
      if (sessionRef.current === session) {
        setError(reason instanceof Error ? reason.message : 'تعذّرت معالجة المصنف محليًا.');
        if (next === 'calculating' || next === 'exporting') setCalculationStatus('error');
      }
    } finally {
      if (sessionRef.current === session) { busyRef.current = false; setOperation(null); }
    }
  };

  useEffect(() => {
    functionExtensionsRef.current = functionExtensions;
    const session = sessionRef.current;
    if (!session || busyRef.current || session.registeredExtensions === functionExtensions) return;
    const previousExtensions = session.registeredExtensions;
    session.functionRegistration?.dispose();
    try {
      session.functionRegistration = registerExcelFunctions(session.univerAPI.getFormula(), functionExtensions);
      session.registeredExtensions = functionExtensions;
      const workbook = session.univerAPI.getActiveWorkbook();
      if (workbook) setFormulaSummary(analyzeExcelFormulas(workbook.save(), functionExtensions.map((extension) => extension.name)));
    } catch (reason) {
      session.functionRegistration = registerExcelFunctions(session.univerAPI.getFormula(), previousExtensions);
      setError(reason instanceof Error ? reason.message : 'تعذّر تسجيل الدوال الإضافية.');
    }
  }, [functionExtensions, operation]);

  const canReplace = async (session: EditorSession): Promise<boolean> => {
    await session.univerAPI.getActiveWorkbook()?.endEditingAsync(true);
    if (sessionRef.current !== session) return false;
    return !dirtyRef.current || window.confirm('توجد تعديلات لم تُصدَّر إلى ملف Excel. استبدال المصنف سيغلقها. هل تريد المتابعة؟');
  };

  const openFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const startedAt = performance.now();
    void runOperation('importing', async (session) => {
      if (!await canReplace(session)) return;
      const imported = await importExcelWorkbook(file);
      if (sessionRef.current === session) await replaceWorkbook(session, imported.snapshot, imported.warnings, startedAt);
    });
  };

  const createWorkbook = () => {
    const startedAt = performance.now();
    void runOperation('creating', async (session) => {
      if (await canReplace(session)) await replaceWorkbook(session, createEmptyExcelWorkbook(), [], startedAt);
    });
  };

  const recalculate = () => void runOperation('calculating', async (session) => {
    await session.univerAPI.getActiveWorkbook()?.endEditingAsync(true);
    const formula = session.univerAPI.getFormula();
    formula.executeCalculation();
    await formula.onCalculationResultApplied(30_000);
    if (sessionRef.current === session) {
      const workbook = session.univerAPI.getActiveWorkbook();
      if (workbook) setFormulaSummary(analyzeExcelFormulas(workbook.save(), session.registeredExtensions.map((extension) => extension.name)));
      setNotice('انتهت دورة حساب الدوال. راجع أي أخطاء ظاهرة في خلايا المصنف.');
    }
  });

  const exportWorkbook = () => void runOperation('exporting', async (session) => {
    const workbook = session.univerAPI.getActiveWorkbook();
    if (!workbook) throw new Error('لا يوجد مصنف مفتوح للتصدير.');
    await workbook.endEditingAsync(true);
    const formula = session.univerAPI.getFormula();
    formula.executeCalculation();
    await formula.onCalculationResultApplied(30_000);
    if (sessionRef.current !== session) return;
    const snapshot = workbook.save();
    const snapshotRevision = revisionRef.current;
    setFormulaSummary(analyzeExcelFormulas(snapshot, session.registeredExtensions.map((extension) => extension.name)));
    const exportWarnings = new Set<string>();
    const blob = await exportExcelWorkbook(snapshot, (warning) => exportWarnings.add(warning));
    if (sessionRef.current !== session) return;
    if (exportWarnings.size) setWarnings((previous) => [...new Set([...previous, ...exportWarnings])]);
    const url = URL.createObjectURL(blob);
    downloadsRef.current.add(url);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = downloadName(snapshot.name);
    document.body.appendChild(anchor); anchor.click(); anchor.remove();
    if (revisionRef.current === snapshotRevision) {
      markDirty(false);
      setNotice(`تم تجهيز ${anchor.download} للتنزيل من المصنف الحالي بعد تطبيق التعديلات ودورة الحساب.`);
    } else {
      setNotice(`تم تجهيز ${anchor.download} للتنزيل، وتوجد تعديلات أحدث من هذه النسخة لم تُصدَّر بعد.`);
    }
    window.setTimeout(() => { URL.revokeObjectURL(url); downloadsRef.current.delete(url); }, 10_000);
  });

  const captureEditIntent = (event: KeyboardEvent<HTMLDivElement>) => {
    // Mark typed/pasted input before an asynchronous cell commit, so leaving the tab
    // cannot bypass the unsaved-work guard while a cell editor is still open.
    if (ready && !busyRef.current && !event.ctrlKey && !event.metaKey && !event.altKey
      && (event.key.length === 1 || event.key === 'Backspace' || event.key === 'Delete')) markDirty(true);
  };

  const calculationLabel = calculationStatus === 'calculating' ? 'حساب الدوال جارٍ…'
    : calculationStatus === 'stopped' ? 'توقّف الحساب؛ راجع المصنف'
      : calculationStatus === 'error' ? 'لم تكتمل دورة الحساب'
        : 'الحساب التلقائي مفعّل';
  const visibleWarnings = showAllWarnings ? warnings : warnings.slice(0, 10);
  const busy = operation !== null;

  return <section className="excel-workbook-page" aria-label="Local Excel workbook editor">
    <div className="excel-workbook-toolbar">
      <div><span className="excel-workbook-kicker"><WifiOff size={14} /> محرر محلي · Univer OSS</span><h2>Excel Editor</h2><p>مصنف متعدد الأوراق مع صيغ وتنسيقات وتراجع، واستيراد وتصدير XLSX.</p></div>
      <div className="excel-workbook-actions">
        <input ref={fileInputRef} type="file" className="excel-workbook-file-input" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" aria-label="استيراد مصنف Excel XLSX" onChange={openFile} disabled={!ready || busy} />
        <button type="button" className="btn" onClick={createWorkbook} disabled={!ready || busy}><Plus size={15} /> مصنف جديد</button>
        <button type="button" className="btn pri" onClick={() => fileInputRef.current?.click()} disabled={!ready || busy}><FileUp size={15} /> فتح XLSX</button>
        <button type="button" className="btn" onClick={recalculate} disabled={!ready || busy}><RotateCw size={15} /> إعادة الحساب</button>
        <button type="button" className="btn" onClick={exportWorkbook} disabled={!ready || busy}><Download size={15} /> تصدير XLSX</button>
      </div>
    </div>
    <p className="excel-workbook-local-notice">هذا المحرر يعمل في المتصفح ولا يرفع المصنف إلى خادم. دالة IMAGE معطّلة وتعيد #N/A لمنع تحميل روابط خارجية تلقائيًا؛ تبقى صيغتها محفوظة. لم يتحقق بعد معيار الثانية للمسار الكامل. التوافق مع كل ميزات Excel والماكرو غير مضمون.</p>
    <div className="excel-workbook-status" role="status">
      <span><FileSpreadsheet size={14} /> {workbookName} · {sheetCount} أوراق</span>
      <span className={dirty ? 'excel-workbook-unsaved' : ''}>{dirty ? <AlertTriangle size={13} /> : <Check size={13} />}{dirty ? 'تعديلات لم تُصدَّر' : 'لا توجد تعديلات معلّقة للتصدير'}</span>
      <span>{calculationStatus === 'calculating' && <Loader2 size={13} className="animate-spin" />}{calculationLabel}</span>
      {localOpenMs !== null && <span><Timer size={13} /> آخر فتح محلي حتى العرض: {localOpenMs.toFixed(1)} ms</span>}
    </div>
    {localOpenMs !== null && <p className="excel-workbook-timing-note">الزمن يبدأ بعد تحميل حزمة المحرر، ويشمل قراءة الملف وتحويله وتجهيز المصنف ودورة الحساب والعرض؛ لا يشمل شبكة أو رفع خادم.</p>}
    {formulaSummary && <p className="excel-workbook-formula-summary">سجل الدوال: {formulaSummary.supportedFunctionCount.toLocaleString()} · خلايا الصيغ: {formulaSummary.formulaCells.toLocaleString()} · دوال مستخدمة: {formulaSummary.functionsUsed.length} · دوال غير معروفة في السجل: {formulaSummary.unsupportedFunctions.length}. يُحدّث هذا التحليل عند الفتح وإعادة الحساب والتصدير؛ وجود الدالة في السجل ليس اختبار توافق كاملًا مع Excel.</p>}
    {error && <div className="excel-workbook-error" role="alert">{error}{!ready && <button type="button" className="btn sm" onClick={() => setInitializationVersion((value) => value + 1)}>إعادة تشغيل المحرر</button>}</div>}
    {notice && <p className="excel-workbook-notice" role="status">{notice}</p>}
    {warnings.length > 0 && <details className="excel-workbook-warnings" open><summary><AlertTriangle size={14} /> ملاحظات استيراد وتوافق ({warnings.length})</summary><ul>{visibleWarnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>{warnings.length > 10 && <button type="button" className="btn sm" onClick={() => setShowAllWarnings((value) => !value)}>{showAllWarnings ? 'عرض أقل' : 'عرض كل الملاحظات'}</button>}</details>}
    <div className="excel-workbook-host" aria-busy={busy}>
      {/* Univer 1.6.2's render engine observes its container with ResizeObserver. */}
      <div ref={containerRef} className="excel-workbook-canvas" dir="ltr" inert={busy} onKeyDownCapture={captureEditIntent} onPasteCapture={() => { if (ready && !busyRef.current) markDirty(true); }} />
      {busy && <div className="excel-workbook-overlay" role="status"><Loader2 size={22} className="animate-spin" /><span>{OPERATION_LABELS[operation]}</span></div>}
    </div>
  </section>;
}
