using System.Buffers.Binary;
using System.Diagnostics;
using System.IO.Compression;
using System.Text.Json;

internal static class Program
{
    private const int DefaultChunkSize = 1024 * 1024;
    private const int HeaderSize = 28;
    private const int BlockEntrySize = 28;
    private static readonly byte[] Magic = "BOSTA001"u8.ToArray();
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true,
        WriteIndented = false,
    };

    private static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--worker")
            return RunWorker();

        if (args.Length < 2)
        {
            Console.Error.WriteLine("Usage: BridgeNative <input.csv> <output.bri> [chunk_bytes] [fastest|optimal]");
            return 2;
        }

        int chunkSize = ParseChunkSize(args.Length > 2 ? args[2] : null);
        CompressionLevel level = ParseCompression(args.Length > 3 ? args[3] : null);
        object result = RunJob(args[0], args[1], chunkSize, level, verifySavedOutput: true);
        Console.WriteLine(JsonSerializer.Serialize(result, JsonOptions));
        return 0;
    }

    private static int RunWorker()
    {
        var warmup = Stopwatch.StartNew();
        WarmUp();
        warmup.Stop();
        Console.WriteLine(JsonSerializer.Serialize(new { ready = true, warmup_ms = Math.Round(warmup.Elapsed.TotalMilliseconds, 2) }, JsonOptions));
        Console.Out.Flush();
        string? line;
        while ((line = Console.ReadLine()) is not null)
        {
            if (line == "quit")
                return 0;
            try
            {
                WorkerRequest request = JsonSerializer.Deserialize<WorkerRequest>(line, JsonOptions)
                    ?? throw new InvalidDataException("Worker request was empty.");
                object result = RunJob(request.Input, request.Output, ParseChunkSize(request.ChunkBytes.ToString()),
                    ParseCompression(request.Compression), request.Verify);
                Console.WriteLine(JsonSerializer.Serialize(result, JsonOptions));
            }
            catch (Exception exception)
            {
                Console.WriteLine(JsonSerializer.Serialize(new { error = exception.Message }, JsonOptions));
            }
            Console.Out.Flush();
        }
        return 0;
    }

    private static void WarmUp()
    {
        string source = Path.Combine(Path.GetTempPath(), $"bosta-bridge-{Guid.NewGuid():N}.csv");
        string output = source + ".bri";
        try
        {
            File.WriteAllText(source, "a,b\r\n1,2\r\n", new System.Text.UTF8Encoding(false));
            _ = RunJob(source, output, DefaultChunkSize, CompressionLevel.Optimal, verifySavedOutput: true);
        }
        finally
        {
            if (File.Exists(output))
                File.Delete(output);
            if (File.Exists(source))
                File.Delete(source);
        }
    }

    private static int ParseChunkSize(string? value)
    {
        return int.TryParse(value, out int parsed)
            ? Math.Clamp(parsed, 32 * 1024, 16 * 1024 * 1024)
            : DefaultChunkSize;
    }

    private static CompressionLevel ParseCompression(string? value)
    {
        return string.Equals(value, "fastest", StringComparison.OrdinalIgnoreCase)
            ? CompressionLevel.Fastest
            : CompressionLevel.Optimal;
    }

    private static object RunJob(string input, string output, int chunkSize, CompressionLevel compressionLevel, bool verifySavedOutput)
    {
        string inputPath = Path.GetFullPath(input);
        string outputPath = Path.GetFullPath(output);
        var total = Stopwatch.StartNew();

        var readTimer = Stopwatch.StartNew();
        byte[] source = File.ReadAllBytes(inputPath);
        readTimer.Stop();

        var scanTimer = Stopwatch.StartNew();
        List<BlockInfo> blocks = CsvBlockScanner.Scan(source, chunkSize);
        scanTimer.Stop();

        var compressionTimer = Stopwatch.StartNew();
        Parallel.For(0, blocks.Count, new ParallelOptions
        {
            MaxDegreeOfParallelism = Math.Max(1, Environment.ProcessorCount),
        }, blockIndex =>
        {
            BlockInfo block = blocks[blockIndex];
            ReadOnlySpan<byte> sourceSpan = source.AsSpan(block.RawOffset, block.RawLength);
            using var compressedStream = new MemoryStream(block.RawLength);
            using (var deflater = new DeflateStream(compressedStream, compressionLevel, leaveOpen: true))
            {
                deflater.Write(sourceSpan);
            }
            block.Compressed = compressedStream.ToArray();
            block.Crc32 = Crc32.Compute(sourceSpan);
        });
        compressionTimer.Stop();

        string? outputDirectory = Path.GetDirectoryName(outputPath);
        if (!string.IsNullOrEmpty(outputDirectory))
            Directory.CreateDirectory(outputDirectory);
        var assemblyTimer = Stopwatch.StartNew();
        byte[] container = BuildContainer(source.LongLength, blocks);
        assemblyTimer.Stop();
        var writeTimer = Stopwatch.StartNew();
        File.WriteAllBytes(outputPath, container);
        writeTimer.Stop();

        var verifyTimer = Stopwatch.StartNew();
        if (verifySavedOutput)
            VerifyContainer(outputPath, source, blocks.Count);
        verifyTimer.Stop();
        total.Stop();

        long outputLength = new FileInfo(outputPath).Length;
        return new
        {
            result = verifySavedOutput ? "byte_exact_round_trip_verified" : "block_indexed_and_crc_written",
            source_bytes = source.LongLength,
            output_bytes = outputLength,
            blocks = blocks.Count,
            records_including_header = blocks.Sum(block => block.RecordCount),
            chunk_target_bytes = chunkSize,
            compression = $"deflate_{compressionLevel.ToString().ToLowerInvariant()}_parallel",
            compressed_vs_source_ratio = Math.Round((double)outputLength / Math.Max(1, source.LongLength), 4),
            phases_ms = new
            {
                file_read = Math.Round(readTimer.Elapsed.TotalMilliseconds, 2),
                csv_boundary_scan_and_index = Math.Round(scanTimer.Elapsed.TotalMilliseconds, 2),
                parallel_compression = Math.Round(compressionTimer.Elapsed.TotalMilliseconds, 2),
                container_assembly = Math.Round(assemblyTimer.Elapsed.TotalMilliseconds, 2),
                container_write = Math.Round(writeTimer.Elapsed.TotalMilliseconds, 2),
                saved_file_decode_and_byte_compare = verifySavedOutput ? Math.Round(verifyTimer.Elapsed.TotalMilliseconds, 2) : (double?)null,
            },
            conversion_ms = Math.Round(readTimer.Elapsed.TotalMilliseconds + scanTimer.Elapsed.TotalMilliseconds
                + compressionTimer.Elapsed.TotalMilliseconds + assemblyTimer.Elapsed.TotalMilliseconds
                + writeTimer.Elapsed.TotalMilliseconds, 2),
            full_run_ms = Math.Round(total.Elapsed.TotalMilliseconds, 2),
            peak_working_set_bytes = Environment.WorkingSet,
        };
    }

    private static byte[] BuildContainer(long sourceLength, List<BlockInfo> blocks)
    {
        int payloadLength = blocks.Sum(block => block.Compressed!.Length);
        var container = new byte[HeaderSize + (BlockEntrySize * blocks.Count) + payloadLength];
        Magic.CopyTo(container, 0);
        BinaryPrimitives.WriteInt32LittleEndian(container.AsSpan(8, 4), 1);
        BinaryPrimitives.WriteInt64LittleEndian(container.AsSpan(12, 8), sourceLength);
        BinaryPrimitives.WriteInt32LittleEndian(container.AsSpan(20, 4), blocks.Count);
        BinaryPrimitives.WriteInt32LittleEndian(container.AsSpan(24, 4), blocks.Sum(block => block.RecordCount));
        int entryOffset = HeaderSize;
        foreach (BlockInfo block in blocks)
        {
            BinaryPrimitives.WriteInt32LittleEndian(container.AsSpan(entryOffset, 4), block.FirstRecord);
            BinaryPrimitives.WriteInt32LittleEndian(container.AsSpan(entryOffset + 4, 4), block.RecordCount);
            BinaryPrimitives.WriteInt64LittleEndian(container.AsSpan(entryOffset + 8, 8), block.RawOffset);
            BinaryPrimitives.WriteInt32LittleEndian(container.AsSpan(entryOffset + 16, 4), block.RawLength);
            BinaryPrimitives.WriteInt32LittleEndian(container.AsSpan(entryOffset + 20, 4), block.Compressed!.Length);
            BinaryPrimitives.WriteUInt32LittleEndian(container.AsSpan(entryOffset + 24, 4), block.Crc32);
            entryOffset += BlockEntrySize;
        }
        int payloadOffset = entryOffset;
        foreach (BlockInfo block in blocks)
        {
            block.Compressed!.CopyTo(container, payloadOffset);
            payloadOffset += block.Compressed.Length;
        }
        return container;
    }

    private static void VerifyContainer(string path, byte[] original, int expectedBlocks)
    {
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 1 << 20, FileOptions.SequentialScan);
        using var reader = new BinaryReader(stream);
        if (!reader.ReadBytes(8).AsSpan().SequenceEqual(Magic) || reader.ReadInt32() != 1)
            throw new InvalidDataException("Bridge header or version mismatch.");
        long rawLength = reader.ReadInt64();
        int blockCount = reader.ReadInt32();
        int recordCount = reader.ReadInt32();
        if (rawLength != original.LongLength || blockCount != expectedBlocks || blockCount <= 0)
            throw new InvalidDataException("Bridge lengths or block count mismatch.");

        var entries = new BlockInfo[blockCount];
        for (int i = 0; i < blockCount; i++)
        {
            entries[i] = new BlockInfo
            {
                FirstRecord = reader.ReadInt32(),
                RecordCount = reader.ReadInt32(),
                RawOffset = checked((int)reader.ReadInt64()),
                RawLength = reader.ReadInt32(),
                CompressedLength = reader.ReadInt32(),
                Crc32 = reader.ReadUInt32(),
            };
        }
        long payloadOffset = HeaderSize + (long)BlockEntrySize * blockCount;
        int comparedRecords = 0;
        foreach (BlockInfo entry in entries)
        {
            stream.Position = payloadOffset;
            byte[] compressed = reader.ReadBytes(entry.CompressedLength);
            if (compressed.Length != entry.CompressedLength)
                throw new InvalidDataException("Compressed block is truncated.");
            using var input = new MemoryStream(compressed, writable: false);
            using var inflater = new DeflateStream(input, CompressionMode.Decompress);
            using var decoded = new MemoryStream(entry.RawLength);
            inflater.CopyTo(decoded);
            byte[] bytes = decoded.ToArray();
            if (bytes.Length != entry.RawLength
                || !bytes.AsSpan().SequenceEqual(original.AsSpan(entry.RawOffset, entry.RawLength))
                || Crc32.Compute(bytes) != entry.Crc32)
                throw new InvalidDataException("Saved compressed block failed the exact byte comparison.");
            payloadOffset += entry.CompressedLength;
            comparedRecords += entry.RecordCount;
        }
        if (payloadOffset != stream.Length || comparedRecords != recordCount)
            throw new InvalidDataException("Container payload or record counts do not match.");
    }

    private sealed record WorkerRequest(string Input, string Output, int ChunkBytes = DefaultChunkSize,
        string Compression = "optimal", bool Verify = false);

    private sealed class BlockInfo
    {
        public int FirstRecord { get; init; }
        public int RecordCount { get; init; }
        public int RawOffset { get; init; }
        public int RawLength { get; init; }
        public int CompressedLength { get; init; }
        public uint Crc32 { get; set; }
        public byte[]? Compressed { get; set; }
    }

    private static class CsvBlockScanner
    {
        public static List<BlockInfo> Scan(byte[] bytes, int targetBytes)
        {
            if (bytes.Length == 0)
                throw new InvalidDataException("CSV is empty.");

            var result = new List<BlockInfo>();
            int blockStart = 0;
            int blockRows = 0;
            int firstRecord = 0;
            int recordStart = 0;
            bool insideQuotes = false;

            for (int i = 0; i < bytes.Length; i++)
            {
                byte current = bytes[i];
                if (current == (byte)'"')
                {
                    if (insideQuotes && i + 1 < bytes.Length && bytes[i + 1] == (byte)'"')
                    {
                        i++;
                        continue;
                    }
                    insideQuotes = !insideQuotes;
                    continue;
                }
                if (insideQuotes || (current != (byte)'\r' && current != (byte)'\n'))
                    continue;

                if (current == (byte)'\r' && i + 1 < bytes.Length && bytes[i + 1] == (byte)'\n')
                    i++;
                int recordEnd = i + 1;
                blockRows++;
                recordStart = recordEnd;
                if (recordEnd - blockStart >= targetBytes)
                {
                    result.Add(new BlockInfo
                    {
                        FirstRecord = firstRecord,
                        RecordCount = blockRows,
                        RawOffset = blockStart,
                        RawLength = recordEnd - blockStart,
                    });
                    firstRecord += blockRows;
                    blockStart = recordEnd;
                    blockRows = 0;
                }
            }

            if (insideQuotes)
                throw new InvalidDataException("CSV ended inside a quoted field.");
            if (blockStart < bytes.Length)
            {
                if (recordStart < bytes.Length)
                    blockRows++;
                result.Add(new BlockInfo
                {
                    FirstRecord = firstRecord,
                    RecordCount = blockRows,
                    RawOffset = blockStart,
                    RawLength = bytes.Length - blockStart,
                });
            }
            if (result.Count == 0)
                throw new InvalidDataException("CSV did not contain any records.");
            return result;
        }
    }

    private static class Crc32
    {
        private static readonly uint[] Table = BuildTable();

        public static uint Compute(ReadOnlySpan<byte> bytes)
        {
            uint crc = 0xffffffff;
            foreach (byte value in bytes)
                crc = Table[(int)((crc ^ value) & 0xff)] ^ (crc >> 8);
            return ~crc;
        }

        private static uint[] BuildTable()
        {
            var table = new uint[256];
            for (uint i = 0; i < table.Length; i++)
            {
                uint value = i;
                for (int bit = 0; bit < 8; bit++)
                    value = (value & 1) != 0 ? 0xedb88320 ^ (value >> 1) : value >> 1;
                table[(int)i] = value;
            }
            return table;
        }
    }
}
