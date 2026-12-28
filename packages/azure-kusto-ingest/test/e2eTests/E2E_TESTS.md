# E2E test catalog: azure-kusto-node

<!-- Agent-facing reference. Keep entries terse and structured. Machine-checked by packages/azure-kusto-ingest/test/testCatalogSyncTest.ts. -->

## Rules

- SCOPE: every authenticated E2E test in the repo. There is one suite file: `packages/azure-kusto-ingest/test/e2eTests/e2eTest.ts`. It covers BOTH SDKs: QueryClient, Mgmt Parsing and cloud info exercise `azure-kusto-data`. `packages/azure-kusto-data/test` has no E2E tests (`test/load/` is opt-in and not E2E).
- KEY: each `### \`<key>\``heading is the Jest full name: the describe path plus the test name joined by` › `, with `.each`placeholders left unexpanded (e.g.`$item.description`). It matches the names in Jest output and JUnit reports.
- SYNC: the set of keys MUST equal the set of tests in `e2eTest.ts`. `testCatalogSyncTest.ts` enforces this offline (`npm run testNoE2E`), and test names must be unique. When adding, renaming or removing an E2E test, update its entry here AND append a row to the change log, both in the same PR.
- ENTRY FIELDS (in this order): `checks`, `items` (parameterized only), `tables`, `config`, `cluster`, `added`, `reason`, `dotnet`. Use `-` when not applicable.
- ADDING TESTS: follow `.github/skills/add-e2e-test/SKILL.md`.

## Shared environment

| name                       | value                                                                                                     | source                                              |
| -------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `ENGINE_CONNECTION_STRING` | `https://sdkse2etestppenew.westus2.kusto.windows.net` in CI                                               | ADO variable group `azure-kusto-node-e2e` (id 8053) |
| `DM_CONNECTION_STRING`     | `https://ingest-sdkse2etestppenew.westus2.kusto.windows.net` in CI; defaults to the engine URL when unset | same                                                |
| `TEST_DATABASE`            | `e2e` in CI                                                                                               | same                                                |
| auth                       | `AzureCliCredential` (CI: WIF service connection `kusto-connectors-arm-sc` inside `AzureCLI@2`)           | `.azuredevops/build-and-e2e.yml`                    |
| optional local auth        | `APP_ID`/`AZURE_CLIENT_ID`, `APP_KEY`, `TENANT_ID`/`AZURE_TENANT_ID` (all three required)                 | never set `APP_KEY` in CI                           |
| `E2E_EXPECTED_PRINCIPAL`   | overrides the principal FQN for the principals test                                                       | optional                                            |
| pipeline                   | ADO def 487955 `azure-kusto-node-build-pipeline`; `npm run testPipeline -- --testPathPattern '/.*e2e.*/'` | job timeout 40 min                                  |
| skip behavior              | with `TEST_DATABASE` or `ENGINE_CONNECTION_STRING` unset, the file registers no tests                     | `main()` early return                               |

## Shared setup (`initializeTables`, `beforeAll`, 240 s hook, management abort at 210 s)

1. One `.create-merge tables` creates every table. The schema is 19 columns: `rownumber:int … xdynamicWithNulls:dynamic` (`tableColumns`). Each table name gets a per-run unique suffix `_node_e2e_<ms>_<rand>`.
2. Streaming policy: `enable` on every table except those whose name starts with `queued_` or `status_table_`. The exception is `managed_streaming_disabled`, which gets `disable`.
3. JSON mapping `mappingRef` (from `e2eData/dataset_mapping.json`) on every table whose name contains `_mapping_ref_`.
4. One `.alter tables (...) policy ingestionbatching` sets a 10 s, 500 item, 1024 MB policy. Then a DM `.refresh ... cache ingestionbatchingpolicy` runs per table (16 parallel). Its budget is the smaller of 60 s and the time left before the 210 s engine deadline minus a 20 s reserve for step 5; the refresh is skipped if that's ≤ 0. This step is best-effort and only logs on failure.
5. `.clear database cache streamingingestion schema`.
6. `afterAll` drops every table.

- Timings are logged as `E2E setup: <phase> took <ms>ms`. A typical total is about 90 s.
- Test execution goes through `e2eTest`/`e2eTestEach`: at most 24 tests run concurrently, with a 20 min per-test timeout that includes the queue wait. Each test calls `await ensureSetup()`.
- Row assertion (`assertTableRowCount`): polls `<table> | count` once per second, 60 times, and requires an exact match. When the item has `verifyDynamicColumn`, it also requires `tolong(xdynamicWithNulls.rowId) == 1` for `rownumber == 1`.

## Data items (`testItems`; `streamingTestItems` = items with streaming=yes)

| description              | file                     | rows | format / props                                     | streaming | verifyDynamicColumn | added             |
| ------------------------ | ------------------------ | ---- | -------------------------------------------------- | --------- | ------------------- | ----------------- |
| csv                      | `dataset.csv`            | 10   | CSV, no mapping                                    | yes       | yes                 | #243 (2023-04-18) |
| csv_ignore_first_record  | `dataset.csv`            | 9    | CSV, `ignoreFirstRecord: true`                     | no        | no                  | #255 (2023-05-09) |
| csv_gz                   | `dataset_gzip.csv.gz`    | 10   | CSV, stream descriptor `CompressionType.GZIP`      | yes       | no                  | #243 (2023-04-18) |
| json_with_mapping_ref    | `dataset.json`           | 2    | JSON, `ingestionMappingReference: mappingRef`      | yes       | no                  | #243 (2023-04-18) |
| json_gz_with_mapping_ref | `dataset_gzip.json.gz`   | 2    | JSON + mapping ref, gzip                           | yes       | no                  | #243 (2023-04-18) |
| json_with_mapping        | `dataset.json`           | 2    | JSON, inline `ingestionMappingColumns`             | no        | no                  | #243 (2023-04-18) |
| json_gz_with_mapping     | `dataset_gzip.json.gz`   | 2    | JSON + inline mapping, gzip                        | no        | no                  | #243 (2023-04-18) |
| tsv                      | `dataset.tsv`            | 10   | TSV, no mapping                                    | yes       | yes                 | #496 (2026-12-23) |
| parquet                  | `dataset.parquet`        | 10   | PARQUET, column names match the schema, no mapping | yes       | no                  | #496 (2026-12-23) |
| avro                     | `dataset.avro`           | 10   | AVRO, `xdate` as ISO string, no mapping            | yes       | no                  | #496 (2026-12-23) |
| csv_zip                  | `dataset.csv.zip`        | 10   | CSV, stream descriptor `CompressionType.ZIP`       | no        | no                  | #496 (2026-12-23) |
| csv_folder_zip           | `dataset_folder.csv.zip` | 20   | CSV, ZIP holding 2 files under `folder/`           | no        | no                  | #496 (2026-12-23) |

- Fixtures `dataset.tsv`, `dataset.parquet`, `dataset.avro`, `dataset.csv.zip` and `dataset_folder.csv.zip` are generated from `dataset.csv` by `e2eData/generate_format_datasets.py` (`pip install pyarrow fastavro`). Regenerate them; never hand-edit or copy them from other SDKs.
- `streaming=no` reasons: ZIP can't be streamed; `ignoreFirstRecord` and inline mappings are queued-only properties.

## Tests

### `E2E Tests › cloud info › cloud info 404`

- checks: `CloudSettings.getCloudInfoForCluster("https://www.bing.com")` returns `CloudSettings.defaultCloudInfo` when the metadata endpoint returns 404.
- tables: -
- config: none (no Kusto cluster used)
- cluster: outbound HTTPS to www.bing.com
- added: #138 (2021-07-11)
- reason: MSAL/cloud-info refactor; unknown clusters must fall back to the default cloud.
- dotnet: -

### `E2E Tests › queuedIngestClient › ingestFromFile_$item.description`

- checks: `IngestClient.ingestFromFile(path, props)` resolves; the exact row count lands. Also checks dynamic values where `verifyDynamicColumn` is set.
- items: `testItems` (12)
- tables: `queued_file_<item>`
- config: DM connection; `flushImmediately: true`
- cluster: queued ingestion
- added: file ingestion since #62 (2020-05-05); parameterized key form since #243 (2023-04-18); tsv/parquet/avro/zip items in #496 (2026-12-23)
- reason: core queued path. #496 added coverage for the file formats the .NET suite ingests. That work also found and fixed the `.gz` suffix bug in blob names.
- dotnet: `SmokeTests.QueuedIngestFromLocalFile_WhenIngestingMultipleFiles_ThenAllRowsShouldBeIngested`

### `E2E Tests › queuedIngestClient › ingestFromBlob_$item.description`

- checks: the item file uploads to a Kusto export container (SAS from `.show export containers`); `IngestClient.ingestFromBlob(url, props)` resolves; the exact row count lands.
- items: `testItems` (12)
- tables: `queued_blob_<item>`
- config: DM connection; `uploadToExportContainer` (no static storage credentials)
- cluster: queued ingestion; export containers available to the test identity
- added: #496 (2026-12-23)
- reason: port of the .NET remote-blob queued coverage. Before this test, queued blob ingestion was untested in E2E.
- dotnet: `SmokeTests.QueuedIngestFromLocalFile_WhenIngestingMultipleFiles_ThenAllRowsShouldBeIngested` (remote blob source)

### `E2E Tests › queuedIngestClient › ingestFromFile_TableReporting_$item.description`

- checks: with `reportLevel=FailuresAndSuccesses` and `reportMethod=QueueAndTable`, the result is a `TableReportIngestionResult`. `getIngestionStatusCollection()` is polled for up to 3 min until the status is no longer `Pending`/`Queued`, and must reach `Succeeded`; then the exact row count lands.
- items: `testItems` (12)
- tables: `status_table_<item>`
- config: DM connection
- cluster: DM status table enabled
- added: #289 (2024-01-08)
- reason: table-based ingestion status reporting feature.
- dotnet: -

### `E2E Tests › queuedIngestClient › ingestFromStream_$item.description`

- checks: `IngestClient.ingestFromStream(openItemStream(item), props)` resolves; the exact row count lands. `.gz` files use a GZIP descriptor and `.zip` files a ZIP descriptor.
- items: `testItems` (12)
- tables: `queued_stream_<item>`
- config: DM connection
- cluster: queued ingestion
- added: stream ingestion since #62 (2020-05-05); key form #243 (2023-04-18); ZIP descriptor and new items in #496 (2026-12-23)
- reason: queued stream path (uploads the stream as a blob, with no client-side gzip).
- dotnet: -

### `E2E Tests › StreamingIngestClient › ingestFromFile_$item.description`

- checks: `StreamingIngestClient.ingestFromFile` resolves; the exact row count lands.
- items: `streamingTestItems` (7)
- tables: `streaming_file_<item>`
- config: engine connection
- cluster: streaming ingestion enabled on the cluster and the table
- added: since #62 (2020-05-05); key form #243 (2023-04-18); tsv/parquet/avro items in #496 (2026-12-23)
- reason: core streaming path; #496 added the streaming-capable formats from the .NET suite.
- dotnet: `SmokeTests.StreamingIngest_WhenIngestingMultipleFiles_ThenAllRowsShouldBeIngested`

### `E2E Tests › StreamingIngestClient › ingestFromStream_$item.description`

- checks: `StreamingIngestClient.ingestFromStream` resolves (the client gzips when `compressionType=None`); the exact row count lands.
- items: `streamingTestItems` (7)
- tables: `streaming_stream_<item>`
- config: engine connection
- cluster: streaming enabled
- added: since #62 (2020-05-05); key form #243 (2023-04-18); new items in #496 (2026-12-23)
- reason: streaming from an in-memory or readable stream.
- dotnet: `SmokeTests.StreamingIngest_WhenIngestingMultipleFiles_ThenAllRowsShouldBeIngested`

### `E2E Tests › StreamingIngestClient › ingestFromBlob_$item.description`

- checks: upload to the export container, then `StreamingIngestClient.ingestFromBlob(url)` resolves; the exact row count lands.
- items: `streamingTestItems` (7)
- tables: `streaming_blob_<item>`
- config: engine connection; `uploadToExportContainer`
- cluster: streaming enabled; export containers
- added: #256 (2023-05-14)
- reason: streaming-from-blob feature.
- dotnet: `SmokeTests.StreamingIngest_WhenIngestingMultipleFiles_ThenAllRowsShouldBeIngested` (remote blob source)

### `E2E Tests › ManagedStreamingIngestClient › ingestFromFile_transientStreamingFailureFallsBackToQueued_$item.description`

- checks: the managed client's inner streaming client is a sinon stub that throws `{"@permanent": false}`. The client retries 3 times with no backoff, falls back to queued ingestion with the same buffered data, and the exact row count lands.
- items: `streamingTestItems` (7)
- tables: `managed_mocked_file_<item>`
- config: `mockedManagedClient` (real queued client, stubbed streaming client)
- cluster: queued ingestion
- added: #256 (2023-05-14) as `ingestFromFile_$item.description`; renamed in #496 (2026-12-23) to make the key unique.
- reason: verifies that transient streaming failures fall back to queued without data loss.
- dotnet: -

### `E2E Tests › ManagedStreamingIngestClient › ingestFromFile_$item.description`

- checks: `ManagedStreamingIngestClient.ingestFromFile` resolves; the exact row count lands.
- items: `streamingTestItems` (7)
- tables: `managed_file_<item>`
- config: engine + DM connections
- cluster: streaming enabled
- added: managed streaming since #150 (2021-10-27); key form #243 (2023-04-18); new items in #496 (2026-12-23)
- reason: core managed-streaming path.
- dotnet: `SmokeTests.IngestManagedStreaming_WhenIngestingMultipleFiles_ThenAllRowsShouldBeIngested`

### `E2E Tests › ManagedStreamingIngestClient › ingestFromStream_$item.description`

- checks: `ManagedStreamingIngestClient.ingestFromStream(openItemStream(item))` resolves; the exact row count lands.
- items: `streamingTestItems` (7)
- tables: `managed_stream_<item>`
- config: engine + DM connections
- cluster: streaming enabled
- added: #243 (2023-04-18); new items in #496 (2026-12-23)
- reason: managed streaming from streams.
- dotnet: `SmokeTests.IngestManagedStreaming_WhenIngestingMultipleFiles_ThenAllRowsShouldBeIngested`

### `E2E Tests › ManagedStreamingIngestClient › ingestFromBlob_$item.description`

- checks: upload to the export container, then `ManagedStreamingIngestClient.ingestFromBlob(url)` resolves (calls `fillSize`, then streams); the exact row count lands.
- items: `streamingTestItems` (7)
- tables: `managed_blob_<item>`
- config: engine + DM connections; `uploadToExportContainer`
- cluster: streaming enabled; export containers
- added: #496 (2026-12-23)
- reason: managed `ingestFromBlob` had no E2E coverage.
- dotnet: `IngestManagedStreamingClientTests.TestIngestFromBlob` (valid blob half)

### `E2E Tests › ManagedStreamingIngestClient › ingestFromBlob fails for a missing blob`

- checks: `ingestFromBlob` on a nonexistent blob in the export container rejects (from `fillSize` getProperties 404).
- tables: `managed_permanent_error` (nothing is ingested)
- config: engine + DM connections
- cluster: export containers
- added: #496 (2026-12-23)
- reason: an invalid blob source must fail rather than silently queue.
- dotnet: `IngestManagedStreamingClientTests.TestIngestFromBlob` (invalid blob half)

### `E2E Tests › ManagedStreamingIngestClient › rethrows a permanent streaming error without falling back to queued`

- checks:
    1. A valid CSV stream returns a streaming result. It is not queued: the result has no `getIngestionStatusCollection`.
    2. A JSON stream with a nonexistent `ingestionMappingReference` rejects with `KustoApiError` where `isPermanent === true`.
    3. The table holds exactly 10 rows, so the invalid stream was not queued.
- tables: `managed_permanent_error`
- config: engine + DM connections
- cluster: streaming enabled
- added: #496 (2026-12-23)
- reason: regression guard for the SDK bug fixed in #496. Before the fix, the managed client read `err["@permanent"]`, but `KustoApiError` stores the flag at `err.error["@permanent"]`, so permanent errors were retried and then silently queued.
- dotnet: `IngestManagedStreamingClientTests.TestIngestFromStreamSyncAndAsyncBasicFlow`

### `E2E Tests › ManagedStreamingIngestClient › fails without fallback when streaming is disabled on the table`

- checks: `ingestFromFile(csv)` into a table with its streaming policy disabled rejects with a permanent `KustoApiError` (no queued fallback).
- tables: `managed_streaming_disabled` (setup sets `policy streamingingestion disable`)
- config: engine + DM connections
- cluster: the cluster reports the disabled table policy as a permanent error
- added: #496 (2026-12-23)
- reason: port of the .NET behavior. Also guards the permanent-error fix.
- dotnet: `IngestManagedStreamingClientTests.TestFailWhenStreamingDisabled`

### `E2E Tests › ManagedStreamingIngestClient › streams small files and queues files above the streaming size limit`

- checks:
    - Two temp CSVs are generated by repeating `dataset.csv`: 600 copies (under 4 MiB) and 3000 copies (over 4 MiB). The test asserts both sizes against `maxStreamSize`.
    - The small file returns a streaming result; the large file returns a queued `IngestionResult`.
    - Exact row counts land: 6000 and 30000.
- tables: `managed_size_small`, `managed_size_large`
- config: engine + DM connections; temp dir under `os.tmpdir()`, removed afterwards
- cluster: streaming + queued
- added: #496 (2026-12-23)
- reason: verifies the size-based routing (`maxStreamSize = 4 MiB` in `managedStreamingIngestClient.ts`).
- dotnet: `IngestManagedStreamingClientTests.TestIngestFromFileSizesAsync`

### `E2E Tests › ManagedStreamingIngestClient › completes concurrent ingestFromStream calls and rejects new calls after close`

- checks: a dedicated client runs 10 concurrent `ingestFromStream(csv)` calls, all of which resolve. After `close()`, a new call rejects with `/Client is closed/`. Exactly 100 rows land.
- tables: `managed_concurrent_stream`
- config: new `ManagedStreamingIngestClient(engineKcsb, dmKcsb)` per test
- cluster: streaming enabled
- added: #496 (2026-12-23)
- reason: port of the .NET dispose-while-busy test. Node's `close()` does not wait for in-flight work, so the test awaits the calls and then checks the closed state.
- dotnet: `IngestManagedStreamingClientTests.TestIngestFromStreamAsyncDispose`

### `E2E Tests › ManagedStreamingIngestClient › ingests files in parallel`

- checks: the shared managed client runs 10 parallel `ingestFromFile(csv)` calls, all of which resolve; exactly 100 rows land.
- tables: `managed_parallel_file`
- config: engine + DM connections
- cluster: streaming enabled
- added: #496 (2026-12-23)
- reason: concurrency safety of the shared client.
- dotnet: `IngestManagedStreamingClientTests.TestIngestFromFileAsync`

### `E2E Tests › QueryClient › simple query returns the expected row count`

- checks: `.show version` returns at least 1 row; `datatable(a:int)[1,2,3] | where a > 1 | summarize Count = count()` returns `Count == 2`.
- tables: -
- config: engine connection; database `TEST_DATABASE`
- cluster: query only
- added: #496 (2026-12-23)
- reason: basic query/management smoke test for `azure-kusto-data`.
- dotnet: `SmokeTests.ExecuteQuery_WhenRunningASimpleRowCount_ThenQueryShouldSucceed`

### `E2E Tests › QueryClient › null $type query parameter`

- checks:
    - The query declares `declare query_parameters(nullableParameter:<type>)` and `ClientRequestProperties.setParameter("nullableParameter", "<type>(null)")` sets it. The service must treat the value as null.
    - Expected counts: datetime=3; timespan, bool, int, long, guid and real=2.
- items: `type` ∈ {datetime, timespan, bool, int, long, guid, real}
- tables: -
- config: engine connection
- cluster: query only
- added: #496 (2026-12-23)
- reason: port of the .NET nullable-parameter tests. The service rejects a JSON `null` parameter value (`BadRequest`), and Node has no typed nulls, so these tests pass typed CSL null literals. Validated on help.kusto.windows.net.
- dotnet: `ClientRequestPropertiesTests.ExecuteQuery_WithNullableRequestPropertiesParameters_{DateTime,TimeSpan,Bool,Int,Long,Guid,Double}`

### `E2E Tests › QueryClient › General BadRequest`

- checks: `executeQuery("invalidSyntax ")` throws; the error has no `request` object and `config.headers.Authorization === "<REDACTED>"`.
- tables: -
- config: engine connection
- cluster: query only
- added: #70 (2020-06-14); redaction assertions added in #248 (2023-04-18)
- reason: error handling for bad requests; since #248, errors must not leak the bearer token.
- dotnet: -

### `E2E Tests › QueryClient › PartialQueryFailure`

- checks: `executeQuery("invalidSyntax ")` throws.
- tables: -
- config: engine connection
- cluster: query only
- added: #70 (2020-06-14)
- reason: originally added for PartialQueryFailure handling.
- NOTE: the test currently uses an invalid-syntax query, which is a request failure and not a true partial failure. Replace the query when you touch this test.
- dotnet: -

### `Mgmt Parsing › Parse .show tables correctly`

- checks: `.show tables | project TableName, DatabaseName` gives at least 1 table, exactly 1 primary result, and columns `[TableName, DatabaseName]`.
- tables: - (reads the database's table list)
- config: engine connection
- cluster: management
- added: #250 (2023-05-01)
- reason: fix for management-command response parsing.
- dotnet: -

### `Mgmt Parsing › Parse .show database correctly`

- checks: `.show database <db> policy retention | project ChildEntities, EntityType` gives at least 1 table, exactly 1 primary result, and those 2 columns.
- tables: -
- config: engine connection
- cluster: management
- added: #250 (2023-05-01)
- reason: same as above.
- dotnet: -

### `Mgmt Parsing › show database principals includes the test principal`

- checks: `.show database <db> principals` has a `PrincipalFQN` that equals the expected principal, compared case-insensitively. The expected principal comes from the first of these that applies:
    1. `E2E_EXPECTED_PRINCIPAL`
    2. `aadapp=<APP_ID>;<TENANT_ID>` when app-key auth is configured
    3. the claims of the engine token (`<engine origin>/.default`): `aadapp=<appid|azp>;<tid>` for app-only tokens (`idtyp=app`, or no `scp`); otherwise `aaduser=<oid>;<tid>`

    The test fails if the principal can't be derived; it never passes vacuously.

- tables: -
- config: engine connection; `AzureCliCredential.getToken`
- cluster: the test identity is directly listed as a database principal. If access is granted through a group, set `E2E_EXPECTED_PRINCIPAL`.
- added: #496 (2026-12-23)
- reason: port of the .NET principals test.
- dotnet: `SmokeTests.ShowPrinciplesControlCommand_WhenGettingAllPrincipals_ThenKnownPrincipleShouldReturn`

## Not covered (do not re-add without resolving the blocker)

| scenario                                                                                                                                                        | blocker                                                                                     | decided in |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ---------- |
| ORC format                                                                                                                                                      | E2E cluster: "ORC file format processing is disabled" (permanent `KustoApiError`)           | #496       |
| queued ingestion principal (`.show commands` DataIngestPull is not the DM identity)                                                                             | the CI identity can't see the DM's `DataIngestPull` commands, so the check could never fail | #496       |
| raw JSON `null` query parameter                                                                                                                                 | the service returns `BadRequest`; covered with typed null literals instead                  | #496       |
| local E2E against the CI cluster                                                                                                                                | developer identities get 403 on `sdkse2etestppenew`; run via ADO def 487955                 | -          |
| .NET-only features (direct ingest, data reader, proxy, service state tracker, V2 ingestion, `StreamingSizeLimitFactor`, fallback timers/update-policy fallback) | not implemented in the Node SDK                                                             | #496       |

## Change log (append-only, newest last)

| date       | PR   | change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2020-05-05 | #62  | E2E suite created: queued and streaming `ingestFromFile` and `ingestFromStream`.                                                                                                                                                                                                                                                                                                                                                                                                         |
| 2020-06-14 | #70  | added QueryClient `General BadRequest`, `PartialQueryFailure`.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 2021-07-11 | #138 | added `cloud info 404`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 2021-10-27 | #150 | added ManagedStreamingIngestClient coverage.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 2023-04-18 | #243 | suite restructured into parameterized `<path>_$item.description` tests per client and table group.                                                                                                                                                                                                                                                                                                                                                                                       |
| 2023-04-18 | #248 | `General BadRequest` asserts the request is dropped and the Authorization header is redacted.                                                                                                                                                                                                                                                                                                                                                                                            |
| 2023-05-01 | #250 | added `Mgmt Parsing` suite.                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 2023-05-09 | #255 | added `csv_ignore_first_record` item.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 2023-05-14 | #256 | added StreamingIngestClient `ingestFromBlob_*`; mocked managed-client transient-fallback test.                                                                                                                                                                                                                                                                                                                                                                                           |
| 2024-01-08 | #289 | added `ingestFromFile_TableReporting_*` (`status_table` group).                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 2026-12-23 | #496 | ported the serviceable non-V2 .NET E2E scenarios: items tsv/parquet/avro/csv_zip/csv_folder_zip; groups `queued_blob`, `managed_blob`; 6 managed-streaming scenarios; QueryClient simple query + 7 null-parameter types; Mgmt principals. Renamed the mocked managed test to `ingestFromFile_transientStreamingFailureFallsBackToQueued_*` (duplicate key). Bulk table setup; 24-test concurrency limit. Not ported: ORC, ingestion-principal check (see "Not covered"). 50 → 117 tests. |
