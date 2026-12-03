<?php

declare(strict_types=1);

$startedAt = hrtime(true);
$input = $argv[1] ?? null;
$groupColumn = $argv[2] ?? 'Delivery State';
$output = $argv[3] ?? dirname(__DIR__).'/.local/bridge-lab/grouped.brg';
if (! is_string($input) || ! is_file($input)) {
    fwrite(STDERR, "Usage: php bridge_grouping_probe.php <input.csv> [group_column] [output.brg]\n");
    exit(2);
}

function groupingVarint(int $value): string
{
    $bytes = '';
    while ($value >= 128) {
        $bytes .= chr(($value & 127) | 128);
        $value >>= 7;
    }

    return $bytes.chr($value);
}

function groupingReadVarint(string $bytes, int &$offset): int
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
            throw new RuntimeException('Invalid row-order map.');
        }
    }
    throw new RuntimeException('Truncated row-order map.');
}

function groupingCellHash(HashContext $hash, ?string $value): void
{
    if ($value === null) {
        hash_update($hash, "N\0");
    } else {
        hash_update($hash, "S".pack('N', strlen($value)).$value);
    }
}

function groupingRowHash(array $values): string
{
    $hash = hash_init('sha256');
    foreach ($values as $value) {
        groupingCellHash($hash, $value === null || $value === '' ? null : (string) $value);
    }
    return hash_final($hash);
}

$started = hrtime(true);
$source = fopen($input, 'rb');
if ($source === false) {
    throw new RuntimeException('Could not open source CSV.');
}
$headers = fgetcsv($source, null, ',', '"', '');
if (! is_array($headers)) {
    throw new RuntimeException('Could not read source header.');
}
if (isset($headers[0]) && str_starts_with((string) $headers[0], "\xEF\xBB\xBF")) {
    $headers[0] = substr((string) $headers[0], 3);
}
$groupIndex = array_search($groupColumn, $headers, true);
if (! is_int($groupIndex)) {
    throw new RuntimeException("Grouping column '{$groupColumn}' was not found.");
}
$directory = dirname($output);
if (! is_dir($directory) && ! mkdir($directory, 0700, true) && ! is_dir($directory)) {
    throw new RuntimeException('Could not create the private probe directory.');
}
$groupHandles = [];
$groupPaths = [];
$groupCounts = [];
$groupOrderStreams = [];
$sourceRowHashes = [];
$rowCount = 0;
while (($values = fgetcsv($source, null, ',', '"', '')) !== false) {
    if (! array_filter($values, static fn ($value): bool => $value !== null && $value !== '')) {
        continue;
    }
    if (count($values) > count($headers)) {
        fclose($source);
        throw new RuntimeException('A source record is wider than the CSV header.');
    }
    $values = array_pad($values, count($headers), null);
    foreach ($values as &$value) {
        $value = $value === null || $value === '' ? null : (string) $value;
    }
    unset($value);

    $label = $values[$groupIndex] ?? null;
    $groupKey = $label === null ? "\0NULL" : "\0VALUE".$label;
    if (! array_key_exists($groupKey, $groupHandles)) {
        $groupId = count($groupHandles);
        $groupPath = $directory.DIRECTORY_SEPARATOR.'group-'.$groupId.'.csvpart';
        $groupHandle = fopen($groupPath, 'wb');
        if ($groupHandle === false) {
            fclose($source);
            throw new RuntimeException('Could not create a grouped CSV partition.');
        }
        $groupHandles[$groupKey] = $groupHandle;
        $groupPaths[$groupKey] = $groupPath;
        $groupCounts[$groupKey] = 0;
        $groupOrderStreams[$groupKey] = '';
    }
    if (fputcsv($groupHandles[$groupKey], $values, ',', '"', '') === false) {
        fclose($source);
        throw new RuntimeException('Could not write a grouped CSV record.');
    }
    $groupCounts[$groupKey]++;
    $groupOrderStreams[$groupKey] .= groupingVarint($rowCount);
    $sourceRowHashes[$rowCount] = groupingRowHash($values);
    $rowCount++;
}
fclose($source);
foreach ($groupHandles as $handle) {
    fclose($handle);
}
$encodeMs = (hrtime(true) - $started) / 1_000_000;

$groupedPath = $directory.DIRECTORY_SEPARATOR.'grouped-rows.csvpart';
$groupedHandle = fopen($groupedPath, 'wb');
if ($groupedHandle === false || fputcsv($groupedHandle, $headers, ',', '"', '') === false) {
    throw new RuntimeException('Could not create the grouped CSV stream.');
}
$rowOrder = '';
foreach ($groupPaths as $groupKey => $groupPath) {
    $partition = fopen($groupPath, 'rb');
    if ($partition === false) {
        throw new RuntimeException('Could not reopen a grouped CSV partition.');
    }
    while (($record = fread($partition, 1048576)) !== false && $record !== '') {
        if (fwrite($groupedHandle, $record) !== strlen($record)) {
            throw new RuntimeException('Could not assemble grouped CSV records.');
        }
    }
    fclose($partition);
    $rowOrder .= $groupOrderStreams[$groupKey];
}
fclose($groupedHandle);

$groupedBytes = file_get_contents($groupedPath);
if (! is_string($groupedBytes)) {
    throw new RuntimeException('Could not read grouped CSV stream.');
}
$groupedCompressed = gzdeflate($groupedBytes, 9);
$orderCompressed = gzdeflate($rowOrder, 9);
if (! is_string($groupedCompressed) || ! is_string($orderCompressed)) {
    throw new RuntimeException('Could not compress grouped data or row-order map.');
}
$binary = pack('a8VVV', 'BOSTAGP1', 1, strlen($groupedCompressed), strlen($orderCompressed))
    .$groupedCompressed.$orderCompressed;
if (file_put_contents($output, $binary, LOCK_EX) !== strlen($binary)) {
    throw new RuntimeException('Could not save grouped bridge output.');
}
$conversionMs = (hrtime(true) - $started) / 1_000_000;

$verificationStart = hrtime(true);
$stored = file_get_contents($output);
$header = is_string($stored) ? unpack('a8magic/Vversion/Vgrouped_length/Vorder_length', substr($stored, 0, 20)) : false;
if (! is_array($header) || $header['magic'] !== 'BOSTAGP1' || $header['version'] !== 1
    || strlen($stored) !== 20 + $header['grouped_length'] + $header['order_length']) {
    throw new RuntimeException('Saved grouped bridge header or payload lengths are invalid.');
}
$decodedGrouped = gzinflate(substr($stored, 20, $header['grouped_length']));
$decodedOrder = gzinflate(substr($stored, 20 + $header['grouped_length'], $header['order_length']));
if (! is_string($decodedGrouped) || ! is_string($decodedOrder)) {
    throw new RuntimeException('Grouped bridge decompression failed.');
}
$orderOffset = 0;
$restoredRows = fopen('php://temp', 'w+b');
if ($restoredRows === false || fwrite($restoredRows, $decodedGrouped) !== strlen($decodedGrouped)) {
    throw new RuntimeException('Could not stage grouped rows for verification.');
}
rewind($restoredRows);
$restoredHeaders = fgetcsv($restoredRows, null, ',', '"', '');
if ($restoredHeaders !== $headers) {
    throw new RuntimeException('Grouped bridge header changed.');
}
$seen = [];
$decodedRowCount = 0;
while (($values = fgetcsv($restoredRows, null, ',', '"', '')) !== false) {
    $originalRow = groupingReadVarint($decodedOrder, $orderOffset);
    if ($originalRow >= $rowCount || isset($seen[$originalRow])) {
        throw new RuntimeException('Grouped bridge row-order map contains an invalid or repeated row.');
    }
    $seen[$originalRow] = true;
    $values = array_pad($values, count($headers), null);
    $actualHash = groupingRowHash($values);
    if (! hash_equals($sourceRowHashes[$originalRow], $actualHash)) {
        throw new RuntimeException("Grouped bridge row {$decodedRowCount} does not match its original record.");
    }
    $decodedRowCount++;
}
fclose($restoredRows);
if ($decodedRowCount !== $rowCount || count($seen) !== $rowCount || $orderOffset !== strlen($decodedOrder)) {
    throw new RuntimeException('Grouped bridge row count or order-map length does not match.');
}
$verificationMs = (hrtime(true) - $verificationStart) / 1_000_000;
$sourceBytes = filesize($input);
$sourceRaw = file_get_contents($input);
$sourceGzipBytes = is_string($sourceRaw) ? strlen(gzencode($sourceRaw, 9)) : 0;
$groupSizes = array_values($groupCounts);

echo json_encode([
    'result' => 'grouped_round_trip_verified',
    'group_column' => $groupColumn,
    'rows' => $rowCount,
    'groups' => count($groupCounts),
    'group_row_counts' => $groupSizes,
    'source_bytes' => $sourceBytes,
    'source_gzip_bytes' => $sourceGzipBytes,
    'grouped_bridge_bytes_including_order_map' => strlen($binary),
    'vs_source_gzip_ratio' => round(strlen($binary) / max(1, $sourceGzipBytes), 4),
    'conversion_ms' => round($conversionMs, 2),
    'verification_ms' => round($verificationMs, 2),
    'total_ms' => round((hrtime(true) - $startedAt) / 1_000_000, 2),
    'peak_memory_bytes' => memory_get_peak_usage(true),
], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR)."\n";
