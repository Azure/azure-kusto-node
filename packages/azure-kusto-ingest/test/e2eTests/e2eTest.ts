// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/* eslint-disable no-console */

import {
    Client,
    ClientRequestProperties,
    CloudSettings,
    KustoConnectionStringBuilder as ConnectionStringBuilder,
    KustoConnectionStringBuilder,
    KustoDataErrors,
} from "azure-kusto-data";
import {
    IngestClient,
    CompressionType,
    StreamDescriptor,
    DataFormat,
    IngestionProperties,
    JsonColumnMapping,
    ReportLevel,
    ReportMethod,
    ManagedStreamingIngestClient,
    StreamingIngestClient,
    IngestionStatus,
    IngestionResult,
} from "azure-kusto-ingest";

import { sleep } from "../../src/retry.js";
import { createConcurrencyLimiter, createSetupGate, retryManagementCommand, runSetupTasks } from "../setupUtils.js";

import { AzureCliCredential } from "@azure/identity";
import assert from "assert";
import fs, { ReadStream } from "fs";
import os from "os";
import util from "util";
import { v4 as uuidv4 } from "uuid";
import { basename, dirname, join } from "path";
import sinon from "sinon";
import { fileURLToPath } from "url";
import { ContainerClient } from "@azure/storage-blob";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

interface ParsedJsonMapping {
    Properties: { Path: string };
    column: string;
    datatype: string;
}

const databaseName = process.env.TEST_DATABASE;
const appId = process.env.APP_ID || process.env.AZURE_CLIENT_ID;
const appKey = process.env.APP_KEY;
const tenantId = process.env.TENANT_ID || process.env.AZURE_TENANT_ID;

const main = (): void => {
    if (!databaseName || !process.env.ENGINE_CONNECTION_STRING) {
        process.stdout.write("Skip E2E test - Missing env variables");
        return;
    }

    const ecs = process.env.ENGINE_CONNECTION_STRING;
    const dcs = process.env.DM_CONNECTION_STRING ?? ecs;
    const cred = new AzureCliCredential({});

    const engineKcsb =
        appId && appKey && tenantId
            ? ConnectionStringBuilder.withAadApplicationKeyAuthentication(ecs, appId, appKey, tenantId)
            : ConnectionStringBuilder.withTokenCredential(ecs, cred);
    const dmKcsb =
        appId && appKey && tenantId
            ? ConnectionStringBuilder.withAadApplicationKeyAuthentication(dcs, appId, appKey, tenantId)
            : ConnectionStringBuilder.withTokenCredential(dcs, cred);

    engineKcsb.applicationNameForTracing = "NodeE2ETest_ø";

    const queryClient = new Client(engineKcsb);
    const streamingIngestClient = new StreamingIngestClient(engineKcsb);
    const ingestClient = new IngestClient(dmKcsb);
    const dmKustoClient = new Client(dmKcsb);

    const managedStreamingIngestClient = new ManagedStreamingIngestClient(engineKcsb, dmKcsb);
    const mockedStreamingIngestClient = new StreamingIngestClient(engineKcsb);
    const streamStub = sinon.stub(mockedStreamingIngestClient, "ingestFromStream");
    streamStub.throws({ "@permanent": false });
    const mockedManagedClient: ManagedStreamingIngestClient = Object.setPrototypeOf(
        {
            streamingIngestClient: mockedStreamingIngestClient,
            queuedIngestClient: ingestClient,
            baseSleepTimeSecs: 0,
            baseJitterSecs: 0,
            defaultProps: new IngestionProperties({}),
        },
        ManagedStreamingIngestClient.prototype,
    );

    class TestDataItem {
        constructor(
            public description: string,
            public path: string,
            public rows: number,
            public ingestionPropertiesCallback: (t: string) => IngestionProperties,
            public testOnStreamingIngestion = true,
            // Row counts alone miss mangled values, so text formats also check a parsed dynamic value.
            public verifyDynamicColumn = false,
        ) {}
    }

    const getTestResourcePath = (name: string) => __dirname + `/e2eData/${name}`;

    const mappingName = "mappingRef";
    const tableColumns =
        "(rownumber:int, rowguid:string, xdouble:real, xfloat:real, xbool:bool, xint16:int, xint32:int, xint64:long, xuint8:long, xuint16:long, xuint32:long, xuint64:long, xdate:datetime, xsmalltext:string, xtext:string, xnumberAsText:string, xtime:timespan, xtextWithNulls:string, xdynamicWithNulls:dynamic)";

    const mapping = fs.readFileSync(getTestResourcePath("dataset_mapping.json"), { encoding: "utf8" });
    const columnMapping = (JSON.parse(mapping) as ParsedJsonMapping[]).map((m: ParsedJsonMapping) =>
        JsonColumnMapping.withPath(m.column, m.Properties.Path, m.datatype),
    );
    const ingestionPropertiesWithoutMapping = (t: string) =>
        new IngestionProperties({
            database: databaseName,
            table: t,
            format: DataFormat.CSV,
            flushImmediately: true,
        });
    const ingestionPropertiesWithIgnoreFirstRecord = (t: string) =>
        new IngestionProperties({
            database: databaseName,
            table: t,
            format: DataFormat.CSV,
            ignoreFirstRecord: true,
            flushImmediately: true,
        });
    const ingestionPropertiesWithMappingReference = (t: string) =>
        new IngestionProperties({
            database: databaseName,
            table: t,
            format: DataFormat.JSON,
            ingestionMappingReference: mappingName,
            flushImmediately: true,
        });
    const ingestionPropertiesWithColumnMapping = (t: string) =>
        new IngestionProperties({
            database: databaseName,
            table: t,
            format: DataFormat.JSON,
            ingestionMappingColumns: columnMapping,
            flushImmediately: true,
        });
    // The binary fixtures use the table's column names, so they ingest without a mapping.
    const ingestionPropertiesWithFormat = (format: DataFormat) => (t: string) =>
        new IngestionProperties({
            database: databaseName,
            table: t,
            format,
            flushImmediately: true,
        });

    const testItems = [
        new TestDataItem("csv", getTestResourcePath("dataset.csv"), 10, ingestionPropertiesWithoutMapping, true, true),
        new TestDataItem("csv_ignore_first_record", getTestResourcePath("dataset.csv"), 9, ingestionPropertiesWithIgnoreFirstRecord, false),
        new TestDataItem("csv_gz", getTestResourcePath("dataset_gzip.csv.gz"), 10, ingestionPropertiesWithoutMapping),
        new TestDataItem("json_with_mapping_ref", getTestResourcePath("dataset.json"), 2, ingestionPropertiesWithMappingReference),
        new TestDataItem("json_gz_with_mapping_ref", getTestResourcePath("dataset_gzip.json.gz"), 2, ingestionPropertiesWithMappingReference),
        new TestDataItem("json_with_mapping", getTestResourcePath("dataset.json"), 2, ingestionPropertiesWithColumnMapping, false),
        new TestDataItem("json_gz_with_mapping", getTestResourcePath("dataset_gzip.json.gz"), 2, ingestionPropertiesWithColumnMapping, false),
        new TestDataItem("tsv", getTestResourcePath("dataset.tsv"), 10, ingestionPropertiesWithFormat(DataFormat.TSV), true, true),
        new TestDataItem("parquet", getTestResourcePath("dataset.parquet"), 10, ingestionPropertiesWithFormat(DataFormat.PARQUET)),
        new TestDataItem("avro", getTestResourcePath("dataset.avro"), 10, ingestionPropertiesWithFormat(DataFormat.AVRO)),
        // ZIP archives are not streaming-capable (the .NET E2E suite also queues them only).
        new TestDataItem("csv_zip", getTestResourcePath("dataset.csv.zip"), 10, ingestionPropertiesWithoutMapping, false),
        new TestDataItem("csv_folder_zip", getTestResourcePath("dataset_folder.csv.zip"), 20, ingestionPropertiesWithoutMapping, false),
    ] as const;

    const streamingTestItems = testItems.filter((item) => item.testOnStreamingIngestion);
    const tables = [
        { name: "queued_file", items: testItems },
        { name: "queued_stream", items: testItems },
        { name: "queued_blob", items: testItems },
        { name: "streaming_file", items: streamingTestItems },
        { name: "streaming_stream", items: streamingTestItems },
        { name: "streaming_blob", items: streamingTestItems },
        { name: "managed_file", items: streamingTestItems },
        { name: "managed_mocked_file", items: streamingTestItems },
        { name: "managed_stream", items: streamingTestItems },
        { name: "managed_blob", items: streamingTestItems },
        { name: "status_table", items: testItems },
    ] as const;

    type Table = `${(typeof tables)[number]["name"]}_${(typeof testItems)[number]["description"]}`;

    const testSuffix = `_node_e2e_${new Date().getTime()}_${Math.floor(Math.random() * 100000)}`;
    const tableWithItems = tables.flatMap(({ name, items }) => items.map((item) => `${name}_${item.description}`)) as Table[];
    const tableNames = Object.fromEntries(tableWithItems.map((t) => [t, t + testSuffix])) as Record<Table, string>;
    const scenarioTables = [
        "managed_permanent_error",
        "managed_streaming_disabled",
        "managed_size_small",
        "managed_size_large",
        "managed_concurrent_stream",
        "managed_parallel_file",
    ] as const;
    const scenarioTableNames = Object.fromEntries(scenarioTables.map((t) => [t, t + testSuffix])) as Record<(typeof scenarioTables)[number], string>;
    const allTableNames = [...Object.values(tableNames), ...Object.values(scenarioTableNames)];
    const streamingDisabledTables = new Set([scenarioTableNames.managed_streaming_disabled]);

    const hookTimeoutMs = 240000;
    // The DM policy refreshes are independent per table, so run them with high concurrency.
    const dmRefreshConcurrency = 16;
    const dmRefreshTimeoutMs = 60000;
    // Time kept free for `.clear database cache streamingingestion schema`, which must run after the DM refresh.
    const finalClearReserveMs = 20000;
    const createManagementExecutor = (timeoutMs = hookTimeoutMs - 30000) => {
        // Leave time for pending requests and backoff to settle before the hook times out.
        const abortSignal = AbortSignal.timeout(timeoutMs);
        return (client: Client, database: string, command: string) =>
            retryManagementCommand(() => {
                const properties = new ClientRequestProperties();
                properties.abortSignal = abortSignal;
                return client.execute(database, command, properties);
            });
    };

    // Engine metadata changes are serialized per database, so setup uses bulk commands where Kusto supports them
    // and per-table commands only for the tables that need them.
    const initializeTables = async () => {
        const engineSetupTimeoutMs = hookTimeoutMs - 30000;
        const setupDeadline = Date.now() + engineSetupTimeoutMs;
        const executeManagement = createManagementExecutor(engineSetupTimeoutMs);
        const timed = async <T>(phase: string, action: () => Promise<T>): Promise<T> => {
            const start = Date.now();
            try {
                return await action();
            } finally {
                console.log(`E2E setup: ${phase} took ${Date.now() - start}ms`);
            }
        };
        const withContext = async (phase: string, action: () => Promise<unknown>) => {
            try {
                await timed(phase, action);
            } catch (err) {
                throw Object.assign(new Error(`Failed to ${phase} in ${databaseName}: ${util.format(err)}`), { cause: err });
            }
        };

        // Only tables written by streaming or managed streaming clients need a streaming policy.
        const streamingTables = allTableNames.filter((t) => !t.startsWith("queued_") && !t.startsWith("status_table_"));
        const mappingTables = allTableNames.filter((t) => t.includes("_mapping_ref_"));

        await withContext(`create ${allTableNames.length} tables`, () =>
            executeManagement(queryClient, databaseName, `.create-merge tables ${allTableNames.map((t) => `${t} ${tableColumns}`).join(", ")}`),
        );

        const tableCommands = [
            ...streamingTables.map((t) => `.alter table ${t} policy streamingingestion ${streamingDisabledTables.has(t) ? "disable" : "enable"}`),
            ...mappingTables.map((t) => `.create-or-alter table ${t} ingestion json mapping '${mappingName}' '${mapping}'`),
        ];
        await withContext(`set ${streamingTables.length} streaming policies and ${mappingTables.length} mappings`, () =>
            runSetupTasks(tableCommands, async (command) => {
                await executeManagement(queryClient, databaseName, command);
            }),
        );

        try {
            await timed("set ingestion batching policies", () =>
                executeManagement(
                    queryClient,
                    databaseName,
                    `.alter tables (${allTableNames.join(", ")}) policy ingestionbatching @'{"MaximumBatchingTimeSpan":"00:00:10", "MaximumNumberOfItems": 500, "MaximumRawDataSizeMB": 1024}'`,
                ),
            );
            // Bounded separately so a slow DM cannot consume the rest of the setup budget. The budget also ends before the
            // engine deadline, leaving time for the required schema-cache clear below; if no time is left, the refresh is skipped.
            const dmRefreshBudgetMs = Math.min(dmRefreshTimeoutMs, setupDeadline - Date.now() - finalClearReserveMs);
            if (dmRefreshBudgetMs <= 0) {
                throw new Error("Skipped: no setup time left before the engine deadline");
            }
            const executeDmRefresh = createManagementExecutor(dmRefreshBudgetMs);
            await timed("refresh DM ingestion batching policies", () =>
                runSetupTasks(
                    allTableNames,
                    async (table) => {
                        await executeDmRefresh(
                            dmKustoClient,
                            KustoConnectionStringBuilder.DefaultDatabaseName,
                            `.refresh database '${databaseName}' table '${table}' cache ingestionbatchingpolicy`,
                        );
                    },
                    dmRefreshConcurrency,
                ),
            );
        } catch (err) {
            // Ingestion uses flushImmediately, so the batching policy only shortens the fallback latency.
            console.error("Failed refreshing policies from DM: " + util.format(err));
        }

        await withContext("clear the streaming ingestion schema cache", () =>
            executeManagement(queryClient, databaseName, ".clear database cache streamingingestion schema"),
        );
    };

    // Concurrent test bodies can start before the root beforeAll hook.
    const ensureSetup = createSetupGate(initializeTables);
    beforeAll(ensureSetup, hookTimeoutMs);

    // Running every test at once overwhelms the service connections (socket hang ups, EPIPE), so bound how many run
    // together. Tests wait for a slot inside their own timeout, so it is long enough to cover the queue.
    const maxConcurrentTests = 24;
    const e2eTestTimeoutMs = 20 * 60 * 1000;
    const limitTests = createConcurrencyLimiter(maxConcurrentTests);
    const e2eTest = (name: string, fn: () => Promise<void>) => it.concurrent(name, () => limitTests(fn), e2eTestTimeoutMs);
    const e2eTestEach =
        <T>(cases: readonly T[]) =>
        (name: string, fn: (testCase: T) => Promise<void>) =>
            it.concurrent.each([...cases])(name, (testCase) => limitTests(() => fn(testCase)), e2eTestTimeoutMs);

    afterAll(async () => {
        try {
            await ensureSetup().catch(() => undefined);
            const executeManagement = createManagementExecutor();
            const cmd = ".drop tables (" + allTableNames.toString() + ") ifexists";
            await executeManagement(queryClient, databaseName, cmd);
        } finally {
            queryClient.close();
            ingestClient.close();
            dmKustoClient.close();
            streamingIngestClient.close();
            managedStreamingIngestClient.close();
            mockedStreamingIngestClient.close();
            streamStub.restore();
        }
    }, hookTimeoutMs);

    const openItemStream = (item: TestDataItem): ReadStream | StreamDescriptor => {
        const stream = fs.createReadStream(item.path);
        if (item.path.endsWith(".gz")) {
            return new StreamDescriptor(stream, null, CompressionType.GZIP);
        }
        if (item.path.endsWith(".zip")) {
            return new StreamDescriptor(stream, null, CompressionType.ZIP);
        }
        return stream;
    };

    let exportContainer: Promise<ContainerClient> | undefined;
    const getExportContainer = () =>
        (exportContainer ??= dmKustoClient.execute(databaseName, ".show export containers").then((result) => {
            const container = result.primaryResults?.[0]?.toJSON<{ StorageRoot: string }>().data[0]?.StorageRoot;
            if (!container) {
                throw new Error("Failed to get export containers");
            }
            return new ContainerClient(container);
        }));

    // Uploads with the Kusto-issued SAS container, so no static storage credentials are needed.
    const uploadToExportContainer = async (path: string): Promise<string> => {
        const blockBlobClient = (await getExportContainer()).getBlockBlobClient(uuidv4() + basename(path));
        const response = await blockBlobClient.uploadFile(path);
        if (response.errorCode) {
            assert.fail(`Failed to upload blob ${JSON.stringify(response)}`);
        }
        return blockBlobClient.url;
    };

    const isPermanentKustoError = (err: unknown) => err instanceof KustoDataErrors.KustoApiError && err.isPermanent;

    // Streaming returns the raw service response; queued ingestion returns an IngestionResult.
    const isQueuedResult = (result: unknown) => typeof (result as Partial<IngestionResult> | null)?.getIngestionStatusCollection === "function";

    const csvItem = testItems[0];
    const csvProps = (table: string) => csvItem.ingestionPropertiesCallback(table);

    const writeRepeatedCsv = (directory: string, name: string, repetitions: number) => {
        const content = fs.readFileSync(csvItem.path, "utf8").trimEnd() + "\n";
        const path = join(directory, name);
        fs.writeFileSync(path, content.repeat(repetitions));
        return { path, rows: csvItem.rows * repetitions, size: fs.statSync(path).size };
    };

    const decodeJwtClaims = (token: string): Record<string, unknown> => {
        const payload = token.split(".")[1];
        assert.ok(payload, "The test credential returned a token that is not a JWT");
        return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
    };

    // The principal the tests authenticate as, in the FQN format used by `.show database principals`.
    const getExpectedPrincipal = async (): Promise<string> => {
        if (process.env.E2E_EXPECTED_PRINCIPAL) {
            return process.env.E2E_EXPECTED_PRINCIPAL;
        }
        if (appId && appKey && tenantId) {
            return `aadapp=${appId};${tenantId}`;
        }
        const token = await cred.getToken(`${new URL(ecs).origin}/.default`);
        assert.ok(token, "Failed to get a token for the engine");
        const claims = decodeJwtClaims(token.token);
        const tid = claims.tid as string | undefined;
        // App-only tokens have idtyp=app (v2) or no delegated scopes (v1).
        const isApp = claims.idtyp === "app" || (claims.idtyp === undefined && claims.scp === undefined);
        const id = (isApp ? (claims.appid ?? claims.azp) : claims.oid) as string | undefined;
        assert.ok(id && tid, `Could not derive the test principal from the token claims (${Object.keys(claims).join(", ")}); set E2E_EXPECTED_PRINCIPAL`);
        return `${isApp ? "aadapp" : "aaduser"}=${id};${tid}`;
    };

    describe(`E2E Tests`, () => {
        describe("cloud info", () => {
            e2eTest("cloud info 404", async () => {
                await ensureSetup();
                const cloudInfo = await CloudSettings.getCloudInfoForCluster("https://www.bing.com");
                assert.strictEqual(cloudInfo, CloudSettings.defaultCloudInfo);
            });
        });

        describe("queuedIngestClient", () => {
            e2eTestEach(
                testItems.map((i) => {
                    return { item: i };
                }),
            )("ingestFromFile_$item.description", async ({ item }) => {
                await ensureSetup();
                const table = tableNames[("queued_file" + "_" + item.description) as Table];
                try {
                    await ingestClient.ingestFromFile(item.path, item.ingestionPropertiesCallback(table));
                } catch (err) {
                    assert.fail(`Failed to ingest ${item.description}, ${util.format(err)}`);
                }
                await assertRowsCount(item, table as Table);
            });

            e2eTestEach(
                testItems.map((i) => {
                    return { item: i };
                }),
            )("ingestFromBlob_$item.description", async ({ item }) => {
                await ensureSetup();
                const blobUrl = await uploadToExportContainer(item.path);
                const table = tableNames[("queued_blob" + "_" + item.description) as Table];
                try {
                    await ingestClient.ingestFromBlob(blobUrl, item.ingestionPropertiesCallback(table));
                } catch (err) {
                    assert.fail(`Failed to ingest ${item.description}, ${util.format(err)}`);
                }
                await assertRowsCount(item, table as Table);
            });

            e2eTestEach(
                testItems.map((i) => {
                    return { item: i };
                }),
            )("ingestFromFile_TableReporting_$item.description", async ({ item }) => {
                await ensureSetup();
                const table = tableNames[("status_table" + "_" + item.description) as Table];
                const props = item.ingestionPropertiesCallback(table);
                props.reportLevel = ReportLevel.FailuresAndSuccesses;
                props.reportMethod = ReportMethod.QueueAndTable;
                try {
                    const res: IngestionResult = await ingestClient.ingestFromFile(item.path, props);
                    assert.ok(res, "ingest result returned null or undefined");
                    assert.equal(res.constructor.name, "TableReportIngestionResult");
                    let status: IngestionStatus;
                    const endTime = Date.now() + 180000; // Timeout is 3 minutes
                    while (Date.now() < endTime) {
                        status = await res.getIngestionStatusCollection();
                        if (status.Status !== "Pending" && status.Status !== "Queued") {
                            break;
                        }
                        await sleep(1000);
                    }

                    assert.equal(status!.Status, "Succeeded");
                } catch (err) {
                    assert.fail(`Failed to ingest ${item.description}, ${util.format(err)}`);
                }
                await assertRowsCount(item, table as Table);
            });

            e2eTestEach(
                testItems.map((i) => {
                    return { item: i };
                }),
            )("ingestFromStream_$item.description", async ({ item }) => {
                await ensureSetup();
                const stream = openItemStream(item);
                const table = tableNames[("queued_stream" + "_" + item.description) as Table];
                try {
                    await ingestClient.ingestFromStream(stream, item.ingestionPropertiesCallback(table));
                } catch (err) {
                    assert.fail(`Failed to ingest ${item.description} - ${util.format(err)}`);
                }
                await assertRowsCount(item, table as Table);
            });
        });

        describe("StreamingIngestClient", () => {
            e2eTestEach(
                streamingTestItems.map((i) => {
                    return { item: i };
                }),
            )("ingestFromFile_$item.description", async ({ item }) => {
                await ensureSetup();
                const table = tableNames[("streaming_file" + "_" + item.description) as Table];
                try {
                    await streamingIngestClient.ingestFromFile(item.path, item.ingestionPropertiesCallback(table));
                } catch (err) {
                    assert.fail(`Failed to ingest ${item.description} - ${util.format(err)}`);
                }
                await assertRowsCount(item, table as Table);
            });

            e2eTestEach(
                streamingTestItems.map((i) => {
                    return { item: i };
                }),
            )("ingestFromStream_$item.description", async ({ item }) => {
                await ensureSetup();
                const stream = openItemStream(item);
                const table = tableNames[("streaming_stream" + "_" + item.description) as Table];
                try {
                    await streamingIngestClient.ingestFromStream(stream, item.ingestionPropertiesCallback(table));
                } catch (err) {
                    assert.fail(`Failed to ingest ${item.description} - ${util.format(err)}`);
                }
                await assertRowsCount(item, table as Table);
            });

            e2eTestEach(
                streamingTestItems.map((i) => {
                    return { item: i };
                }),
            )("ingestFromBlob_$item.description", async ({ item }) => {
                await ensureSetup();
                const blobUrl = await uploadToExportContainer(item.path);
                const table = tableNames[("streaming_blob" + "_" + item.description) as Table];
                try {
                    await streamingIngestClient.ingestFromBlob(blobUrl, item.ingestionPropertiesCallback(table));
                } catch (err) {
                    assert.fail(`Failed to ingest ${item.description} - ${util.format(err)}`);
                }
                await assertRowsCount(item, table as Table);
            });
        });

        describe("ManagedStreamingIngestClient", () => {
            e2eTestEach(
                streamingTestItems.map((i) => {
                    return { item: i };
                }),
            )("ingestFromFile_transientStreamingFailureFallsBackToQueued_$item.description", async ({ item }) => {
                await ensureSetup();
                // Expect mocked client to retry stream after transient failure and succeed from queue with same stream
                const table = tableNames[("managed_mocked_file" + "_" + item.description) as Table];
                try {
                    await mockedManagedClient.ingestFromFile(item.path, item.ingestionPropertiesCallback(table));
                } catch (err) {
                    assert.fail(`Failed to ingest ${item.description} - ${util.format(err)}`);
                }
                await assertRowsCount(item, table as Table);
            });
            e2eTestEach(
                streamingTestItems.map((i) => {
                    return { item: i };
                }),
            )("ingestFromFile_$item.description", async ({ item }) => {
                await ensureSetup();
                const table = tableNames[("managed_file" + "_" + item.description) as Table];
                try {
                    await managedStreamingIngestClient.ingestFromFile(item.path, item.ingestionPropertiesCallback(table));
                } catch (err) {
                    assert.fail(`Failed to ingest ${item.description} - ${util.format(err)}`);
                }
                await assertRowsCount(item, table as Table);
            });
            e2eTestEach(
                streamingTestItems.map((i) => {
                    return { item: i };
                }),
            )("ingestFromStream_$item.description", async ({ item }) => {
                await ensureSetup();
                const stream = openItemStream(item);
                const table = tableNames[("managed_stream" + "_" + item.description) as Table];
                try {
                    await managedStreamingIngestClient.ingestFromStream(stream, item.ingestionPropertiesCallback(table));
                } catch (err) {
                    assert.fail(`Failed to ingest ${item.description} - ${util.format(err)}`);
                }
                await assertRowsCount(item, table as Table);
            });
            e2eTestEach(
                streamingTestItems.map((i) => {
                    return { item: i };
                }),
            )("ingestFromBlob_$item.description", async ({ item }) => {
                await ensureSetup();
                const blobUrl = await uploadToExportContainer(item.path);
                const table = tableNames[("managed_blob" + "_" + item.description) as Table];
                try {
                    await managedStreamingIngestClient.ingestFromBlob(blobUrl, item.ingestionPropertiesCallback(table));
                } catch (err) {
                    assert.fail(`Failed to ingest ${item.description} - ${util.format(err)}`);
                }
                await assertRowsCount(item, table as Table);
            });

            e2eTest("ingestFromBlob fails for a missing blob", async () => {
                await ensureSetup();
                const missingBlobUrl = (await getExportContainer()).getBlockBlobClient(`missing_${uuidv4()}.csv`).url;
                await assert.rejects(managedStreamingIngestClient.ingestFromBlob(missingBlobUrl, csvProps(scenarioTableNames.managed_permanent_error)));
            });

            e2eTest("rethrows a permanent streaming error without falling back to queued", async () => {
                await ensureSetup();
                const table = scenarioTableNames.managed_permanent_error;
                const result = await managedStreamingIngestClient.ingestFromStream(fs.createReadStream(csvItem.path), csvProps(table));
                assert.ok(!isQueuedResult(result), "A valid small stream should be ingested by streaming");

                // A missing mapping reference is a permanent error, so the client must not retry or queue it.
                const invalidProps = ingestionPropertiesWithMappingReference(table);
                invalidProps.ingestionMappingReference = `missing_mapping_${uuidv4().replace(/-/g, "")}`;
                await assert.rejects(
                    managedStreamingIngestClient.ingestFromStream(fs.createReadStream(getTestResourcePath("dataset.json")), invalidProps),
                    (err) => {
                        assert.ok(isPermanentKustoError(err), `Expected a permanent Kusto error, got ${util.format(err)}`);
                        return true;
                    },
                );
                await assertTableRowCount(table, csvItem.rows, "valid stream before a permanent failure");
            });

            e2eTest("fails without fallback when streaming is disabled on the table", async () => {
                await ensureSetup();
                await assert.rejects(
                    managedStreamingIngestClient.ingestFromFile(csvItem.path, csvProps(scenarioTableNames.managed_streaming_disabled)),
                    (err) => {
                        assert.ok(isPermanentKustoError(err), `Expected a permanent Kusto error, got ${util.format(err)}`);
                        return true;
                    },
                );
            });

            e2eTest("streams small files and queues files above the streaming size limit", async () => {
                await ensureSetup();
                const directory = fs.mkdtempSync(join(os.tmpdir(), "kusto-node-e2e-"));
                try {
                    const small = writeRepeatedCsv(directory, "small.csv", 600);
                    const large = writeRepeatedCsv(directory, "large.csv", 3000);
                    const maxStreamSize = 4 * 1024 * 1024;
                    assert.ok(small.size < maxStreamSize && large.size > maxStreamSize, `Unexpected file sizes ${small.size}, ${large.size}`);

                    const [smallResult, largeResult] = await Promise.all([
                        managedStreamingIngestClient.ingestFromFile(small.path, csvProps(scenarioTableNames.managed_size_small)),
                        managedStreamingIngestClient.ingestFromFile(large.path, csvProps(scenarioTableNames.managed_size_large)),
                    ]);
                    assert.ok(!isQueuedResult(smallResult), "A file below the streaming size limit should be streamed");
                    assert.ok(isQueuedResult(largeResult), "A file above the streaming size limit should be queued");

                    await assertTableRowCount(scenarioTableNames.managed_size_small, small.rows, "small file");
                    await assertTableRowCount(scenarioTableNames.managed_size_large, large.rows, "large file");
                } finally {
                    fs.rmSync(directory, { recursive: true, force: true });
                }
            });

            e2eTest("completes concurrent ingestFromStream calls and rejects new calls after close", async () => {
                await ensureSetup();
                const table = scenarioTableNames.managed_concurrent_stream;
                const ingestions = 10;
                const client = new ManagedStreamingIngestClient(engineKcsb, dmKcsb);
                try {
                    const results = await Promise.all(
                        Array.from({ length: ingestions }, () => client.ingestFromStream(fs.createReadStream(csvItem.path), csvProps(table))),
                    );
                    assert.strictEqual(results.length, ingestions);
                } finally {
                    client.close();
                }
                await assert.rejects(client.ingestFromStream(Buffer.from("1,2,3"), csvProps(table)), /Client is closed/);
                await assertTableRowCount(table, csvItem.rows * ingestions, "concurrent streams");
            });

            e2eTest("ingests files in parallel", async () => {
                await ensureSetup();
                const table = scenarioTableNames.managed_parallel_file;
                const ingestions = 10;
                await Promise.all(Array.from({ length: ingestions }, () => managedStreamingIngestClient.ingestFromFile(csvItem.path, csvProps(table))));
                await assertTableRowCount(table, csvItem.rows * ingestions, "parallel files");
            });
        });

        describe("QueryClient", () => {
            e2eTest("simple query returns the expected row count", async () => {
                await ensureSetup();
                const version = await queryClient.execute(databaseName, ".show version");
                assert.ok(version.primaryResults[0].toJSON().data.length > 0, ".show version returned no rows");

                const result = await queryClient.executeQuery(databaseName, "datatable(a:int)[1, 2, 3] | where a > 1 | summarize Count = count()");
                assert.strictEqual(result.primaryResults[0].toJSON<{ Count: number }>().data[0].Count, 2);
            });

            // Node has no typed nulls, so the null is sent as a typed CSL literal; a raw JSON null is rejected by the service.
            e2eTestEach([
                {
                    type: "datetime",
                    query: "datatable(b:datetime)[datetime(2020-01-01), datetime(2020-01-01 00:30), datetime(2019-01-01), datetime(2021-01-01), datetime(2022-01-01)] | where abs(coalesce(nullableParameter, datetime(2020-01-01)) - b) > 1h | count",
                    expected: 3,
                },
                { type: "timespan", query: "datatable(b:timespan)[30m, 2h, 3h] | where coalesce(nullableParameter, 1h) < b | count", expected: 2 },
                { type: "bool", query: "datatable(b:bool)[true, false, true] | where b or coalesce(nullableParameter, false) | count", expected: 2 },
                {
                    type: "int",
                    query: "datatable(a:int)[1, 2, int(null)] | where isnotnull(a) and isnull(nullableParameter) | summarize Count = dcount(a)",
                    expected: 2,
                },
                { type: "long", query: "datatable(b:long)[-1, 1, 2] | where b > coalesce(nullableParameter, long(0)) | count", expected: 2 },
                {
                    type: "guid",
                    query: "datatable(b:guid)[guid(11111111-1111-1111-1111-111111111111), guid(22222222-2222-2222-2222-222222222222), guid(33333333-3333-3333-3333-333333333333)] | where b != coalesce(nullableParameter, guid(11111111-1111-1111-1111-111111111111)) | count",
                    expected: 2,
                },
                { type: "real", query: "datatable(b:real)[-1.5, 1.5, 2.5] | where b > coalesce(nullableParameter, 0.0) | count", expected: 2 },
            ])("null $type query parameter", async ({ type, query, expected }) => {
                await ensureSetup();
                const properties = new ClientRequestProperties();
                properties.setParameter("nullableParameter", `${type}(null)`);
                const result = await queryClient.executeQuery(databaseName, `declare query_parameters(nullableParameter:${type}); ${query}`, properties);
                assert.strictEqual(result.primaryResults[0].toJSON<{ Count: number }>().data[0].Count, expected);
            });

            e2eTest("General BadRequest", async () => {
                await ensureSetup();
                try {
                    await queryClient.executeQuery(databaseName, "invalidSyntax ");
                } catch (ex) {
                    const exTyped = ex as { request: unknown; config: { headers: { [k: string]: string } } };
                    assert.strictEqual(exTyped.request, undefined);
                    assert.strictEqual(exTyped.config.headers.Authorization, "<REDACTED>");
                    return;
                }
                assert.fail(`General BadRequest`);
            });

            e2eTest("PartialQueryFailure", async () => {
                await ensureSetup();
                try {
                    await queryClient.executeQuery(databaseName, "invalidSyntax ");
                } catch (ex) {
                    return;
                }
                assert.fail(`Didn't throw PartialQueryFailure`);
            });
        });
    });

    describe("Mgmt Parsing", () => {
        e2eTest("Parse .show tables correctly", async () => {
            await ensureSetup();
            const result = await queryClient.execute(databaseName, ".show tables | project TableName, DatabaseName");
            expect(result.tables.length).toBeGreaterThan(0);
            expect(result.primaryResults.length).toBe(1);
            expect(result.primaryResults[0].columns.map((c) => c.name)).toEqual(["TableName", "DatabaseName"]);
        });

        e2eTest("Parse .show database correctly", async () => {
            await ensureSetup();
            const result = await queryClient.execute(databaseName, `.show database ${databaseName}  policy retention | project ChildEntities, EntityType`);
            expect(result.tables.length).toBeGreaterThan(0);
            expect(result.primaryResults.length).toBe(1);
            expect(result.primaryResults[0].columns.map((c) => c.name)).toEqual(["ChildEntities", "EntityType"]);
        });

        e2eTest("show database principals includes the test principal", async () => {
            await ensureSetup();
            const expectedPrincipal = await getExpectedPrincipal();
            const result = await queryClient.execute(databaseName, `.show database ${databaseName} principals`);
            const principals = result.primaryResults[0].toJSON<{ PrincipalFQN: string }>().data.map((p) => p.PrincipalFQN);
            assert.ok(
                principals.some((p) => p?.toLowerCase() === expectedPrincipal.toLowerCase()),
                `Expected ${expectedPrincipal} in the database principals. If access is granted via a group, set E2E_EXPECTED_PRINCIPAL. Found: ${principals.join(", ")}`,
            );
        });
    });

    const assertRowsCount = async (testItem: TestDataItem, table: string) => {
        await assertTableRowCount(table, testItem.rows, testItem.description);
        if (testItem.verifyDynamicColumn) {
            const result = await queryClient.execute(databaseName, `${table} | where rownumber == 1 | project RowId = tolong(xdynamicWithNulls.rowId)`);
            const rowIds = result.primaryResults[0].toJSON<{ RowId: number | null }>().data.map((r) => r.RowId);
            assert.deepStrictEqual(rowIds, [1], `${testItem.description}: xdynamicWithNulls was not parsed as JSON in ${table}`);
        }
    };

    const assertTableRowCount = async (table: string, expected: number, description: string) => {
        let count = 0;
        // Timeout = 3 min
        for (let i = 0; i < 60; i++) {
            let results;
            try {
                results = await queryClient.execute(databaseName!, `${table} | count `);
            } catch (ex) {
                continue;
            }

            const row = results.primaryResults[0].toJSON<{ Count: number }>().data[0];

            count = row.Count;
            if (count >= expected) {
                break;
            }
            await sleep(1000);
        }
        assert.strictEqual(count, expected, `Failed to ingest ${description} - '${count}' rows ingested, expected '${expected}'`);
        console.log(`${description} - '${count}' rows ingested, expected '${expected}'`);
    };
};

main();
