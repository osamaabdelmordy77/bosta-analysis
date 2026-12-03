import assert from 'node:assert/strict';
import { CellValueType, DateSystem, LocaleType, ObjectMatrix } from '@univerjs/core';
import {
  ALL_IMPLEMENTED_FUNCTIONS, ALL_IMPLEMENTED_FUNCTIONS_SET, ArrayValueObject,
  BooleanValueObject, NullValueObject, NumberValueObject, RangeReferenceObject, StringValueObject,
} from '@univerjs/engine-formula';
import { analyzeExcelFormulas, registerExcelFunctions } from '../src/utils/excelFunctions.ts';

function recordingRegistrar() {
  const active = new Map(), calls = [], disposed = [];
  const options = { failOn: null, failDisposeOnce: null };
  const registrar = {
    registerFunction(name, func, description) {
      calls.push({ name, func, description });
      if (options.failOn === name) throw new Error(`registration failure: ${name}`);
      assert.equal(active.has(name), false, 'Registrar must not receive a duplicate');
      active.set(name, func);
      return { dispose() {
        disposed.push(name);
        if (options.failDisposeOnce === name) { options.failDisposeOnce = null; throw new Error(`cleanup failure: ${name}`); }
        active.delete(name);
      } };
    },
  };
  return { registrar, active, calls, disposed, options };
}
const twice = value => typeof value === 'number' ? value * 2 : null;
const first = recordingRegistrar();
const handle = registerExcelFunctions(first.registrar, [
  { name: 'bosta_double', calculate: twice, description: 'Double a numeric argument' },
  { name: 'bosta.shipment_count', calculate: () => 42 },
]);
assert.deepEqual(first.calls.map(({ name }) => name), ['BOSTA_DOUBLE', 'BOSTA.SHIPMENT_COUNT']);
assert.strictEqual(first.calls[0].func, twice, 'The actual IRegisterFunction callback is passed unchanged');
assert.equal(first.calls[0].description, 'Double a numeric argument');
assert.equal(first.active.get('BOSTA_DOUBLE')(7), 14);
assert.throws(() => registerExcelFunctions(first.registrar, [{ name: 'Bosta_Double', calculate: twice }]), /already registered/);
assert.equal(first.calls.length, 2, 'An active duplicate is rejected before touching the registrar');
handle.dispose(); handle.dispose();
assert.deepEqual(first.disposed, ['BOSTA.SHIPMENT_COUNT', 'BOSTA_DOUBLE'], 'Disposal is reverse order and idempotent');
assert.equal(first.active.size, 0);
registerExcelFunctions(first.registrar, [{ name: 'bosta_double', calculate: twice }]).dispose();
registerExcelFunctions(first.registrar, []).dispose();
const invalid = recordingRegistrar();
for (const name of ['', '1BAD', 'A1', 'XFD1048576', 'R1C1', 'R', 'BOSTA SCORE', '_xlfn.CUSTOM', '_xlws.CUSTOM', 'A..B', 'éxtra', 'A'.repeat(256)]) {
  assert.throws(() => registerExcelFunctions(invalid.registrar, [{ name, calculate: twice }]));
}
for (const name of ['sum', 'IF', 'Round', 'COUNTIF', 'VLOOKUP']) {
  assert.throws(() => registerExcelFunctions(invalid.registrar, [{ name, calculate: twice }]), /built-in/);
}
assert.throws(() => registerExcelFunctions(invalid.registrar, [
  { name: 'BOSTA_FIRST', calculate: twice }, { name: 'bosta_first', calculate: twice },
]), /already registered/);
assert.throws(() => registerExcelFunctions(invalid.registrar, [
  { name: 'BOSTA_VALID', calculate: twice }, { name: 'bad name', calculate: twice },
]));
assert.throws(() => registerExcelFunctions(invalid.registrar, [{ name: 'BOSTA_INVALID', calculate: 42 }]));
assert.throws(() => registerExcelFunctions(invalid.registrar, [{ name: 'BOSTA_INVALID', calculate: twice, description: 42 }]));
assert.equal(invalid.calls.length, 0, 'All validation finishes before registering the first member of a batch');
const rollback = recordingRegistrar();
rollback.options.failOn = 'BOSTA_THIRD';
assert.throws(() => registerExcelFunctions(rollback.registrar, [
  { name: 'BOSTA_FIRST', calculate: twice }, { name: 'BOSTA_SECOND', calculate: twice }, { name: 'BOSTA_THIRD', calculate: twice },
]), /registration failure/);
assert.deepEqual(rollback.disposed, ['BOSTA_SECOND', 'BOSTA_FIRST']);
assert.equal(rollback.active.size, 0);
rollback.options.failOn = null;
registerExcelFunctions(rollback.registrar, [{ name: 'BOSTA_FIRST', calculate: twice }, { name: 'BOSTA_THIRD', calculate: twice }]).dispose();
const cleanupFailure = recordingRegistrar();
cleanupFailure.options.failOn = 'BOSTA_THIRD';
cleanupFailure.options.failDisposeOnce = 'BOSTA_SECOND';
assert.throws(() => registerExcelFunctions(cleanupFailure.registrar, [
  { name: 'BOSTA_FIRST', calculate: twice }, { name: 'BOSTA_SECOND', calculate: twice }, { name: 'BOSTA_THIRD', calculate: twice },
]), error => error instanceof AggregateError && error.errors.length === 2);
assert.deepEqual(cleanupFailure.disposed, ['BOSTA_SECOND', 'BOSTA_FIRST'], 'A cleanup failure does not prevent cleanup of other functions');
assert.throws(() => registerExcelFunctions(cleanupFailure.registrar, [{ name: 'BOSTA_SECOND', calculate: twice }]), /already registered/, 'An uncertain failed cleanup retains its reservation');
const retryDisposal = recordingRegistrar();
const retryHandle = registerExcelFunctions(retryDisposal.registrar, [{ name: 'BOSTA_FIRST', calculate: twice }, { name: 'BOSTA_SECOND', calculate: twice }]);
retryDisposal.options.failDisposeOnce = 'BOSTA_SECOND';
assert.throws(() => retryHandle.dispose(), AggregateError);
assert.equal(retryDisposal.active.size, 1);
retryHandle.dispose(); retryHandle.dispose();
assert.equal(retryDisposal.active.size, 0);
assert.deepEqual(retryDisposal.disposed, ['BOSTA_SECOND', 'BOSTA_FIRST', 'BOSTA_SECOND'], 'Only a failed disposer is retried');
assert.throws(() => registerExcelFunctions(null, []), /registrar/);
assert.throws(() => registerExcelFunctions({ registerFunction() { return null; } }, [{ name: 'BOSTA_INVALID', calculate: twice }]), /disposer/);

// Exercise quoted strings, doubled quotes, quoted sheet names, structured
// references and Excel's compatibility prefixes without changing formula text.
const snapshot = {
  id: 'formula-tests', name: 'Formula tests', appVersion: '1.6.2', locale: LocaleType.EN_US,
  styles: {}, sheetOrder: ['first', 'second'], sheets: {
    first: { id: 'first', name: 'First', cellData: {
      0: {
        0: { f: '=sum (1,2)+IF(A1>0,ROUND(2.675,2),0)' },
        1: { f: '=IF(A1="SUM(FAKE())","COUNTIF(""a"",""b"")",SUM(1,2))' },
        2: { f: "='Bob''s SUM(UNKNOWN())'!A1+ROUND(2.4,0)" },
        3: { f: '=SUM(Table1[[#Data],[FAKE()]])+_xlfn._xlws.FILTER(A1:A3,A1:A3>0)' },
        4: { f: '=acme.score(1)+_xlfn.UNKNOWN(2)+_xlws._xlfn.ROUND(2.4,0)' },
        5: { v: '=DO_NOT_SCAN(1)', f: '' },
        6: { f: '=SUM(3)', si: 'shared-master' },
      },
      1: { 0: { si: 'shared-master', v: 3 }, 1: { f: '=1+2' }, 2: null },
    } },
    second: { id: 'second', name: 'Second', cellData: {
      0: { 0: { f: '=COUNTIF(A1:A4,">0")+NORM.S.DIST(0,TRUE())' }, 1: { v: 'ordinary text' } },
    } },
  },
};
const untouched = structuredClone(snapshot);
const known = new Set([...ALL_IMPLEMENTED_FUNCTIONS_SET].map(String));
const analysis = analyzeExcelFormulas(snapshot);
assert.equal(analysis.formulaCells, 9, 'Explicit formulas and shared-formula followers are counted once each');
assert.deepEqual(analysis.functionsUsed, ['ACME.SCORE', 'COUNTIF', 'FILTER', 'IF', 'NORM.S.DIST', 'ROUND', 'SUM', 'TRUE', 'UNKNOWN']);
assert.deepEqual(analysis.unsupportedFunctions, analysis.functionsUsed.filter(name => !known.has(name)));
assert.equal(analysis.supportedFunctionCount, known.size);
const withExtra = analyzeExcelFormulas(snapshot, ['acme.score', 'ACME.SCORE', 'sum', 'BOSTA_DOUBLE']);
assert.equal(withExtra.supportedFunctionCount, known.size + 2, 'Extra names extend the actual installed catalog without double counting');
assert.ok(!withExtra.unsupportedFunctions.includes('ACME.SCORE'));
assert.ok(withExtra.unsupportedFunctions.includes('UNKNOWN'));
assert.deepEqual(snapshot, untouched, 'Analysis never rewrites formulas, prefixes or snapshot data');
assert.deepEqual(analyzeExcelFormulas({ ...snapshot, sheets: {} }).functionsUsed, []);
assert.throws(() => analyzeExcelFormulas(snapshot, ['bad name']));
assert.throws(() => analyzeExcelFormulas(null));

// These call the installed engine's real classes and ValueObjects, not a local
// formula reimplementation. Expected values are explicit, limited fixtures.
const constructors = new Map(ALL_IMPLEMENTED_FUNCTIONS.map(([Ctor, name]) => [String(name), Ctor]));
function valueObject(value, dateSystem) {
  if (Array.isArray(value)) return ArrayValueObject.createByArray(value).withDateSystem(dateSystem);
  if (value === null) return NullValueObject.create();
  if (typeof value === 'number') return new NumberValueObject(value, dateSystem);
  if (typeof value === 'boolean') return BooleanValueObject.create(value);
  return new StringValueObject(value, dateSystem);
}
function rangeObject(values, dateSystem) {
  const matrix = new ObjectMatrix();
  const columnCount = Math.max(...values.map(row => row.length));
  values.forEach((row, rowId) => row.forEach((value, columnId) => matrix.setValue(rowId, columnId, {
    v: value, t: typeof value === 'number' ? CellValueType.NUMBER : typeof value === 'boolean' ? CellValueType.BOOLEAN : CellValueType.STRING,
  })));
  const reference = new RangeReferenceObject({ startRow: 0, startColumn: 0, endRow: values.length - 1, endColumn: columnCount - 1 });
  reference.setDefaultUnitId('fixture'); reference.setDefaultSheetId('sheet');
  reference.setUnitData({ fixture: { sheet: { cellData: matrix, rowCount: values.length, columnCount, rowData: {}, columnData: {} } } });
  return reference.withDateSystem(dateSystem);
}
function unwrap(value) {
  if (value.isNull?.()) return null;
  if (value.isArray?.()) return value.getArrayValue().map(row => row.map(cell => cell == null ? null : unwrap(cell)));
  return value.getValue();
}
const fixtures = [
  { name: 'SUM', args: [1, 2, 3], expected: 6 },
  { name: 'SUM', args: [[[1, 2], [3, 4]]], expected: 10 },
  { name: 'SUM', args: [-5, 2], expected: -3 },
  { name: 'IF', args: [true, 'yes', 'no'], expected: 'yes' },
  { name: 'IF', args: [false, 'yes', 'no'], expected: 'no' },
  { name: 'ROUND', args: [2.675, 2], expected: 2.68 },
  { name: 'ROUND', args: [-1.25, 1], expected: -1.3 },
  { name: 'COUNTIF', args: [[[1], [2], [3]], '>=2'], expected: 2, referenceArgs: [0] },
  { name: 'COUNTIF', args: [[['A'], ['b'], ['a']], 'a'], expected: 2, referenceArgs: [0] },
  { name: 'COUNTIF', args: [[['abc'], ['abb'], ['a?'], ['ab']], 'ab?'], expected: 2, referenceArgs: [0] },
  { name: 'VLOOKUP', args: ['B', [['A', 10], ['B', 20]], 2, false], expected: 20 },
  { name: 'VLOOKUP', args: ['missing', [['A', 10], ['B', 20]], 2, false], expected: '#N/A', error: true },
  { name: 'MATCH', args: ['b', [['a'], ['b'], ['c']], 0], expected: 2 },
  { name: 'XLOOKUP', args: ['B', [['A'], ['B']], [[10], [20]]], expected: 20 },
  { name: 'DATE', args: [2024, 1, 1], expected: 45292 },
  { name: 'DATE', args: [1900, 3, 1], expected: 61 },
  { name: 'DATE', args: [1900, 2, 29], expected: 60 },
  { name: 'DATE', args: [1904, 1, 1], expected: 0, dateSystem: DateSystem.Date1904 },
  { name: 'YEAR', args: [45292], expected: 2024 },
  { name: 'MONTH', args: [45292], expected: 1 },
  { name: 'DAY', args: [45292], expected: 1 },
  { name: 'LEFT', args: ['Bosta', 3], expected: 'Bos' },
  { name: 'RIGHT', args: ['Bosta', 3], expected: 'sta' },
  { name: 'LEN', args: ['بوسطة'], expected: 5 },
  { name: 'TRIM', args: ['  Cairo   Hub  '], expected: 'Cairo Hub' },
  { name: 'TEXT', args: [1234.5, '0.00'], expected: '1234.50' },
];
for (const fixture of fixtures) {
  const Ctor = constructors.get(fixture.name);
  assert.ok(Ctor, `${fixture.name} must be present in ALL_IMPLEMENTED_FUNCTIONS`);
  const calculation = new Ctor(fixture.name);
  const dateSystem = fixture.dateSystem ?? DateSystem.Date1900;
  calculation.setLocale(LocaleType.EN_US);
  calculation.setDateSystem(dateSystem);
  const args = fixture.args.map((value, index) => fixture.referenceArgs?.includes(index) ? rangeObject(value, dateSystem) : valueObject(value, dateSystem));
  const result = calculation.calculate(...args);
  // Some actual engine executors box a scalar result as a 1x1 ArrayValueObject.
  // Read that computed cell; do not recompute the function in the test harness.
  const cellResult = result?.isArray?.() && result.getRowCount() === 1 && result.getColumnCount() === 1 ? result.get(0, 0) : result;
  assert.equal(cellResult?.isError?.() ?? false, fixture.error ?? false, `${fixture.name} error status: ${JSON.stringify(fixture.args)}`);
  assert.deepEqual(unwrap(cellResult), fixture.expected, `${fixture.name}: ${JSON.stringify(fixture.args)}`);
  calculation.dispose();
  for (const argument of args) if (argument.isReferenceObject()) argument.dispose();
}
console.log(`Excel formulas passed: disposable extension registry/rollback/collisions, immutable formula scanner, ${known.size} names in the installed engine catalog, and ${fixtures.length} explicit headless engine fixtures across ${new Set(fixtures.map(({ name }) => name)).size} functions. This does not certify all functions or Excel compatibility.`);
