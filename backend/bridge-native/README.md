# Bosta Bridge Native PoC

This prototype wraps a CSV byte-for-byte in independently compressed blocks. It indexes each block by its first logical CSV record, record count, original byte offset, uncompressed length, compressed length, and CRC-32. The CSV scanner recognizes quoted fields and embedded newlines, so block boundaries stay between complete records.

## Build and run

```powershell
dotnet build bridge-native/BridgeNative.csproj -c Release
dotnet bridge-native/bin/Release/net8.0/BridgeNative.dll input.csv output.bri 1048576 optimal
```

The one-shot command decodes the saved container and compares every byte with the source. Use `fastest` for less compression work or `optimal` for a smaller result. A 1 MiB block size was the fastest measured balance on the sample.

## Long-lived worker

Start it once with:

```powershell
dotnet bridge-native/bin/Release/net8.0/BridgeNative.dll --worker
```

It prints a ready message, then accepts one JSON request per line:

```json
{"input":"input.csv","output":"output.bri","chunkBytes":1048576,"compression":"optimal","verify":false}
```

Set `verify` to `true` for a full saved-file decode and byte comparison. The worker keeps the CLR and compression threads warm between requests. Its startup time is paid once when the application starts.

## Sample measurement

Source: 15,997,502 bytes, 14,834 data records, with quoted multiline CSV values. At 1 MiB blocks and `optimal` compression, the bridge was 2,844,865 bytes. Typical warm worker conversions measured 211–365 ms including read, scan, compression, container assembly, and file write. One run took 508 ms when the file write took 395 ms. Audited runs also decoded the saved file and compared it byte-for-byte; most took 301–455 ms, with one 709 ms outlier when the write took 401 ms. The filesystem write varies widely in this environment, so a hard under-500 ms guarantee needs measurements on the deployment disk.

The result is about 3% larger than the sample's gzip-at-level-9 baseline, while preserving the exact original CSV bytes and supporting block-level reads. This PoC is not yet wired into the Laravel import endpoint.
