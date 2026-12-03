import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import type { BorderStyleTypes, ICellData, IDocumentData, IStyleData, IWorkbookData, IWorksheetData } from '@univerjs/core';

// Univer 1.6.2 model enums. Keep the adapter independent of the editor runtime.
const STRING = 1, NUMBER = 2, BOOLEAN = 3, FORCE_STRING = 4;
const DATE_1900 = 'date1900' as NonNullable<IWorkbookData['dateSystem']>;
const DATE_1904 = 'date1904' as NonNullable<IWorkbookData['dateSystem']>;
const DAY_MS = 86_400_000;
const META = 'bostaExcelAdapter';
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MAX_INPUT_BYTES = 128 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 512 * 1024 * 1024;
const BORDER_NAMES = ['', 'thin', 'hair', 'dotted', 'dashed', 'dashDot', 'dashDotDot', 'double', 'medium', 'mediumDashed', 'mediumDashDot', 'mediumDashDotDot', 'slantDashDot', 'thick'] as const;
const ERROR_VALUES = new Set(['#N/A', '#REF!', '#NAME?', '#DIV/0!', '#NULL!', '#VALUE!', '#NUM!']);
type SourceStyle = Partial<ExcelJS.Style>;
type StyledRow = ExcelJS.Row & { style: SourceStyle };
type WarningSink = (message: string) => void;
interface WorkbookMetadata { styles: Record<string, SourceStyle>; themes?: Record<string, string> }
interface CellMetadata {
  error?: string;
  formula?: string;
  richText?: ExcelJS.RichText[];
  hyperlink?: ExcelJS.CellHyperlinkValue;
  importedValue?: string | number | boolean | null;
}

function id(prefix: string): string {
  return `${prefix}-${globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`}`;
}
function clone<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }
function fingerprint(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(fingerprint).join(',')}]`;
  return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${fingerprint(item)}`).join(',')}}`;
}
function toSerial(value: Date, date1904: boolean): number {
  return value.getTime() / DAY_MS + 25569 - (date1904 ? 1462 : 0);
}
function toPixels(width: number): number { return Math.max(0, width * 7 + 5); }
function fromPixels(width: number): number { return Math.max(0, (width - 5) / 7); }

function preservedThemes(value: unknown): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('بيانات Theme في المصنف غير صالحة.');
  const entries = Object.entries(value);
  if (entries.length > 10) throw new Error('عدد ملفات Theme يتجاوز الحد المدعوم.');
  let totalLength = 0;
  const themes: Record<string, string> = {};
  for (const [name, xml] of entries) {
    // ExcelJS 4.4.0 preserves these inert XML strings in Workbook.model.themes.
    // Restrict names and reject DTD/entity declarations before retaining them in a snapshot.
    if (!/^[A-Za-z0-9]+$/.test(name) || typeof xml !== 'string' || xml.length > 1024 * 1024
      || /<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml) || !/<(?:[A-Za-z_][\w.-]*:)?theme(?:\s|>)/.test(xml)) throw new Error('ملف Theme غير صالح أو يتجاوز الحدود الآمنة.');
    totalLength += xml.length;
    if (totalLength > 4 * 1024 * 1024) throw new Error('إجمالي ملفات Theme يتجاوز الحد المدعوم.');
    themes[name] = xml;
  }
  return entries.length ? themes : undefined;
}

function xmlAttribute(tag: string, attribute: string): string | undefined {
  return new RegExp(`(?:^|\\s)${attribute}\\s*=\\s*(["'])(.*?)\\1`).exec(tag)?.[2];
}

async function recoverEmptyFormulaResults(zip: JSZip, pending: Map<number, Map<string, ICellData>>): Promise<void> {
  if (!pending.size) return;
  const workbookXml = await zip.file('xl/workbook.xml')?.async('string');
  const relsXml = await zip.file('xl/_rels/workbook.xml.rels')?.async('string');
  if (!workbookXml || !relsXml) throw new Error('ملف XLSX تالف: علاقات أوراق العمل غير مكتملة.');
  const relationships = new Map<string, string>();
  for (const match of relsXml.matchAll(/<Relationship\b([^>]*?)\/?\s*>/g)) {
    const relId = xmlAttribute(match[1], 'Id'), target = xmlAttribute(match[1], 'Target');
    if (relId && target) relationships.set(relId, new URL(target, 'https://xlsx.invalid/xl/workbook.xml').pathname.slice(1));
  }
  for (const match of workbookXml.matchAll(/<sheet\b([^>]*?)\/?\s*>/g)) {
    const sheetId = Number(xmlAttribute(match[1], 'sheetId'));
    const targets = pending.get(sheetId);
    if (!targets) continue;
    const relId = xmlAttribute(match[1], 'r:id'), target = relId && relationships.get(relId);
    if (!target) throw new Error('ملف XLSX تالف: مسار ورقة العمل مفقود.');
    const xml = await zip.file(target)?.async('string');
    if (xml === undefined) throw new Error('ملف XLSX تالف: بيانات ورقة العمل مفقودة.');
    // ExcelJS 4.4.0 discards <v/> for formula cells with t="str". Recover only
    // explicitly present empty caches, never invent results for uncalculated formulas.
    for (const cell of xml.matchAll(/<c\b([^>]*\bt\s*=\s*["']str["'][^>]*)>([\s\S]*?)<\/c>/g)) {
      const address = xmlAttribute(cell[1], 'r'), data = address && targets.get(address);
      if (!data || !/<f(?:\s|>)/.test(cell[2])) continue;
      if (/<v(?:\s[^>]*)?\s*\/>/.test(cell[2]) || /<v(?:\s[^>]*)?\s*><\/v>/.test(cell[2])) { data.v = ''; data.t = STRING; }
    }
  }
}

function importColor(color: Partial<ExcelJS.Color> | undefined, warn: WarningSink): { rgb: string } | undefined {
  if (!color) return undefined;
  if (color.argb) {
    const hex = color.argb.replace(/^#/, '');
    if (hex.length === 8 && hex.slice(0, 2).toUpperCase() !== 'FF') warn('بعض الألوان الشفافة تُعرض كلون صلب؛ يحتفظ التصدير بالنمط الأصلي عندما لا يتغير.');
    return { rgb: `#${hex.slice(-6)}` };
  }
  if (color.theme !== undefined) {
    warn('ألوان Theme تعتمد على لوحة Office الافتراضية للعرض؛ يحتفظ التصدير باللون الأصلي عندما لا يتغير النمط.');
    const palette = ['FFFFFF', '000000', 'EEECE1', '1F497D', '4F81BD', 'C0504D', '9BBB59', '8064A2', '4BACC6', 'F79646', '0000FF', '800080'];
    let rgb = palette[color.theme] ?? '000000';
    const tint = (color as Partial<ExcelJS.Color> & { tint?: number }).tint;
    if (tint) rgb = rgb.match(/../g)!.map(hex => {
      const channel = parseInt(hex, 16);
      return Math.round(Math.max(0, Math.min(255, tint < 0 ? channel * (1 + tint) : channel + (255 - channel) * tint))).toString(16).padStart(2, '0');
    }).join('');
    return { rgb: `#${rgb}` };
  }
  warn('بعض الألوان المفهرسة القديمة لا يمكن عرضها بدقة؛ النمط الأصلي محفوظ للتصدير ما دام لم يتغير.');
  return undefined;
}
function exportColor(color: IStyleData['cl']): Partial<ExcelJS.Color> | undefined {
  if (!color?.rgb) return undefined;
  const hex = color.rgb.replace(/^#/, '');
  if (/^[\da-f]{6}$/i.test(hex)) return { argb: `FF${hex.toUpperCase()}` };
  if (/^[\da-f]{8}$/i.test(hex)) return { argb: hex.toUpperCase() };
  const rgb = color.rgb.match(/^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/);
  return rgb ? { argb: `FF${rgb.slice(1).map(x => Math.min(255, +x).toString(16).padStart(2, '0')).join('').toUpperCase()}` } : undefined;
}

function importStyle(source: SourceStyle, warn: WarningSink): IStyleData {
  const style: IStyleData = {};
  const font = source.font;
  if (font) {
    if (font.name !== undefined) style.ff = font.name;
    if (font.size !== undefined) style.fs = font.size;
    if (font.bold !== undefined) style.bl = font.bold ? 1 : 0;
    if (font.italic !== undefined) style.it = font.italic ? 1 : 0;
    if (font.strike !== undefined) style.st = { s: font.strike ? 1 : 0 };
    if (font.underline !== undefined) style.ul = { s: font.underline && font.underline !== 'none' ? 1 : 0, t: font.underline === 'double' ? 10 : font.underline === 'singleAccounting' ? 18 : font.underline === 'doubleAccounting' ? 19 : 12 };
    if (font.vertAlign) style.va = font.vertAlign === 'superscript' ? 3 : 2;
    const color = importColor(font.color, warn);
    if (color) style.cl = color;
  }
  if (source.numFmt !== undefined) style.n = { pattern: source.numFmt };
  const fill = source.fill;
  if (fill?.type === 'pattern') {
    if (fill.pattern === 'solid') style.bg = importColor(fill.fgColor, warn);
    else if (fill.pattern !== 'none') warn('التعبئات المزخرفة تُحفظ للتصدير إذا لم يتغير النمط، لكن عرضها في المحرر ليس مطابقًا لـExcel.');
  } else if (fill) warn('التعبئات المتدرجة تُحفظ للتصدير إذا لم يتغير النمط؛ عرضها غير مضمون.');
  if (source.border) {
    const borders: NonNullable<IStyleData['bd']> = {};
    for (const [sourceKey, targetKey] of [['top', 't'], ['right', 'r'], ['bottom', 'b'], ['left', 'l']] as const) {
      const border = source.border[sourceKey];
      if (border?.style) borders[targetKey] = { s: Math.max(0, BORDER_NAMES.indexOf(border.style)) as BorderStyleTypes, cl: importColor(border.color, warn) ?? { rgb: '#000000' } };
    }
    const diagonal = source.border.diagonal;
    if (diagonal?.style) {
      const value = { s: Math.max(0, BORDER_NAMES.indexOf(diagonal.style)) as BorderStyleTypes, cl: importColor(diagonal.color, warn) ?? { rgb: '#000000' } };
      if (diagonal.down) borders.tl_br = value;
      if (diagonal.up) borders.bl_tr = value;
    }
    if (Object.keys(borders).length) style.bd = borders;
  }
  const alignment = source.alignment;
  if (alignment) {
    const horizontal = { left: 1, center: 2, right: 3, justify: 4, distributed: 6, centerContinuous: 2, fill: 1 } as const;
    if (alignment.horizontal) style.ht = horizontal[alignment.horizontal];
    if (alignment.vertical) style.vt = alignment.vertical === 'top' ? 1 : alignment.vertical === 'middle' ? 2 : 3;
    if (alignment.wrapText !== undefined) style.tb = alignment.wrapText ? 3 : 1;
    if (alignment.shrinkToFit !== undefined) style.stf = alignment.shrinkToFit ? 1 : 0;
    if (alignment.textRotation !== undefined) style.tr = { a: alignment.textRotation === 'vertical' ? 0 : alignment.textRotation, v: alignment.textRotation === 'vertical' ? 1 : 0 };
    if (alignment.readingOrder) style.td = alignment.readingOrder === 'rtl' ? 2 : 1;
    if (alignment.indent) warn('إزاحة النص وبعض محاذاة Excel المتقدمة محفوظة للتصدير للنمط غير المعدّل، وقد يختلف عرضها.');
    if (alignment.horizontal === 'fill' || alignment.horizontal === 'centerContinuous' || alignment.vertical === 'distributed' || alignment.vertical === 'justify') warn('بعض خيارات محاذاة Excel لها تقريب بصري في المحرر.');
  }
  return style;
}

function exportStyle(style: IStyleData): SourceStyle {
  const result: SourceStyle = {}, font: Partial<ExcelJS.Font> = {};
  if (style.ff !== undefined && style.ff !== null) font.name = style.ff;
  if (style.fs !== undefined) font.size = style.fs;
  if (style.bl !== undefined) font.bold = style.bl === 1;
  if (style.it !== undefined) font.italic = style.it === 1;
  if (style.st) font.strike = style.st.s === 1;
  if (style.ul) font.underline = style.ul.s !== 1 ? false : style.ul.t === 10 ? 'double' : style.ul.t === 18 ? 'singleAccounting' : style.ul.t === 19 ? 'doubleAccounting' : 'single';
  if (style.va === 3 || style.va === 2) font.vertAlign = style.va === 3 ? 'superscript' : 'subscript';
  const color = exportColor(style.cl); if (color) font.color = color;
  if (Object.keys(font).length) result.font = font;
  if (style.n?.pattern !== undefined) result.numFmt = style.n.pattern;
  const background = exportColor(style.bg);
  if (background) result.fill = { type: 'pattern', pattern: 'solid', fgColor: background };
  if (style.bd) {
    const borders: Partial<ExcelJS.Borders> = {};
    for (const [sourceKey, targetKey] of [['t', 'top'], ['r', 'right'], ['b', 'bottom'], ['l', 'left']] as const) {
      const border = style.bd[sourceKey], borderName = border && BORDER_NAMES[border.s];
      if (borderName) borders[targetKey] = { style: borderName, color: exportColor(border!.cl) };
    }
    const diagonal = style.bd.tl_br || style.bd.bl_tr;
    if (diagonal && BORDER_NAMES[diagonal.s]) borders.diagonal = { style: BORDER_NAMES[diagonal.s] as ExcelJS.BorderStyle, color: exportColor(diagonal.cl), down: !!style.bd.tl_br, up: !!style.bd.bl_tr };
    if (Object.keys(borders).length) result.border = borders;
  }
  const alignment: Partial<ExcelJS.Alignment> = {};
  if (style.ht) alignment.horizontal = ({ 1: 'left', 2: 'center', 3: 'right', 4: 'justify', 5: 'justify', 6: 'distributed' } as const)[style.ht as 1];
  if (style.vt) alignment.vertical = ({ 1: 'top', 2: 'middle', 3: 'bottom' } as const)[style.vt as 1];
  if (style.tb) alignment.wrapText = style.tb === 3;
  if (style.stf !== undefined) alignment.shrinkToFit = style.stf === 1;
  if (style.tr) alignment.textRotation = style.tr.v === 1 ? 'vertical' : style.tr.a;
  if (style.td) alignment.readingOrder = style.td === 2 ? 'rtl' : 'ltr';
  if (Object.keys(alignment).length) result.alignment = alignment;
  return result;
}

function exportRichText(documentData: IDocumentData, warn: WarningSink): ExcelJS.RichText[] {
  const body = documentData.body;
  if (!body || typeof body.dataStream !== 'string') throw new Error('تعذّر تصدير خلية نص غني دون محتوى نصي صالح.');
  const stream = body.dataStream.endsWith('\r\n') ? body.dataStream.slice(0, -2) : body.dataStream;
  const plainText = (text: string) => text.replace(/[\u0000-\u0008\u000e-\u001f]/g, '').replace(/\r\n|\r|\v|\f/g, '\n');
  const warning = () => warn('النص الغني المكتوب داخل المحرر يُصدَّر مع النص والخطوط الأساسية؛ بعض تنسيقات الفقرات والروابط والعناصر المضمّنة لا يقابلها تنسيق خلية Excel.');
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(stream)
    || Object.entries(body).some(([key, value]) => !['dataStream', 'textRuns', 'paragraphs'].includes(key) && value != null && (!Array.isArray(value) || value.length))
    || body.paragraphs?.some(paragraph => Object.keys(paragraph).some(key => !['startIndex', 'paragraphId'].includes(key)))) warning();
  const defaultStyle = (documentData.documentStyle as { textStyle?: IStyleData } | undefined)?.textStyle ?? {};
  const fontFor = (style: IStyleData) => {
    if (Object.keys(style).some(key => !['ff', 'fs', 'bl', 'it', 'st', 'ul', 'va', 'cl'].includes(key)) || (style.cl && !style.cl.rgb)) warning();
    return exportStyle(style).font;
  };
  const defaultFont = fontFor(defaultStyle);
  const runs = [...(body.textRuns ?? [])];
  if (runs.length > 10_000) { warning(); return [{ text: plainText(stream), ...(defaultFont ? { font: defaultFont } : {}) }]; }
  runs.sort((a, b) => a.st - b.st || a.ed - b.ed);
  const richText: ExcelJS.RichText[] = [];
  const append = (start: number, end: number, font = defaultFont) => {
    const text = plainText(stream.slice(start, end));
    if (text.length) richText.push({ text, ...(font && Object.keys(font).length ? { font } : {}) });
  };
  let cursor = 0;
  for (const run of runs) {
    if (!Number.isInteger(run.st) || !Number.isInteger(run.ed) || run.ed < run.st) { warning(); continue; }
    const start = Math.max(cursor, Math.max(0, run.st)), end = Math.min(stream.length, run.ed);
    if (run.st < cursor) warning();
    if (end <= start) continue;
    if (start > cursor) append(cursor, start);
    append(start, end, { ...defaultFont, ...fontFor(run.ts ?? {}) });
    cursor = end;
  }
  if (cursor < stream.length) append(cursor, stream.length);
  return richText.length ? richText : [{ text: '' }];
}

function sheetTemplate(sheetId: string, name: string): IWorksheetData {
  return {
    id: sheetId, name, tabColor: '', hidden: 0,
    freeze: { xSplit: 0, ySplit: 0, startRow: -1, startColumn: -1 },
    rowCount: 1000, columnCount: 26, zoomRatio: 1, scrollTop: 0, scrollLeft: 0,
    defaultColumnWidth: 73, defaultRowHeight: 20, mergeData: [], cellData: {}, rowData: {}, columnData: {},
    rowHeader: { width: 46 }, columnHeader: { height: 20 }, showGridlines: 1, rightToLeft: 0,
  };
}

export function createEmptyExcelWorkbook(name = 'Workbook'): IWorkbookData {
  const sheetId = id('sheet');
  return { id: id('workbook'), name, appVersion: '1.6.2', locale: 'enUS' as IWorkbookData['locale'], dateSystem: DATE_1900, styles: {}, sheetOrder: [sheetId], sheets: { [sheetId]: sheetTemplate(sheetId, 'Sheet1') } };
}

function importValue(value: ExcelJS.CellValue, date1904: boolean, target: ICellData, meta: CellMetadata): void {
  if (value === undefined) return;
  if (value === null) { target.v = null; return; }
  if (value instanceof Date) { target.v = toSerial(value, date1904); target.t = NUMBER; return; }
  if (typeof value === 'number') { target.v = value; target.t = NUMBER; return; }
  if (typeof value === 'boolean') { target.v = value ? 1 : 0; target.t = BOOLEAN; return; }
  if (typeof value === 'string') { target.v = value; target.t = value.startsWith('=') ? FORCE_STRING : STRING; return; }
  if ('error' in value) { target.v = value.error; target.t = STRING; meta.error = value.error; return; }
  if ('richText' in value) { target.v = value.richText.map(part => part.text).join(''); target.t = STRING; meta.richText = clone(value.richText); return; }
  if ('hyperlink' in value) { target.v = value.text; target.t = STRING; meta.hyperlink = clone(value); }
}

export async function importExcelWorkbook(file: Blob & { name?: string }): Promise<{ snapshot: IWorkbookData; warnings: string[] }> {
  const name = file.name || 'Workbook.xlsx';
  if (/\.xls$/i.test(name)) throw new Error('صيغة XLS القديمة غير مدعومة في محرر Excel؛ احفظ الملف بصيغة XLSX أولًا.');
  if (!/\.xlsx$/i.test(name)) throw new Error('محرر Excel يقبل ملفات XLSX فقط؛ لا يقبل XLSM أو VBA أو CSV في هذا المسار.');
  if (file.size > MAX_INPUT_BYTES) throw new Error('حجم XLSX يتجاوز حد الاستيراد المحلي (128 MiB).');
  const warnings = new Set<string>();
  const warn: WarningSink = message => { warnings.add(message); };
  warn('التحويل تأسيسي وليس تطابقًا كاملًا مع Excel: لا تُضمن VBA أو الرسوم أو Pivot أو الجداول المتقدمة أو التنسيق الشرطي والتحقق من البيانات والتعليقات والأسماء المعرّفة والروابط الخارجية. احتفظ بالملف الأصلي.');
  warn('عرض الأعمدة يحوّل وحدات Excel إلى بكسل تقريبية؛ يُستعاد العرض الأصلي عند التصدير إذا لم يتغير.');
  const workbook = new ExcelJS.Workbook();
  let zip: JSZip;
  try {
    const bytes = await file.arrayBuffer();
    zip = await JSZip.loadAsync(bytes);
    const entries = Object.values(zip.files);
    if (entries.length > 10_000) throw new Error('عدد أجزاء XLSX يتجاوز الحد المدعوم.');
    let expandedBytes = 0;
    for (const entry of entries) {
      // JSZip's loaded central-directory metadata is checked before ExcelJS
      // inflates XML parts. A malformed archive is rejected by the ZIP reader.
      const length = (entry as JSZip.JSZipObject & { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0;
      expandedBytes += length;
      if (length > 256 * 1024 * 1024 || expandedBytes > MAX_EXPANDED_BYTES) throw new Error('حجم البيانات بعد فك XLSX يتجاوز الحد المدعوم (512 MiB).');
    }
    if (!zip.file('xl/workbook.xml')) throw new Error('أجزاء مصنف Excel الأساسية مفقودة.');
    if (entries.some(entry => /(?:charts|pivotTables|pivotCache|vbaProject|externalLinks|drawings|comments|tables)\//i.test(entry.name) || /vbaProject\.bin$/i.test(entry.name))) warn('رُصدت أجزاء Excel متقدمة داخل الملف؛ قد لا تنتقل الرسوم وPivot وVBA والروابط والتعليقات والجداول إلى النسخة المصدرة.');
    await workbook.xlsx.load(bytes as unknown as Parameters<ExcelJS.Workbook['xlsx']['load']>[0]);
  } catch (error) {
    throw new Error(`تعذّر استيراد XLSX: ${error instanceof Error ? error.message : 'ملف تالف أو غير مدعوم.'}`);
  }
  const date1904 = !!workbook.properties.date1904;
  const snapshot = createEmptyExcelWorkbook(name.replace(/\.xlsx$/i, ''));
  snapshot.sheetOrder = []; snapshot.sheets = {}; snapshot.dateSystem = date1904 ? DATE_1904 : DATE_1900;
  const metadata: WorkbookMetadata = { styles: {}, themes: preservedThemes(workbook.model.themes) };
  snapshot.custom = { [META]: metadata };
  const styleIds = new Map<string, string>();
  const styleObjects = new WeakMap<SourceStyle, string | undefined>();
  const pendingEmptyFormulaResults = new Map<number, Map<string, ICellData>>();
  const registerStyle = (source: SourceStyle | undefined): string | undefined => {
    if (!source) return undefined;
    if (styleObjects.has(source)) return styleObjects.get(source);
    if (!Object.keys(source).length) { styleObjects.set(source, undefined); return undefined; }
    const mapped = importStyle(source, warn), key = fingerprint(mapped);
    // Preserve original OOXML-supported style fields that have no editor equivalent
    // only for styles which remain unchanged. This is a foundation, not a full OOXML converter.
    const sourceKey = `${key}\n${fingerprint(source)}`;
    let styleId = styleIds.get(sourceKey);
    if (!styleId) { styleId = `xlsx-style-${styleIds.size}`; styleIds.set(sourceKey, styleId); snapshot.styles[styleId] = mapped; metadata.styles[styleId] = clone(source); }
    styleObjects.set(source, styleId);
    return styleId;
  };
  workbook.eachSheet(worksheet => {
    const sheetId = `xlsx-sheet-${worksheet.id}`, sheet = sheetTemplate(sheetId, worksheet.name);
    sheet.rowCount = Math.max(1000, worksheet.rowCount); sheet.columnCount = Math.max(26, worksheet.columnCount);
    sheet.hidden = worksheet.state === 'veryHidden' ? 2 : worksheet.state === 'hidden' ? 1 : 0;
    sheet.defaultRowHeight = (worksheet.properties.defaultRowHeight ?? 15) * 4 / 3;
    if (worksheet.properties.defaultColWidth !== undefined) sheet.defaultColumnWidth = toPixels(worksheet.properties.defaultColWidth);
    sheet.tabColor = importColor(worksheet.properties.tabColor, warn)?.rgb ?? '';
    const view = worksheet.views?.[0];
    if (view) {
      sheet.showGridlines = view.showGridLines === false ? 0 : 1;
      sheet.rightToLeft = view.rightToLeft ? 1 : 0;
      sheet.zoomRatio = (view.zoomScale ?? 100) / 100;
      if (view.state === 'frozen') sheet.freeze = { xSplit: view.xSplit ?? 0, ySplit: view.ySplit ?? 0, startColumn: (view.xSplit ?? 0) ? view.xSplit! : -1, startRow: (view.ySplit ?? 0) ? view.ySplit! : -1 };
    }
    worksheet.columns?.forEach((column, index) => {
      const data: NonNullable<IWorksheetData['columnData'][number]> = {};
      if (column.width !== undefined) { data.w = toPixels(column.width); data.custom = { [META]: { width: column.width, pixels: data.w } }; }
      if (column.hidden) data.hd = 1;
      const style = registerStyle(column.style); if (style) data.s = style;
      if (Object.keys(data).length) sheet.columnData[index] = data;
    });
    worksheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
      const rowData: NonNullable<IWorksheetData['rowData'][number]> = {};
      if (row.height !== undefined) rowData.h = row.height * 4 / 3;
      if (row.hidden) rowData.hd = 1;
      const rowStyle = registerStyle((row as StyledRow).style); if (rowStyle) rowData.s = rowStyle;
      if (Object.keys(rowData).length) sheet.rowData[rowNumber - 1] = rowData;
      row.eachCell({ includeEmpty: true }, (cell, columnNumber) => {
        const mergedFollower = cell.isMerged && cell.master.address !== cell.address;
        const target: ICellData = {}, meta: CellMetadata = {};
        const styleId = registerStyle(cell.style); if (styleId) target.s = styleId;
        // A merged follower can have its own perimeter borders. Preserve that
        // style, but never copy the master value or formula into each follower.
        const value = mergedFollower ? null : cell.value;
        if (value && typeof value === 'object' && !(value instanceof Date) && ('formula' in value || 'sharedFormula' in value)) {
          const formula = cell.formula;
          if (formula) target.f = formula.startsWith('=') ? formula : `=${formula}`;
          // ExcelJS 4.4.0's cell.value getter drops falsy cached results in its
          // copy. The dedicated result getter retains 0, false and ''.
          importValue(cell.result, date1904, target, meta);
          if (cell.result === undefined) {
            let pending = pendingEmptyFormulaResults.get(worksheet.id);
            if (!pending) { pending = new Map(); pendingEmptyFormulaResults.set(worksheet.id, pending); }
            pending.set(cell.address, target);
          }
          if ('sharedFormula' in value) warn('الصيغ المشتركة تحولت إلى صيغ مستقلة مع الحفاظ على مراجع كل خلية ونتيجتها المخزنة.');
        } else importValue(value, date1904, target, meta);
        if (value instanceof Date && !cell.numFmt) { target.s = registerStyle({ ...cell.style, numFmt: 'yyyy-mm-dd hh:mm:ss' }); }
        if (meta.richText) warn('النص الغني داخل الخلية يُعرض كنص عادي؛ تُستعاد تفاصيله عند التصدير إذا لم يتغير المحتوى.');
        if (meta.hyperlink) warn('روابط الخلايا تُعرض كنص؛ الرابط الأصلي محفوظ للتصدير إذا لم يتغير المحتوى.');
        if (Object.keys(meta).length) { meta.importedValue = target.v as CellMetadata['importedValue']; meta.formula = target.f || undefined; target.custom = { [META]: meta }; }
        if (value === null && !styleId) return;
        (sheet.cellData[rowNumber - 1] ??= {})[columnNumber - 1] = target;
      });
    });
    for (const merge of worksheet.model.merges ?? []) {
      const match = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/i.exec(merge);
      if (!match) { warn('تعذّر تحويل بعض نطاقات الدمج غير القياسية.'); continue; }
      const columnIndex = (letters: string) => [...letters.toUpperCase()].reduce((result, letter) => result * 26 + letter.charCodeAt(0) - 64, 0) - 1;
      sheet.mergeData.push({ startRow: +match[2] - 1, startColumn: columnIndex(match[1]), endRow: +match[4] - 1, endColumn: columnIndex(match[3]) });
    }
    snapshot.sheetOrder.push(sheetId); snapshot.sheets[sheetId] = sheet;
  });
  await recoverEmptyFormulaResults(zip, pendingEmptyFormulaResults);
  if (!snapshot.sheetOrder.length) throw new Error('الملف لا يحتوي أوراق عمل قابلة للتحرير.');
  return { snapshot, warnings: [...warnings] };
}

export async function exportExcelWorkbook(snapshot: IWorkbookData, onWarning?: WarningSink): Promise<Blob> {
  const workbook = new ExcelJS.Workbook();
  const metadata = snapshot.custom?.[META] as WorkbookMetadata | undefined;
  const themes = preservedThemes(metadata?.themes);
  if (themes) {
    const model = workbook.model;
    model.themes = themes as unknown as ExcelJS.WorkbookModel['themes'];
    workbook.model = model;
  }
  const warnings = new Set<string>();
  const warn: WarningSink = message => { if (!warnings.has(message)) { warnings.add(message); onWarning?.(message); } };
  workbook.properties.date1904 = snapshot.dateSystem === DATE_1904;
  workbook.calcProperties.fullCalcOnLoad = true;
  const getStyle = (value: ICellData['s']): SourceStyle => {
    const style = typeof value === 'string' ? snapshot.styles[value] : value;
    if (!style) return {};
    if (typeof value === 'string' && metadata?.styles[value]) {
      const original = metadata.styles[value];
      if (fingerprint(importStyle(original, () => {})) === fingerprint(style)) return clone(original);
    }
    return exportStyle(style);
  };
  for (const sheetId of snapshot.sheetOrder) {
    const source = snapshot.sheets[sheetId];
    if (!source) throw new Error(`ورقة العمل ${sheetId} مفقودة من بيانات المصنف.`);
    const worksheet = workbook.addWorksheet(source.name || sheetId, { state: source.hidden === 2 ? 'veryHidden' : source.hidden === 1 ? 'hidden' : 'visible' });
    if (source.defaultRowHeight !== undefined) worksheet.properties.defaultRowHeight = source.defaultRowHeight * 3 / 4;
    if (source.defaultColumnWidth !== undefined) worksheet.properties.defaultColWidth = fromPixels(source.defaultColumnWidth);
    if (source.tabColor) worksheet.properties.tabColor = exportColor({ rgb: source.tabColor }) ?? {};
    const freeze = source.freeze;
    worksheet.views = [{ state: freeze && (freeze.xSplit || freeze.ySplit) ? 'frozen' : 'normal', xSplit: freeze?.xSplit ?? 0, ySplit: freeze?.ySplit ?? 0, zoomScale: (source.zoomRatio ?? 1) * 100, showGridLines: source.showGridlines !== 0, rightToLeft: source.rightToLeft === 1 }];
    for (const [index, data] of Object.entries(source.columnData ?? {})) {
      if (!data) continue;
      const column = worksheet.getColumn(+index + 1);
      const original = data.custom?.[META] as { width?: number; pixels?: number } | undefined;
      if (data.w !== undefined) column.width = original && original.pixels === data.w && original.width !== undefined ? original.width : fromPixels(data.w);
      if (data.hd !== undefined) column.hidden = data.hd === 1;
      if (data.s) column.style = getStyle(data.s);
    }
    for (const [index, data] of Object.entries(source.rowData ?? {})) {
      if (!data) continue;
      const row = worksheet.getRow(+index + 1);
      if (data.h !== undefined) row.height = data.h * 3 / 4;
      if (data.hd !== undefined) row.hidden = data.hd === 1;
      if (data.s) (row as StyledRow).style = getStyle(data.s);
    }
    for (const [rowIndex, row] of Object.entries(source.cellData ?? {})) {
      if (!row) continue;
      for (const [columnIndex, data] of Object.entries(row as Record<number, ICellData | null | undefined>)) {
        if (!data) continue;
        const cell = worksheet.getCell(+rowIndex + 1, +columnIndex + 1);
        const meta = data.custom?.[META] as CellMetadata | undefined;
        let value: ExcelJS.CellValue = data.v == null ? (data.v === null ? null : undefined) : data.t === BOOLEAN ? !!data.v : data.v;
        if (meta?.error && meta.importedValue === data.v && meta.formula === (data.f || undefined) && data.t !== FORCE_STRING && ERROR_VALUES.has(meta.error)) value = { error: meta.error as ExcelJS.CellErrorValue['error'] };
        if (data.f) {
          const formula: ExcelJS.CellFormulaValue = { formula: data.f.startsWith('=') ? data.f.slice(1) : data.f };
          if (value !== undefined && value !== null) formula.result = value as NonNullable<ExcelJS.CellFormulaValue['result']>;
          cell.value = formula;
        } else if (data.p) cell.value = { richText: exportRichText(data.p, warn) };
        else if (meta?.richText && meta.importedValue === data.v) cell.value = { richText: clone(meta.richText) };
        else if (meta?.hyperlink && meta.importedValue === data.v) cell.value = clone(meta.hyperlink);
        else cell.value = value === undefined ? null : value;
        if (data.s) cell.style = getStyle(data.s);
      }
    }
    for (const merge of source.mergeData ?? []) worksheet.mergeCellsWithoutStyle(merge.startRow + 1, merge.startColumn + 1, merge.endRow + 1, merge.endColumn + 1);
  }
  if (!workbook.worksheets.length) throw new Error('لا يمكن تصدير مصنف دون أوراق عمل.');
  const bytes = await workbook.xlsx.writeBuffer();
  return new Blob([new Uint8Array(bytes).buffer], { type: XLSX_TYPE });
}
