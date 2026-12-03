import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import ExcelJS from 'exceljs';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { BridgeFileReader } from '../src/utils/bridgeFile.ts';

// A temporary harness exposes the facade only in this test, never in the app.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const localRoot = path.join(root, 'backend', '.local');
await mkdir(localRoot, { recursive: true });
const fixtureDir = await mkdtemp(path.join(localRoot, 'excel-ui-'));
let server, browser, page;
const errors = [], externalRequests = [], results = [];
const screenshot = path.join(localRoot, 'excel-editor-verification.png');
try {
  await writeFile(path.join(fixtureDir, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="./main.tsx"></script></body></html>');
  await writeFile(path.join(fixtureDir, 'main.tsx'), `
import React from 'react';
import { createRoot } from 'react-dom/client';
import ExcelWorkbookPage from '/src/pages/ExcelWorkbookPage';
import { BridgeSheetPage } from '/src/pages/BridgeSheetPage';
import { DocSelectionManagerService, DocSelectionRenderService, DocSkeletonManagerService, IRenderManagerService } from '@univerjs/preset-sheets-core';
import '/src/index.css';
const extensions = [{ name: 'BOSTA_DOUBLE', calculate: value => Number(value) * 2 }];
const mode = new URLSearchParams(location.search).get('mode');
createRoot(document.getElementById('root')!).render(<React.StrictMode><main style={{padding: 16}}>{mode === 'bridge' ? <BridgeSheetPage onDirtyChange={dirty => { window.__bridgeDirty = dirty; }} /> : <ExcelWorkbookPage functionExtensions={extensions} onReady={api => { window.__testExcelApi = api; }} />}</main></React.StrictMode>);
window.__testCellEditorState = () => {
  const api = window.__testExcelApi;
  if (!api) return null;
  const unitId = '__INTERNAL_EDITOR__DOCS_NORMAL';
  const render = api._injector.get(IRenderManagerService).getRenderUnitById(unitId);
  if (!render) return null;
  const selection = render.with(DocSelectionRenderService);
  return {
    focused: document.activeElement?.id === '__editor_' + unitId,
    editing: api.getActiveWorkbook()?.isCellEditing(),
    skeleton: !!render.with(DocSkeletonManagerService).getSkeleton(),
    activeRange: selection._getActiveRange(),
    pointerActive: selection.isOnPointerEvent,
    ranges: api._injector.get(DocSelectionManagerService).getTextRanges({ unitId, subUnitId: unitId }),
    body: api.getDocument(unitId)?.getBody().dataStream,
  };
};
`);
  const source = new ExcelJS.Workbook();
  const data = source.addWorksheet('Data');
  const lookup = source.addWorksheet('Lookups');
  data.getCell('A1').value = 10; data.getCell('A2').value = 5;
  data.getCell('A1').font = { name: 'Arial', bold: true, color: { argb: 'FF123456' } };
  data.getCell('A1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFABCDEF' } };
  data.getCell('A1').numFmt = '0.00';
  data.getCell('B1').value = { formula: 'SUM(A1:A2)', result: 15 };
  data.getCell('B2').value = { formula: 'IF(A1>0,"ok","no")', result: 'ok' };
  data.getCell('B3').value = { formula: "'Lookups'!B2+1", result: 8 };
  data.getCell('C1').value = { formula: 'BOSTA_DOUBLE(A1)', result: 20 };
  data.getCell('D1').value = 0; data.getCell('D2').value = false; data.getCell('D3').value = '0000123';
  data.getCell('D4').value = 'private-sentinel';
  data.getCell('E4').value = { formula: 'IMAGE("https://bosta-test.invalid/formula-probe/"&D4)' };
  data.getCell('E5').value = { formula: 'HYPERLINK("https://bosta-test.invalid/formula-probe/"&D4,"Link")' };
  data.mergeCells('F5:G5'); data.getCell('F5').value = 'Merged';
  data.getColumn(1).width = 18; data.getRow(5).height = 29;
  lookup.getCell('B2').value = 7;
  const input = path.join(fixtureDir, 'browser-roundtrip.xlsx');
  await source.xlsx.writeFile(input);
  const csvRows = [Array.from({ length: 211 }, (_, i) => i === 0 ? 'Tracking Number' : i === 1 ? 'Delivery State' : i === 2 ? 'Current Hub' : `Column ${i + 1}`)];
  for (let i = 0; i < 240; i++) csvRows.push(Array.from({ length: 211 }, (_, c) => c === 0 ? `tracking-${i}` : c === 1 ? i % 2 ? 'Delivered' : 'Pending' : c === 2 ? `Hub ${i % 4}` : c === 210 ? `last-${i}` : 'value'));
  const csv = path.join(fixtureDir, 'browser-bridge.csv');
  await writeFile(csv, csvRows.map(row => row.join(',')).join('\r\n'));
  const report = new ExcelJS.Workbook(); report.addWorksheet('Report').addRows(csvRows);
  const reportPath = path.join(fixtureDir, 'browser-bridge.xlsx'); await report.xlsx.writeFile(reportPath);
  server = await createServer({ root, server: { host: '127.0.0.1', port: 0, strictPort: false, open: false, hmr: false }, logLevel: 'error' });
  await server.listen();
  const port = server.httpServer.address().port;
  const route = path.relative(root, fixtureDir).replaceAll('\\', '/');
  const executablePath = process.env.CHROME_PATH || ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(existsSync);
  browser = await chromium.launch({ executablePath, headless: true, timeout: 20_000 });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 }, acceptDownloads: true });
  await context.route('**/formula-probe/**', route => route.abort());
  page = await context.newPage(); page.setDefaultTimeout(45_000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (/^https?:/.test(request.url()) && new URL(request.url()).hostname !== '127.0.0.1') externalRequests.push(request.url()); });
  page.on('dialog', dialog => dialog.accept());
  console.log('Starting real Chromium editor integration…');
  await page.goto(`http://127.0.0.1:${port}/${route}/index.html`, { timeout: 120_000 });
  await page.waitForFunction(() => !!window.__testExcelApi, undefined, { timeout: 120_000 });
  const upload = page.getByLabel('استيراد مصنف Excel XLSX');
  await upload.setInputFiles(input);
  await page.waitForFunction(() => window.__testExcelApi?.getActiveWorkbook()?.getName() === 'browser-roundtrip');
  await page.waitForFunction(() => {
    const sheet = window.__testExcelApi?.getActiveWorkbook()?.getSheetByName('Data');
    return sheet?.getRange('B1').getValue() === 15 && sheet.getRange('C1').getValue() === 20;
  });
  await page.waitForFunction(() => document.querySelector('.excel-workbook-host')?.getAttribute('aria-busy') === 'false');
  const before = await page.evaluate(() => {
    const book = window.__testExcelApi.getActiveWorkbook(), sheet = book.getSheetByName('Data');
    return { sheets: book.getNumSheets(), b1: sheet.getRange('B1').getValue(), b2: sheet.getRange('B2').getValue(), b3: sheet.getRange('B3').getValue(), c1: sheet.getRange('C1').getValue(), d1: sheet.getRange('D1').getValue(), d2: sheet.getRange('D2').getValue(), d3: sheet.getRange('D3').getValue() };
  });
  assert.deepEqual(before, { sheets: 2, b1: 15, b2: 'ok', b3: 8, c1: 20, d1: 0, d2: 0, d3: '0000123' });
  assert.equal(await page.evaluate(() => window.__testExcelApi.getActiveWorkbook().getSheetByName('Data').getRange('E4').getValue()), '#N/A');
  // Click the rendered cell before typing. The facade's startEditing() alone
  // does not establish the pointer/selection context of a user interaction.
  const cellPoint = await page.evaluate(() => {
    const cell = window.__testExcelApi.getActiveWorkbook().getSheetByName('Data').getRange('A1').getCellRect();
    const canvas = [...document.querySelectorAll('.excel-workbook-canvas canvas')]
      .map(element => element.getBoundingClientRect()).sort((a, b) => b.width * b.height - a.width * a.height)[0];
    if (!canvas) throw new Error('The workbook canvas did not render');
    return { x: canvas.left + cell.x + cell.width / 2, y: canvas.top + cell.y + cell.height / 2 };
  });
  await page.mouse.dblclick(cellPoint.x, cellPoint.y);
  await page.waitForFunction(() => {
    const state = window.__testCellEditorState();
    return state?.focused && state.editing && state.skeleton && !state.pointerActive && state.activeRange;
  }, undefined, { timeout: 10_000 });
  await page.keyboard.press('Control+A');
  await page.waitForFunction(() => {
    const state = window.__testCellEditorState();
    return state?.activeRange?.startOffset === 0 && state.activeRange.endOffset === 2;
  }, undefined, { timeout: 10_000 });
  await page.keyboard.type('12');
  // Observe the real pending editor model before asking the app to commit it.
  await page.waitForFunction(() => window.__testExcelApi.getDocument('__INTERNAL_EDITOR__DOCS_NORMAL')?.getBody().dataStream === '12\r\n', undefined, { timeout: 5_000 });
  assert.equal(await page.evaluate(() => window.__testExcelApi.getActiveWorkbook().isCellEditing()), true);
  console.log('Pending editor value verified:', await page.evaluate(() => window.__testCellEditorState().body));
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'تصدير XLSX', exact: true }).click();
  const download = await downloadPromise;
  const exportedPath = path.join(fixtureDir, 'exported.xlsx'); await download.saveAs(exportedPath);
  const exported = new ExcelJS.Workbook(); await exported.xlsx.readFile(exportedPath);
  const edited = exported.getWorksheet('Data');
  assert.equal(edited.getCell('A1').value, 12, 'Export must commit the open cell editor');
  assert.equal(edited.getCell('B1').formula, 'SUM(A1:A2)'); assert.equal(edited.getCell('B1').result, 17);
  assert.equal(edited.getCell('C1').formula, 'BOSTA_DOUBLE(A1)'); assert.equal(edited.getCell('C1').result, 24);
  assert.equal(edited.getCell('B2').result, 'ok'); assert.equal(edited.getCell('B3').result, 8);
  assert.equal(edited.getCell('E4').formula, 'IMAGE("https://bosta-test.invalid/formula-probe/"&D4)');
  assert.equal(edited.getCell('D1').value, 0); assert.equal(edited.getCell('D2').value, false); assert.equal(edited.getCell('D3').value, '0000123');
  assert.equal(edited.getCell('A1').font.bold, true); assert.equal(edited.getCell('A1').font.color.argb, 'FF123456');
  assert.equal(edited.getCell('A1').fill.fgColor.argb, 'FFABCDEF'); assert.equal(edited.getCell('A1').numFmt, '0.00');
  assert.deepEqual(edited.model.merges, ['F5:G5']); assert.equal(exported.worksheets.length, 2);
  await page.screenshot({ path: screenshot, fullPage: true });
  results.push({ editor: 'real keyboard edit + export/reopen', formulaResults: [17, 24, 8], multisheetStylesTypesMerges: true });
  console.log('Excel keyboard, formulas, custom extension and XLSX roundtrip passed. Testing Bridge worker/grid…');
  await page.goto(`http://127.0.0.1:${port}/${route}/index.html?mode=bridge`);
  await page.getByLabel('اختر ملف بريدج أو CSV أو Excel').setInputFiles(csv);
  await page.getByRole('textbox', { name: 'A2', exact: true }).waitFor();
  await page.getByRole('textbox', { name: 'A2', exact: true }).fill('edited-tracking');
  assert.equal(await page.evaluate(() => window.__bridgeDirty), true, 'Navigation guard is notified before an asynchronous edit commit');
  await page.getByRole('button', { name: 'التالية', exact: true }).click();
  await page.getByRole('textbox', { name: 'A102', exact: true }).waitFor();
  await page.getByRole('button', { name: 'السابقة', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('input[aria-label="A2"]')?.value === 'edited-tracking');
  await page.getByRole('textbox', { name: 'B2', exact: true }).fill('Delivered');
  await page.getByLabel('الانتقال إلى عمود').selectOption('210');
  await page.getByRole('textbox', { name: 'HC2', exact: true }).fill('last-edited');
  await page.getByRole('button', { name: 'إضافة فلتر', exact: true }).click();
  await page.getByLabel('عمود الفلتر', { exact: true }).selectOption('1');
  await page.getByLabel('قيم فلتر Delivery State', { exact: true }).selectOption(['Pending']);
  await page.getByRole('button', { name: 'تطبيق الفلاتر', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.bridge-sheet-footer')?.textContent?.includes('من 119 مطابق'));
  const bridgeDownloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'حفظ نسخة .bri', exact: true }).click();
  const bridgeDownload = await bridgeDownloadPromise;
  await page.waitForFunction(() => window.__bridgeDirty === false);
  const bridgePath = path.join(fixtureDir, 'edited.bri'); await bridgeDownload.saveAs(bridgePath);
  const bridgeBlob = new Blob([await readFile(bridgePath)]);
  const reader = await BridgeFileReader.open(bridgeBlob);
  const firstPage = await reader.query([], 0, 2);
  assert.equal(firstPage.rows[0][0], 'edited-tracking'); assert.equal(firstPage.rows[0][1], 'Delivered'); assert.equal(firstPage.rows[0][210], 'last-edited');
  assert.equal(firstPage.total, 240); assert.equal(reader.headers.length, 211);
  await page.getByLabel('اختر ملف بريدج أو CSV أو Excel').setInputFiles({ name: 'broken.bri', mimeType: 'application/octet-stream', buffer: Buffer.from('bad') });
  await page.getByRole('alert').waitFor();
  assert.equal(await page.locator('.bridge-sheet-grid-wrap').isVisible(), true, 'A rejected replacement keeps the previous session visible');
  assert.equal(await page.getByRole('button', { name: 'حفظ نسخة .bri', exact: true }).isEnabled(), true);
  await page.getByLabel('اختر ملف بريدج أو CSV أو Excel').setInputFiles(reportPath);
  await page.waitForFunction(() => document.querySelector('input[aria-label="A2"]')?.value === 'tracking-0');
  await page.getByLabel('الانتقال إلى عمود').selectOption('210');
  assert.equal(await page.getByRole('textbox', { name: 'HC2', exact: true }).inputValue(), 'last-0');
  assert.deepEqual(errors, [], 'No uncaught browser errors');
  assert.deepEqual(externalRequests, [], 'Editor test must not send workbook data to external services');
  results.push({ bridge: 'CSV/XLSX worker, immediate navigation, live index update, last column, full export and rejected replacement recovery', rows: 240, columns: 211, filteredRows: 119 });
  console.log(JSON.stringify({ passed: true, results, uncaughtErrors: errors, externalRequests, screenshot, scope: 'Small real-browser correctness fixtures, not the 20k × 211 performance acceptance test.' }, null, 2));
} catch (error) {
  if (page) console.error('Cell editor diagnostics:', await page.evaluate(() => window.__testCellEditorState?.()).catch(() => null));
  if (page) { await page.screenshot({ path: screenshot, fullPage: true }).catch(() => {}); console.error('Browser state:', (await page.locator('body').innerText().catch(() => '')).slice(0, 7000)); }
  console.error('Browser errors:', errors); throw error;
} finally {
  await browser?.close(); await server?.close(); await rm(fixtureDir, { recursive: true, force: true });
}
