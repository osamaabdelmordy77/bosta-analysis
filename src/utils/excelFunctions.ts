import type { IWorkbookData } from '@univerjs/core';
import { ALL_IMPLEMENTED_FUNCTIONS_SET, type IRegisterFunction } from '@univerjs/engine-formula';

export interface ExcelFunctionExtension {
  name: string;
  calculate: IRegisterFunction;
  description?: string;
}

interface FunctionRegistrar {
  registerFunction(name: string, func: IRegisterFunction, description?: string): { dispose(): void };
}
interface Registration { name: string; handle: { dispose(): void }; disposed: boolean }

// Copy the installed engine's actual catalog rather than maintaining an Excel list.
const builtinNames = new Set<string>([...ALL_IMPLEMENTED_FUNCTIONS_SET].map(name => String(name).toUpperCase()));
const registrations = new WeakMap<object, Map<string, symbol>>();
const NAME_PATTERN = /^[A-Z_][A-Z0-9_]*(?:\.[A-Z_][A-Z0-9_]*)*$/;
const COMPATIBILITY_PREFIX = /^(?:_XLFN|_XLWS)\./;

function canonicalIdentifier(name: string): string {
  if (typeof name !== 'string' || !name.length || name.length > 255) throw new Error('Excel function names must contain 1–255 characters.');
  const canonical = name.toUpperCase();
  if (!NAME_PATTERN.test(canonical)) throw new Error(`Invalid Excel function name: ${name}`);
  if (COMPATIBILITY_PREFIX.test(canonical)) throw new Error('Excel compatibility prefixes are reserved, not extension names.');
  return canonical;
}

function resemblesReference(name: string): boolean {
  if (/^(?:R|C|RC|R[1-9][0-9]*C[1-9][0-9]*)$/.test(name)) return true;
  const match = /^([A-Z]{1,3})([1-9][0-9]{0,6})$/.exec(name);
  if (!match) return false;
  let column = 0;
  for (const character of match[1]) column = column * 26 + character.charCodeAt(0) - 64;
  return column <= 16_384 && Number(match[2]) <= 1_048_576;
}

/**
 * Register synchronous Univer extensions as a disposable batch. Validation is
 * completed before the first call, and successful registrations roll back in
 * reverse order if a later registration fails. A registrar must return a usable
 * disposer or throw without leaving its own unreported registration behind.
 */
export function registerExcelFunctions(registrar: FunctionRegistrar, extensions: ExcelFunctionExtension[]): { dispose(): void } {
  if (!registrar || typeof registrar.registerFunction !== 'function') throw new Error('A Univer function registrar is required.');
  if (!Array.isArray(extensions)) throw new Error('Excel function extensions must be an array.');
  const pending = new Set<string>();
  const existing = registrations.get(registrar);
  const normalized = extensions.map(extension => {
    if (!extension || typeof extension !== 'object') throw new Error('Invalid Excel function extension.');
    const name = canonicalIdentifier(extension.name);
    if (builtinNames.has(name)) throw new Error(`Cannot replace the built-in Excel function ${name}.`);
    if (resemblesReference(name)) throw new Error(`Excel function name resembles a cell reference: ${name}`);
    if (pending.has(name) || existing?.has(name)) throw new Error(`Excel function ${name} is already registered.`);
    if (typeof extension.calculate !== 'function') throw new Error(`Excel function ${name} requires a calculate callback.`);
    if (extension.description !== undefined && typeof extension.description !== 'string') throw new Error(`Invalid description for Excel function ${name}.`);
    pending.add(name);
    return { name, calculate: extension.calculate, description: extension.description };
  });
  if (!normalized.length) return { dispose() {} };
  const slots = existing ?? new Map<string, symbol>();
  const owner = Symbol('excel-function-batch');
  registrations.set(registrar, slots);
  // Reserve the whole batch first, including against re-entrant registrations.
  for (const extension of normalized) slots.set(extension.name, owner);
  const handles: Registration[] = [];
  const release = (name: string) => {
    if (slots.get(name) === owner) slots.delete(name);
    if (!slots.size && registrations.get(registrar) === slots) registrations.delete(registrar);
  };
  const cleanUp = (): unknown[] => {
    const errors: unknown[] = [];
    for (let i = handles.length - 1; i >= 0; i--) {
      const registration = handles[i];
      if (registration.disposed) continue;
      try {
        registration.handle.dispose();
        registration.disposed = true;
        release(registration.name);
      } catch (error) {
        // Keep the reservation if cleanup failed: its engine state is unknown.
        errors.push(error);
      }
    }
    return errors;
  };
  try {
    for (const extension of normalized) {
      const handle = registrar.registerFunction(extension.name, extension.calculate, extension.description);
      if (!handle || typeof handle.dispose !== 'function') throw new Error(`Registrar returned no disposer for ${extension.name}.`);
      handles.push({ name: extension.name, handle, disposed: false });
    }
  } catch (error) {
    const cleanupErrors = cleanUp();
    const stillActive = new Set(handles.filter(registration => !registration.disposed).map(registration => registration.name));
    for (const extension of normalized) if (!stillActive.has(extension.name)) release(extension.name);
    if (cleanupErrors.length) throw new AggregateError([error, ...cleanupErrors], 'Excel function registration failed and rollback reported cleanup errors.', { cause: error });
    throw error;
  }
  return {
    dispose() {
      const errors = cleanUp();
      if (errors.length) throw new AggregateError(errors, 'Could not dispose all Excel function extensions.');
    },
  };
}

function canonicalFormulaFunction(name: string): string {
  let result = name.toUpperCase();
  while (COMPATIBILITY_PREFIX.test(result)) result = result.replace(COMPATIBILITY_PREFIX, '');
  return result;
}

function identifierStart(character: string): boolean { return /[A-Za-z_\\]/.test(character); }
function identifierPart(character: string): boolean { return /[A-Za-z0-9_.\\]/.test(character); }

/** Lexical catalog inspection only; this does not evaluate or rewrite formulas. */
function collectFunctionNames(formula: string, result: Set<string>): void {
  for (let i = 0; i < formula.length;) {
    const character = formula[i];
    if (character === '"' || character === "'") {
      const quote = character;
      i++;
      while (i < formula.length) {
        if (formula[i] !== quote) { i++; continue; }
        if (formula[i + 1] === quote) { i += 2; continue; }
        i++;
        break;
      }
      continue;
    }
    if (character === '[') {
      // Ignore structured-reference headings and external-workbook qualifiers.
      let depth = 1;
      for (i++; i < formula.length && depth > 0; i++) {
        if (formula[i] === '[') depth++;
        else if (formula[i] === ']') depth--;
      }
      continue;
    }
    if (!identifierStart(character)) { i++; continue; }
    const first = i++;
    while (i < formula.length && identifierPart(formula[i])) i++;
    const token = formula.slice(first, i);
    let next = i;
    while (next < formula.length && /\s/.test(formula[next])) next++;
    if (formula[next] === '(') result.add(canonicalFormulaFunction(token));
  }
}

export function analyzeExcelFormulas(snapshot: IWorkbookData, extraFunctionNames: string[] = []): {
  formulaCells: number;
  functionsUsed: string[];
  unsupportedFunctions: string[];
  supportedFunctionCount: number;
} {
  if (!snapshot || typeof snapshot.sheets !== 'object' || snapshot.sheets === null) throw new Error('A Univer workbook snapshot is required.');
  if (!Array.isArray(extraFunctionNames)) throw new Error('Additional function names must be an array.');
  const supported = new Set(builtinNames);
  for (const name of extraFunctionNames) supported.add(canonicalIdentifier(name));
  const used = new Set<string>();
  let formulaCells = 0;
  for (const sheet of Object.values(snapshot.sheets)) {
    if (!sheet || !sheet.cellData || typeof sheet.cellData !== 'object') continue;
    for (const row of Object.values(sheet.cellData)) {
      if (!row || typeof row !== 'object') continue;
      for (const cell of Object.values(row)) {
        if (!cell || typeof cell !== 'object') continue;
        const data = cell as { f?: unknown; si?: unknown };
        const formula = typeof data.f === 'string' && data.f.length ? data.f : null;
        const sharedFormula = typeof data.si === 'string' && data.si.length > 0;
        if (!formula && !sharedFormula) continue;
        formulaCells++;
        if (formula) collectFunctionNames(formula, used);
      }
    }
  }
  const functionsUsed = [...used].sort();
  return { formulaCells, functionsUsed, unsupportedFunctions: functionsUsed.filter(name => !supported.has(name)), supportedFunctionCount: supported.size };
}
