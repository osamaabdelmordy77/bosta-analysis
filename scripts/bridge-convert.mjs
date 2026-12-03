import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { bridgeTableFromFile, buildBridgeFile, BridgeFileReader } from '../src/utils/bridgeFile.ts';

const [input, output, force] = process.argv.slice(2);
if (!input || !output || !/\.bri$/i.test(output)) throw new Error('Usage: node --import tsx scripts/bridge-convert.mjs input.csv|input.xlsx output.bri [--force]');
if (path.resolve(input).toLowerCase() === path.resolve(output).toLowerCase()) throw new Error('Input and output must be different files.');
const started = performance.now();
const bytes = await readFile(input);
const table = await bridgeTableFromFile(new File([bytes], path.basename(input)));
const parsedAt = performance.now();
const result = await buildBridgeFile(table, path.basename(input), path.extname(input).slice(1));
await writeFile(output, new Uint8Array(await result.blob.arrayBuffer()), { flag: force === '--force' ? 'w' : 'wx', mode: 0o600 });
const reader = await BridgeFileReader.open(result.blob);
console.log(JSON.stringify({
  output: path.resolve(output), format_version: reader.version, source_bytes: bytes.length,
  output_bytes: result.blob.size, rows: reader.rowCount, columns: reader.headers.length,
  indexed_columns: reader.indexes.getSummaries().map(({ name, distinctCount }) => ({ name, distinctCount })),
  phases_ms: { read_and_parse: +(parsedAt - started).toFixed(3), conversion: +result.conversionMs.toFixed(3), index_build: +result.indexBuildMs.toFixed(3), total_with_write_and_metadata_check: +(performance.now() - started).toFixed(3) },
  verification: 'metadata checked; use verify:bridge-file for round-trip correctness tests',
}, null, 2));
