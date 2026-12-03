import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { createEmptyExcelWorkbook, importExcelWorkbook, exportExcelWorkbook } from '../src/utils/excelWorkbookAdapter.ts';

const namedBlob = (bytes, name) => Object.assign(new Blob([bytes]), { name });
const normalize = value => value instanceof Date ? { date: value.toISOString() } : value;
const results = [];

for (const date1904 of [false, true]) {
  const source = new ExcelJS.Workbook();
  source.properties.date1904 = date1904;
  const first = source.addWorksheet('Data and styles', { views: [{ state: 'frozen', xSplit: 2, ySplit: 3, zoomScale: 125, showGridLines: false }] });
  const second = source.addWorksheet('ثاني ورقة', { state: 'hidden' });
  source.addWorksheet('Blank sheet');
  source.addWorksheet('Very hidden', { state: 'veryHidden' });
  first.getCell('A1').value = 0;
  first.getCell('A2').value = false;
  first.getCell('A3').value = '';
  first.getCell('A4').value = null;
  first.getCell('A4').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFF0000' } };
  first.getCell('A5').value = '=SUM(A1:A2)'; // Plain text must never become a formula.
  first.getCell('A6').value = { error: '#VALUE!' };
  first.getCell('A7').value = '#VALUE!'; // An error-looking string stays a string.
  first.getCell('A8').value = '00000123';
  first.getCell('A9').value = 'عربي\nquoted, "value"';
  const instant = new Date('2026-12-03T12:34:56.000Z');
  first.getCell('C2').value = instant;
  first.getCell('C2').numFmt = 'yyyy-mm-dd hh:mm:ss';
  first.getCell('C3').value = 0.375;
  first.getCell('C3').numFmt = '0.00%';
  // Keep Excel's raw serials, including its compatibility-only serial 60.
  for (const [index, serial] of [0, 1, 59, 60, 61].entries()) {
    first.getCell(15 + index, 3).value = serial;
    first.getCell(15 + index, 3).numFmt = 'yyyy-mm-dd';
  }
  const formulaValues = [
    ['B1', { formula: 'SUM(A1,0)', result: 0 }],
    ['B2', { formula: 'FALSE()', result: false }],
    ['B3', { formula: '""', result: '' }],
    ['B4', { formula: '1/0', result: { error: '#DIV/0!' } }],
    ['B5', { formula: '1+2', result: 3 }],
    ['B6', { formula: 'SUM(A1:A2)' }],
    ['B7', { formula: '"#VALUE!"', result: '#VALUE!' }],
  ];
  for (const [address, value] of formulaValues) first.getCell(address).value = value;
  first.getCell('F10').value = { formula: 'A1+1', result: 1 };
  first.getCell('F11').value = { sharedFormula: 'F10', result: 1 };
  first.getCell('H3').value = 'Formatted';
  first.getCell('H3').style = {
    font: { name: 'Arial', size: 14, bold: true, italic: true, underline: 'double', strike: true, color: { argb: 'FF123456' }, vertAlign: 'superscript' },
    fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFABCDEF' } },
    border: { top: { style: 'double', color: { argb: 'FF112233' } }, bottom: { style: 'mediumDashed', color: { argb: 'FF445566' } }, left: { style: 'thin', color: { argb: 'FF778899' } }, right: { style: 'hair', color: { argb: 'FF990000' } } },
    alignment: { horizontal: 'center', vertical: 'middle', wrapText: true, shrinkToFit: true, textRotation: 30, readingOrder: 'rtl' },
    numFmt: '0.000',
  };
  first.getCell('H4').value = 'Gradient';
  first.getCell('H4').fill = { type: 'gradient', gradient: 'angle', degree: 45, stops: [{ position: 0, color: { argb: 'FFFF0000' } }, { position: 1, color: { argb: 'FF0000FF' } }] };
  first.getCell('H5').value = { richText: [{ text: 'Rich ', font: { bold: true } }, { text: 'text', font: { color: { argb: 'FF008800' } } }] };
  first.getCell('H6').value = { text: 'Example', hyperlink: 'https://example.com', tooltip: 'Link' };
  first.mergeCells('D4:F5'); first.getCell('D4').value = 'Merged';
  first.getRow(4).height = 28.5; first.getRow(4).hidden = true;
  first.getRow(10).font = { italic: true };
  first.getColumn(2).width = 18.5; first.getColumn(2).hidden = true;
  first.getColumn(8).width = 32;
  second.getCell('C7').value = 'Exact original position';
  second.getCell('D9').value = { formula: "'Data and styles'!B5+2", result: 5 };

  const sourceBytes = await source.xlsx.writeBuffer();
  const loadedSource = new ExcelJS.Workbook(); await loadedSource.xlsx.load(sourceBytes);
  const { snapshot, warnings } = await importExcelWorkbook(namedBlob(sourceBytes, 'roundtrip.xlsx'));
  assert.equal(snapshot.dateSystem, date1904 ? 'date1904' : 'date1900');
  assert.equal(snapshot.sheetOrder.length, 4);
  assert.equal(snapshot.sheets[snapshot.sheetOrder[1]].name, 'ثاني ورقة');
  const sheet = snapshot.sheets[snapshot.sheetOrder[0]];
  assert.equal(sheet.cellData[0][0].v, 0);
  assert.equal(sheet.cellData[1][0].v, 0); assert.equal(sheet.cellData[1][0].t, 3);
  assert.equal(sheet.cellData[2][0].v, '');
  assert.equal(sheet.cellData[3][0].v, null);
  assert.equal(sheet.cellData[4][0].f, undefined); assert.equal(sheet.cellData[4][0].t, 4);
  assert.equal(sheet.cellData[7][0].v, '00000123');
  assert.equal(sheet.cellData[0][1].f, '=SUM(A1,0)');
  assert.equal(sheet.cellData[0][1].v, 0);
  assert.equal(sheet.cellData[1][1].v, 0); assert.equal(sheet.cellData[1][1].t, 3);
  assert.equal(sheet.cellData[2][1].v, '');
  assert.equal(sheet.cellData[1][2].v, instant.getTime() / 86400000 + 25569 - (date1904 ? 1462 : 0));
  for (const [index, serial] of [0, 1, 59, 60, 61].entries()) assert.equal(sheet.cellData[14 + index][2].v, serial);
  assert.equal(snapshot.sheets[snapshot.sheetOrder[1]].cellData[6][2].v, 'Exact original position');
  assert.ok(warnings.some(warning => /VBA/.test(warning)));
  assert.ok(warnings.some(warning => /المتدرجة/.test(warning)));

  // JSON persistence is part of the contract: auxiliary source metadata must survive.
  const blob = await exportExcelWorkbook(JSON.parse(JSON.stringify(snapshot)));
  const actual = new ExcelJS.Workbook(); await actual.xlsx.load(Buffer.from(await blob.arrayBuffer()));
  assert.equal(actual.properties.date1904, date1904);
  assert.deepEqual(actual.worksheets.map(ws => [ws.name, ws.state]), loadedSource.worksheets.map(ws => [ws.name, ws.state]));
  const output = actual.worksheets[0], expected = loadedSource.worksheets[0];
  for (const address of ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'C2', 'C3', 'C15', 'C16', 'C17', 'C18', 'C19', 'D4', 'H3', 'H4', 'H5', 'H6']) assert.deepEqual(normalize(output.getCell(address).value), normalize(expected.getCell(address).value), address);
  for (const [address] of formulaValues) assert.deepEqual(normalize(output.getCell(address).value), normalize(expected.getCell(address).value), `formula ${address}`);
  assert.equal(output.getCell('F11').formula, expected.getCell('F11').formula);
  assert.equal(output.getCell('F11').result, expected.getCell('F11').result);
  assert.deepEqual(output.getCell('H3').style, expected.getCell('H3').style);
  assert.deepEqual(output.getCell('H4').style, expected.getCell('H4').style);
  assert.deepEqual(output.model.merges, expected.model.merges);
  assert.equal(output.getRow(4).height, expected.getRow(4).height);
  assert.equal(output.getRow(4).hidden, true);
  assert.equal(output.getColumn(2).hidden, true);
  assert.equal(output.getColumn(2).width, expected.getColumn(2).width);
  assert.equal(output.views[0].xSplit, 2); assert.equal(output.views[0].ySplit, 3);
  assert.equal(output.getCell('B1').result, 0); assert.equal(output.getCell('B2').result, false);
  // ExcelJS's XML reader drops an empty string cache; the adapter recovers it
  // from an explicitly present <v/>. Verify it survives a second import too.
  const reimported = await importExcelWorkbook(namedBlob(await blob.arrayBuffer(), 'exported.xlsx'));
  assert.equal(reimported.snapshot.sheets[reimported.snapshot.sheetOrder[0]].cellData[2][1].v, '');
  assert.equal(actual.worksheets[1].getCell('C7').value, 'Exact original position');

  // A real edit must win over the original source style and value metadata.
  const edited = JSON.parse(JSON.stringify(snapshot));
  const styleId = edited.sheets[edited.sheetOrder[0]].cellData[2][7].s;
  edited.styles[styleId] = { bl: 0, bg: { rgb: '#00FF00' }, n: { pattern: '0.00%' }, ht: 3, vt: 1 };
  edited.sheets[edited.sheetOrder[0]].cellData[5][0].v = 'Edited error-looking string';
  const editedBlob = await exportExcelWorkbook(edited);
  const editedWorkbook = new ExcelJS.Workbook(); await editedWorkbook.xlsx.load(Buffer.from(await editedBlob.arrayBuffer()));
  assert.equal(!!editedWorkbook.worksheets[0].getCell('H3').font.bold, false);
  assert.equal(editedWorkbook.worksheets[0].getCell('H3').fill.fgColor.argb, 'FF00FF00');
  assert.equal(editedWorkbook.worksheets[0].getCell('H3').alignment.horizontal, 'right');
  assert.equal(editedWorkbook.worksheets[0].getCell('A6').value, 'Edited error-looking string');
  results.push({ date1904, sheets: actual.worksheets.length, formula_false_zero_empty: true, raw_date_serials: true, styles: true, warnings: warnings.length });
}

const empty = createEmptyExcelWorkbook('New Workbook');
const emptyBlob = await exportExcelWorkbook(empty);
const emptyExcel = new ExcelJS.Workbook(); await emptyExcel.xlsx.load(Buffer.from(await emptyBlob.arrayBuffer()));
assert.equal(emptyExcel.worksheets.length, 1);

// OOXML merge followers can carry distinct perimeter styles. Do not replace
// them with the master style or duplicate the merged master value.
const mergeSource = new ExcelJS.Workbook(), mergeSheet = mergeSource.addWorksheet('Merged borders');
mergeSheet.mergeCells('A1:B2'); mergeSheet.getCell('A1').value = 'Merged';
mergeSheet.getCell('A1').style = { border: { top: { style: 'thin' }, left: { style: 'thin' } } };
mergeSheet.getCell('B2').style = { border: { bottom: { style: 'double', color: { argb: 'FF00AA00' } }, right: { style: 'medium', color: { argb: 'FF112233' } } } };
const mergedBytes = await mergeSource.xlsx.writeBuffer();
const mergeBefore = new ExcelJS.Workbook(); await mergeBefore.xlsx.load(mergedBytes);
const mergedImport = await importExcelWorkbook(namedBlob(mergedBytes, 'merged.xlsx'));
const mergedData = mergedImport.snapshot.sheets[mergedImport.snapshot.sheetOrder[0]].cellData;
assert.equal(mergedData[1][1].v, null, 'Merged follower stores its style without duplicating master text');
const mergedBlob = await exportExcelWorkbook(mergedImport.snapshot);
const mergedOutput = new ExcelJS.Workbook(); await mergedOutput.xlsx.load(Buffer.from(await mergedBlob.arrayBuffer()));
assert.deepEqual(mergedOutput.worksheets[0].getCell('B2').border, mergeBefore.worksheets[0].getCell('B2').border);
assert.deepEqual(mergedOutput.worksheets[0].model.merges, ['A1:B2']);

// Univer rich text lives in cell.p and may deliberately have no v, or an old
// v while editing. Always export the current rich-text body before source metadata.
const richSnapshot = createEmptyExcelWorkbook('Univer rich text');
const richSheet = richSnapshot.sheets[richSnapshot.sheetOrder[0]];
richSheet.cellData = { 0: {
  0: { v: 'stale value', p: { id: 'rich-A1', documentStyle: {}, body: {
    dataStream: 'Hello\rالعالم\r\n', textRuns: [{ st: 0, ed: 5, ts: { bl: 1, cl: { rgb: '#123456' } } }, { st: 6, ed: 12, ts: { it: 1 } }],
    paragraphs: [{ startIndex: 5 }, { startIndex: 12 }],
  } } },
  1: { p: { id: 'rich-B1', documentStyle: {}, body: { dataStream: '=SUM(A1)\r\n' } } },
  2: { p: { id: 'rich-C1', documentStyle: {}, body: { dataStream: 'Styled paragraph\r\n', paragraphs: [{ startIndex: 16, paragraphStyle: { namedStyleType: 1 } }] } } },
  3: { p: { id: 'rich-D1', documentStyle: {}, body: { dataStream: '\r\n' } } },
} };
const exportWarnings = [];
const richBlob = await exportExcelWorkbook(richSnapshot, warning => exportWarnings.push(warning));
const richOutput = new ExcelJS.Workbook(); await richOutput.xlsx.load(Buffer.from(await richBlob.arrayBuffer()));
assert.equal(richOutput.worksheets[0].getCell('A1').text, 'Hello\nالعالم');
assert.equal(richOutput.worksheets[0].getCell('A1').value.richText[0].font.bold, true);
assert.equal(richOutput.worksheets[0].getCell('A1').value.richText[0].font.color.argb, 'FF123456');
assert.equal(richOutput.worksheets[0].getCell('A1').value.richText.at(-1).font.italic, true);
assert.equal(richOutput.worksheets[0].getCell('B1').text, '=SUM(A1)'); assert.equal(richOutput.worksheets[0].getCell('B1').formula, undefined);
assert.equal(richOutput.worksheets[0].getCell('C1').text, 'Styled paragraph');
assert.equal(richOutput.worksheets[0].getCell('D1').text, '');
assert.ok(exportWarnings.some(warning => /النص الغني/.test(warning)), 'Unsupported paragraph markup must be reported');
assert.equal(exportWarnings.length, new Set(exportWarnings).size, 'Warnings are deduplicated per export');

// Retain the actual custom theme, not just theme indices which resolve to a
// different color when a new ExcelJS workbook silently uses its Office theme.
const themeSource = new ExcelJS.Workbook(), themeSheet = themeSource.addWorksheet('Custom theme');
themeSheet.getCell('A1').value = 'Accent 1'; themeSheet.getCell('A1').font = { color: { theme: 4 } };
const themeZip = await JSZip.loadAsync(await themeSource.xlsx.writeBuffer());
const originalTheme = await themeZip.file('xl/theme/theme1.xml').async('string');
const customTheme = originalTheme.replace(/(<a:accent1>\s*<a:srgbClr val=")[^"]+("\s*\/?>\s*<\/a:accent1>)/, '$1FF5511$2');
assert.notEqual(customTheme, originalTheme);
themeZip.file('xl/theme/theme1.xml', customTheme);
const customThemeBytes = await themeZip.generateAsync({ type: 'uint8array' });
const themed = await importExcelWorkbook(namedBlob(customThemeBytes, 'theme.xlsx'));
const themeBlob = await exportExcelWorkbook(JSON.parse(JSON.stringify(themed.snapshot)));
const outputThemeZip = await JSZip.loadAsync(await themeBlob.arrayBuffer());
assert.equal(await outputThemeZip.file('xl/theme/theme1.xml').async('string'), customTheme);
const unsafeTheme = JSON.parse(JSON.stringify(themed.snapshot));
unsafeTheme.custom.bostaExcelAdapter.themes.theme1 = '<!DOCTYPE theme [<!ENTITY x SYSTEM "file:///not-read">]><a:theme/>';
await assert.rejects(exportExcelWorkbook(unsafeTheme), /Theme/);
results.push({ mergedFollowerBorders: true, editedUniverRichText: true, customThemeRoundtrip: true, unsupportedRichTextWarnings: true });

await assert.rejects(importExcelWorkbook(namedBlob(new Uint8Array([1, 2]), 'legacy.xls')), /XLS/);
await assert.rejects(importExcelWorkbook(namedBlob(new Uint8Array([1, 2]), 'macros.xlsm')), /XLSM/);
await assert.rejects(importExcelWorkbook(namedBlob(new Uint8Array([1, 2]), 'broken.xlsx')), /تعذّر استيراد XLSX/);
await assert.rejects(importExcelWorkbook({ name: 'large.xlsx', size: 129 * 1024 * 1024, arrayBuffer() { throw new Error('Oversized input must be rejected before reading.'); } }), /128/);
console.log(JSON.stringify({ event: 'excel_workbook_roundtrip_passed', scope: 'small XLSX fixtures through ExcelJS load -> snapshot -> XLSX -> ExcelJS load, not browser rendering or performance', results }));
