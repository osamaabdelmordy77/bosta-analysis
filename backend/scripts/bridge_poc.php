<?php

declare(strict_types=1);

use App\Imports\ImportWorkbookReader;
use Illuminate\Contracts\Console\Kernel;

require __DIR__.'/../vendor/autoload.php';
$app = require __DIR__.'/../bootstrap/app.php';
$app->make(Kernel::class)->bootstrap();
$totalStart = hrtime(true);

$input = $argv[1] ?? null;
$output = $argv[2] ?? dirname(__DIR__).'/.local/bridge-lab/deliveries.bri';
$dictionaryLimit = isset($argv[3]) ? (int) $argv[3] : 64;
if (! is_string($input) || ! is_file($input)) {
    fwrite(STDERR, "Usage: php backend/scripts/bridge_poc.php <input.csv> [output.bri] [dictionary_limit]\n");
    exit(2);
}
if ($dictionaryLimit < 1 || $dictionaryLimit > 4096) {
    throw new InvalidArgumentException('Dictionary limit must be between 1 and 4096.');
}

function bridgeNormalize(mixed $value): ?string
{
    return $value === null ? null : (string) $value;
}

/** Stream logical CSV records with PHP's RFC-style CSV reader, preserving embedded newlines. */
function bridgeCsvRows(string $path, array $headers): Generator
{
    $handle = fopen($path, 'rb');
    if ($handle === false) {
        throw new RuntimeException('Could not open the CSV source.');
    }
    try {
        $rawHeaders = fgetcsv($handle, null, ',', '"', '');
        if (! is_array($rawHeaders)) {
            throw new RuntimeException('Could not read the CSV header.');
        }
        if (isset($rawHeaders[0]) && str_starts_with((string) $rawHeaders[0], "\xEF\xBB\xBF")) {
            $rawHeaders[0] = substr((string) $rawHeaders[0], 3);
        }
        if ($rawHeaders !== $headers) {
            throw new RuntimeException('Header names or order differ between inspection and the CSV stream.');
        }

        $sourceRowNumber = 1;
        while (($values = fgetcsv($handle, null, ',', '"', '')) !== false) {
            $sourceRowNumber++;
            if (count($values) > count($headers)) {
                throw new RuntimeException("CSV row {$sourceRowNumber} is wider than the header.");
            }
            $values = array_pad($values, count($headers), null);
            foreach ($values as &$value) {
                $value = $value === null || $value === '' ? null : (string) $value;
            }
            unset($value);
            if (! array_filter($values, static fn ($value): bool => $value !== null)) {
                continue;
            }
            yield ['source_row_number' => $sourceRowNumber, 'values' => $values];
        }
    } finally {
        fclose($handle);
    }
}

function bridgeVarint(int $value): string
{
    $bytes = '';
    while ($value >= 128) {
        $bytes .= chr(($value & 127) | 128);
        $value >>= 7;
    }

    return $bytes.chr($value);
}

function bridgeReadVarint(string $bytes, int &$offset): int
{
    $value = 0;
    $shift = 0;
    $length = strlen($bytes);
    while ($offset < $length) {
        $byte = ord($bytes[$offset++]);
        $value |= ($byte & 127) << $shift;
        if (($byte & 128) === 0) {
            return $value;
        }
        $shift += 7;
        if ($shift > 63) {
            throw new RuntimeException('Invalid variable-length integer in bridge payload.');
        }
    }

    throw new RuntimeException('Truncated variable-length integer in bridge payload.');
}

function bridgeHashCell(HashContext $hash, ?string $value): void
{
    if ($value === null) {
        hash_update($hash, "N\0");
        return;
    }
    hash_update($hash, "S".pack('N', strlen($value)).$value);
}

$reader = $app->make(ImportWorkbookReader::class);
$inspectStart = hrtime(true);
$inspection = $reader->inspect($input, 'csv');
$inspectMs = (hrtime(true) - $inspectStart) / 1_000_000;
$sheets = $inspection['sheets'];
if (count($sheets) !== 1) {
    throw new RuntimeException('This pilot expects one CSV sheet.');
}
$headers = $sheets[0]['headers'];
$headerIndexes = array_flip($headers);
$attemptGroups = [];
for ($attempt = 1; $attempt <= 8; $attempt++) {
    $labels = [
        "Attempt {$attempt} Type", "Attempt {$attempt} By", "Attempt {$attempt} HuB Name", "Attempt {$attempt} Date",
        "Exception {$attempt} Fake Attempt", "Exception {$attempt} Reason", "Exception {$attempt} time", "Exception {$attempt} lat/long",
    ];
    $indices = [];
    foreach ($labels as $label) {
        if (isset($headerIndexes[$label])) {
            $indices[] = $headerIndexes[$label];
        }
    }
    if ($indices !== []) {
        $attemptGroups[$attempt] = $indices;
    }
}
$attemptColumnIndexes = [];
foreach ($attemptGroups as $indices) {
    foreach ($indices as $index) {
        $attemptColumnIndexes[$index] = true;
    }
}
$coreIndexes = array_values(array_filter(array_keys($headers), static fn (int $index): bool => ! isset($attemptColumnIndexes[$index])));

// Sample a small prefix to choose dictionary encoding only for low-cardinality columns.
$sampleDistinct = array_fill_keys($coreIndexes, []);
$sampleNonempty = array_fill_keys($coreIndexes, 0);
$sampledRows = [];
$sampleRows = 0;
$sampleLoopStart = hrtime(true);
$sampleWorkMs = 0.0;
$sourceRows = bridgeCsvRows($input, $headers);
foreach ($sourceRows as $row) {
    $sampleWorkStart = hrtime(true);
    $sampledRows[] = $row['values'];
    foreach ($coreIndexes as $index) {
        $value = bridgeNormalize($row['values'][$index] ?? null);
        if ($value !== null && $value !== '') {
            $sampleNonempty[$index]++;
            $sampleDistinct[$index][$value] = true;
        }
    }
    $sampleWorkMs += (hrtime(true) - $sampleWorkStart) / 1_000_000;
    if (++$sampleRows >= 1000) {
        break;
    }
}
$sampleTotalMs = (hrtime(true) - $sampleLoopStart) / 1_000_000;
$sampleReaderMs = max(0, $sampleTotalMs - $sampleWorkMs);
$dictionaryColumns = [];
foreach ($coreIndexes as $index) {
    $distinct = count($sampleDistinct[$index]);
    $dictionaryColumns[$index] = $distinct <= $dictionaryLimit;
}

$columnStates = [];
$cardinalitySets = array_fill_keys(array_keys($headers), []);
$cardinalityOverflow = array_fill_keys(array_keys($headers), false);
$nonemptyCounts = array_fill_keys(array_keys($headers), 0);
$sourceHashes = [];
foreach ($coreIndexes as $index) {
    $columnStates[$index] = ['dictionary' => [], 'codes' => '', 'plain' => ''];
    $sourceHashes[$index] = hash_init('sha256');
}
foreach ($attemptColumnIndexes as $index => $_) {
    $sourceHashes[$index] = hash_init('sha256');
}
$events = [];
$rowCount = 0;
$rowEncodeMs = 0.0;
$consumeRow = static function (array $values) use (
    &$columnStates, &$sourceHashes, &$events, &$rowCount, &$dictionaryColumns,
    &$cardinalitySets, &$cardinalityOverflow, &$nonemptyCounts, $headers, $attemptColumnIndexes, $attemptGroups, $dictionaryLimit,
): void {
    foreach ($headers as $index => $_header) {
        $value = bridgeNormalize($values[$index] ?? null);
        bridgeHashCell($sourceHashes[$index], $value);
        if ($value !== null) {
            $nonemptyCounts[$index]++;
            if (! $cardinalityOverflow[$index]) {
                $cardinalitySets[$index]['v:'.$value] = true;
                if (count($cardinalitySets[$index]) > 64) {
                    $cardinalityOverflow[$index] = true;
                    $cardinalitySets[$index] = [];
                }
            }
        }
        if (isset($attemptColumnIndexes[$index])) {
            continue;
        }
        if ($dictionaryColumns[$index]) {
            if ($value === null) {
                $columnStates[$index]['codes'] .= bridgeVarint(0);
            } else {
                $dictionaryKey = 's:'.$value;
                if (! array_key_exists($dictionaryKey, $columnStates[$index]['dictionary'])) {
                    if (count($columnStates[$index]['dictionary']) >= $dictionaryLimit) {
                        $offset = 0;
                        $codes = $columnStates[$index]['codes'];
                        for ($priorRow = 0; $priorRow < $rowCount; $priorRow++) {
                            $code = bridgeReadVarint($codes, $offset);
                            $priorValue = $code === 0 ? null : ($columnStates[$index]['dictionaryValues'][$code - 1] ?? null);
                            $columnStates[$index]['plain'] .= $priorValue === null
                                ? bridgeVarint(0)
                                : bridgeVarint(strlen($priorValue) + 1).$priorValue;
                        }
                        $columnStates[$index]['dictionary'] = [];
                        unset($columnStates[$index]['dictionaryValues']);
                        $columnStates[$index]['codes'] = '';
                        $dictionaryColumns[$index] = false;
                        $columnStates[$index]['plain'] .= bridgeVarint(strlen($value) + 1).$value;
                        continue;
                    }
                    $columnStates[$index]['dictionary'][$dictionaryKey] = count($columnStates[$index]['dictionary']) + 1;
                    $columnStates[$index]['dictionaryValues'][] = $value;
                }
                $columnStates[$index]['codes'] .= bridgeVarint($columnStates[$index]['dictionary'][$dictionaryKey]);
            }
        } else {
            $columnStates[$index]['plain'] .= $value === null
                ? bridgeVarint(0)
                : bridgeVarint(strlen($value) + 1).$value;
        }
    }

    foreach ($attemptGroups as $attempt => $indices) {
        $attemptValues = [];
        $hasValue = false;
        foreach ($indices as $index) {
            $value = bridgeNormalize($values[$index] ?? null);
            $attemptValues[] = $value;
            $hasValue = $hasValue || $value !== null;
        }
        if ($hasValue) {
            $events[] = [$rowCount, $attempt, $attemptValues];
        }
    }
    $rowCount++;
};
foreach ($sampledRows as $values) {
    $rowEncodeStart = hrtime(true);
    $consumeRow($values);
    $rowEncodeMs += (hrtime(true) - $rowEncodeStart) / 1_000_000;
}
unset($sampledRows);
$readerAdvanceMs = 0.0;
if ($sourceRows->valid()) {
    $readerAdvanceStart = hrtime(true);
    $sourceRows->next();
    $readerAdvanceMs += (hrtime(true) - $readerAdvanceStart) / 1_000_000;
}
while ($sourceRows->valid()) {
    $row = $sourceRows->current();
    $rowEncodeStart = hrtime(true);
    $consumeRow($row['values']);
    $rowEncodeMs += (hrtime(true) - $rowEncodeStart) / 1_000_000;
    $readerAdvanceStart = hrtime(true);
    $sourceRows->next();
    $readerAdvanceMs += (hrtime(true) - $readerAdvanceStart) / 1_000_000;
}

$manifestBuildStart = hrtime(true);
$columnBlocks = [];
foreach ($coreIndexes as $index) {
    $state = $columnStates[$index];
    if ($dictionaryColumns[$index]) {
        $dictionary = array_fill(0, count($state['dictionary']), null);
        foreach ($state['dictionary'] as $value => $code) {
            $dictionary[$code - 1] = substr($value, 2);
        }
        $columnBlocks[] = ['index' => $index, 'encoding' => 'dict', 'dictionary' => $dictionary,
            'data' => base64_encode($state['codes'])];
    } else {
        $columnBlocks[] = ['index' => $index, 'encoding' => 'plain', 'data' => base64_encode($state['plain'])];
    }
}
$manifest = [
    'format' => 'BostaBridge-PoC', 'version' => 1, 'rows' => $rowCount,
    'columns' => $headers, 'core_indexes' => $coreIndexes,
    'attempt_groups' => $attemptGroups, 'column_blocks' => $columnBlocks, 'attempt_events' => $events,
];
$manifestBuildMs = (hrtime(true) - $manifestBuildStart) / 1_000_000;
$jsonEncodeStart = hrtime(true);
$json = json_encode($manifest, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
$jsonEncodeMs = (hrtime(true) - $jsonEncodeStart) / 1_000_000;
$compressionLevel = 9;
$compressStart = hrtime(true);
$compressed = gzdeflate($json, $compressionLevel);
$compressMs = (hrtime(true) - $compressStart) / 1_000_000;
if ($compressed === false) {
    throw new RuntimeException('Could not compress the bridge payload.');
}
$binary = pack('a8VN', 'BOSTABR1', 1, strlen($json)).$compressed;
$directory = dirname($output);
if (! is_dir($directory) && ! mkdir($directory, 0700, true) && ! is_dir($directory)) {
    throw new RuntimeException('Could not create the private bridge output directory.');
}
$writeStart = hrtime(true);
if (file_put_contents($output, $binary, LOCK_EX) !== strlen($binary)) {
    throw new RuntimeException('Could not write the bridge output.');
}
$writeMs = (hrtime(true) - $writeStart) / 1_000_000;
$conversionMs = (hrtime(true) - $totalStart) / 1_000_000;

// Decode the prototype and verify every source column's value sequence.
$decodeStart = hrtime(true);
$storedBinary = file_get_contents($output);
if (! is_string($storedBinary)) {
    throw new RuntimeException('Could not reread the saved bridge output.');
}
$binary = $storedBinary;
$header = substr($binary, 0, 16);
$headerFields = unpack('a8magic/Vversion/Njson_length', $header);
if ($headerFields['magic'] !== 'BOSTABR1' || $headerFields['version'] !== 1) {
    throw new RuntimeException('Bridge magic/version check failed.');
}
$inflateStart = hrtime(true);
$decodedJson = gzinflate(substr($binary, 16));
$inflateMs = (hrtime(true) - $inflateStart) / 1_000_000;
if (! is_string($decodedJson) || strlen($decodedJson) !== $headerFields['json_length']) {
    throw new RuntimeException('Bridge decompression or payload length check failed.');
}
$jsonDecodeStart = hrtime(true);
$decoded = json_decode($decodedJson, true, 512, JSON_THROW_ON_ERROR);
$jsonDecodeMs = (hrtime(true) - $jsonDecodeStart) / 1_000_000;
$attemptCells = [];
foreach ($decoded['attempt_events'] as [$eventRow, $attempt, $eventValues]) {
    $attemptCells[$eventRow][$attempt] = $eventValues;
}
$decodedColumnHashes = [];
$columnVerifyStart = hrtime(true);
foreach ($decoded['column_blocks'] as $block) {
    $index = (int) $block['index'];
    $stream = base64_decode($block['data'], true);
    if (! is_string($stream)) {
        throw new RuntimeException('Invalid encoded column block.');
    }
    $offset = 0;
    $hash = hash_init('sha256');
    for ($row = 0; $row < $rowCount; $row++) {
        if ($block['encoding'] === 'dict') {
            $code = bridgeReadVarint($stream, $offset);
            $value = $code === 0 ? null : ($block['dictionary'][$code - 1] ?? null);
        } else {
            $lengthCode = bridgeReadVarint($stream, $offset);
            $value = $lengthCode === 0 ? null : substr($stream, $offset, $lengthCode - 1);
            $offset += max(0, $lengthCode - 1);
        }
        bridgeHashCell($hash, $value);
    }
    if ($offset !== strlen($stream)) {
        throw new RuntimeException('Column block has trailing or unconsumed bytes.');
    }
    $decodedColumnHashes[$index] = hash_final($hash);
}
$columnVerifyMs = (hrtime(true) - $columnVerifyStart) / 1_000_000;
$attemptVerifyStart = hrtime(true);
foreach ($attemptGroups as $attempt => $indices) {
    for ($position = 0; $position < count($indices); $position++) {
        $index = $indices[$position];
        $hash = hash_init('sha256');
        for ($row = 0; $row < $rowCount; $row++) {
            $value = $attemptCells[$row][$attempt][$position] ?? null;
            bridgeHashCell($hash, $value);
        }
        $decodedColumnHashes[$index] = hash_final($hash);
    }
}
$attemptVerifyMs = (hrtime(true) - $attemptVerifyStart) / 1_000_000;
$compareStart = hrtime(true);
$mismatches = [];
foreach ($headers as $index => $_header) {
    if (! isset($decodedColumnHashes[$index]) || ! hash_equals(hash_final($sourceHashes[$index]), $decodedColumnHashes[$index])) {
        $mismatches[] = $headers[$index];
    }
}
if ($mismatches !== []) {
    throw new RuntimeException('Round-trip integrity failed for columns: '.implode(', ', $mismatches));
}
$compareMs = (hrtime(true) - $compareStart) / 1_000_000;
$independentStart = hrtime(true);
$sourceHandle = fopen($input, 'rb');
if ($sourceHandle === false) {
    throw new RuntimeException('Could not reopen the original CSV for independent verification.');
}
$rawHeaders = fgetcsv($sourceHandle, null, ',', '"', '');
if (! is_array($rawHeaders)) {
    fclose($sourceHandle);
    throw new RuntimeException('The independent CSV parser could not read the header.');
}
if (isset($rawHeaders[0]) && str_starts_with((string) $rawHeaders[0], "\xEF\xBB\xBF")) {
    $rawHeaders[0] = substr((string) $rawHeaders[0], 3);
}
if ($rawHeaders !== $headers) {
    fclose($sourceHandle);
    throw new RuntimeException('Header names or order differ between the bridge reader and independent CSV parser.');
}
$independentHashes = [];
foreach ($headers as $index => $_header) {
    $independentHashes[$index] = hash_init('sha256');
}
$independentRows = 0;
while (($csvValues = fgetcsv($sourceHandle, null, ',', '"', '')) !== false) {
    if (! array_filter($csvValues, static fn ($value): bool => $value !== null && $value !== '')) {
        continue;
    }
    if (count($csvValues) > count($headers)) {
        fclose($sourceHandle);
        throw new RuntimeException('The independent CSV parser found a row wider than the header.');
    }
    $csvValues = array_pad($csvValues, count($headers), null);
    foreach ($headers as $index => $_header) {
        $value = $csvValues[$index] ?? null;
        $value = $value === null || $value === '' ? null : (string) $value;
        bridgeHashCell($independentHashes[$index], $value);
    }
    $independentRows++;
}
fclose($sourceHandle);
if ($independentRows !== $rowCount) {
    throw new RuntimeException("Independent CSV row count mismatch: expected {$rowCount}, got {$independentRows}.");
}
$independentMismatches = [];
foreach ($headers as $index => $_header) {
    if (! hash_equals($decodedColumnHashes[$index], hash_final($independentHashes[$index]))) {
        $independentMismatches[] = $headers[$index];
    }
}
if ($independentMismatches !== []) {
    $diagnostic = 'No row-level difference located.';
    $diagnosticHandle = fopen($input, 'rb');
    if ($diagnosticHandle !== false) {
        fgetcsv($diagnosticHandle, null, ',', '"', '');
        $diagnosticRows = $reader->rows($input, $inspection);
        $diagnosticRows->rewind();
        $diagnosticRowIndex = 0;
        while ($diagnosticRows->valid()) {
            $csvValues = fgetcsv($diagnosticHandle, null, ',', '"', '');
            if ($csvValues === false) {
                break;
            }
            if (count($csvValues) === 1 && ($csvValues[0] === null || $csvValues[0] === '')) {
                continue;
            }
            $bridgeRow = $diagnosticRows->current();
            $csvValues = array_pad($csvValues, count($headers), '');
            foreach ($independentMismatches as $columnName) {
                $columnIndex = array_search($columnName, $headers, true);
                $bridgeValue = bridgeNormalize($bridgeRow['values'][$columnIndex] ?? null);
                $csvValue = $csvValues[$columnIndex] ?? '';
                $csvValue = $csvValue === '' ? null : (string) $csvValue;
                if ($bridgeValue !== $csvValue) {
                    $trackingIndex = array_search('Tracking Number', $headers, true);
                    $bridgeTracking = bridgeNormalize($bridgeRow['values'][$trackingIndex] ?? null);
                    $csvTracking = $csvValues[$trackingIndex] ?? '';
                    $csvTracking = $csvTracking === '' ? null : (string) $csvTracking;
                    $diagnostic = 'first differing source row '.$bridgeRow['source_row_number']
                        .', column '.$columnName
                        .'; importer bytes='.($bridgeValue === null ? 'null' : strlen($bridgeValue))
                        .', independent bytes='.($csvValue === null ? 'null' : strlen($csvValue))
                        .'; importer sha256='.($bridgeValue === null ? 'null' : substr(hash('sha256', $bridgeValue), 0, 12))
                        .', independent sha256='.($csvValue === null ? 'null' : substr(hash('sha256', $csvValue), 0, 12))
                        .'; tracking matches='.($bridgeTracking === $csvTracking ? 'yes' : 'no')
                        .', importer tracking sha256='.($bridgeTracking === null ? 'null' : substr(hash('sha256', $bridgeTracking), 0, 12))
                        .', independent tracking sha256='.($csvTracking === null ? 'null' : substr(hash('sha256', $csvTracking), 0, 12));
                    break 2;
                }
            }
            $diagnosticRowIndex++;
            $diagnosticRows->next();
        }
        fclose($diagnosticHandle);
    }
    throw new RuntimeException('Independent source comparison failed for columns: '.implode(', ', $independentMismatches).'. '.$diagnostic);
}
$independentVerifyMs = (hrtime(true) - $independentStart) / 1_000_000;
$decodeMs = (hrtime(true) - $decodeStart) / 1_000_000;
$sourceBytes = filesize($input);
$binaryBytes = strlen($binary);
$raw = file_get_contents($input);
$gzipBytes = is_string($raw) ? strlen(gzencode($raw, 9)) : 0;
$lowCardinalityColumns = [];
foreach ($headers as $index => $columnName) {
    if (! $cardinalityOverflow[$index]) {
        $lowCardinalityColumns[] = [
            'column' => $columnName,
            'distinct_values' => count($cardinalitySets[$index]),
            'nonempty_rows' => $nonemptyCounts[$index],
        ];
    }
}
usort($lowCardinalityColumns, static fn (array $left, array $right): int => $left['distinct_values'] <=> $right['distinct_values']);
$groupingCandidates = array_values(array_filter(
    $lowCardinalityColumns,
    static fn (array $column): bool => $column['distinct_values'] > 1 && $column['nonempty_rows'] > 1000,
));

echo json_encode([
    'result' => 'verified_against_second_source_pass', 'input' => $input, 'output' => $output,
    'rows' => $rowCount, 'columns' => count($headers), 'attempt_groups_normalized' => count($attemptGroups),
    'attempt_events' => count($events), 'dictionary_columns' => count(array_filter($dictionaryColumns)),
    'source_bytes' => $sourceBytes, 'gzip_baseline_bytes' => $gzipBytes, 'bridge_bytes' => $binaryBytes,
    'bridge_vs_source_ratio' => round($binaryBytes / max(1, $sourceBytes), 4),
    'bridge_vs_gzip_ratio' => round($binaryBytes / max(1, $gzipBytes), 4),
    'compression_level' => $compressionLevel, 'dictionary_limit' => $dictionaryLimit,
    'lowest_cardinality_nonempty_columns' => array_slice(array_values(array_filter($lowCardinalityColumns, static fn (array $column): bool => $column['nonempty_rows'] > 0)), 0, 12),
    'low_cardinality_grouping_candidates' => array_slice($groupingCandidates, 0, 12),
    'all_empty_columns' => count(array_filter($nonemptyCounts, static fn (int $count): bool => $count === 0)),
    'exact_columns_with_65_or_more_distinct_values' => count(array_filter($cardinalityOverflow)),
    'decode_and_verify_ms' => round($decodeMs, 2),
    'independent_csv_verification_ms' => round($independentVerifyMs, 2),
    'phase_ms' => [
        'inspect_csv' => round($inspectMs, 2),
        'sample_reader' => round($sampleReaderMs, 2), 'sample_analysis' => round($sampleWorkMs, 2),
        'row_encoding_and_hashing' => round($rowEncodeMs, 2), 'reader_next_row' => round($readerAdvanceMs, 2),
        'manifest_build' => round($manifestBuildMs, 2), 'json_encode' => round($jsonEncodeMs, 2),
        'deflate_level_'.$compressionLevel => round($compressMs, 2), 'file_write' => round($writeMs, 2),
        'inflate' => round($inflateMs, 2), 'json_decode' => round($jsonDecodeMs, 2),
        'column_decode_and_hash' => round($columnVerifyMs, 2), 'attempt_rebuild_and_hash' => round($attemptVerifyMs, 2),
        'final_hash_compare' => round($compareMs, 2),
    ],
    'total_ms' => round((hrtime(true) - $totalStart) / 1_000_000, 2),
    'conversion_write_ms' => round($conversionMs, 2),
    'peak_memory_bytes' => memory_get_peak_usage(true),
], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR)."\n";
