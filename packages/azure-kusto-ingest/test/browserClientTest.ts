// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/* eslint-disable no-console */

import assert from "assert";
import IngestClient from "../src/ingestClient.browser.js";
import sinon from "sinon";
import { BlobDescriptor, CompressionType } from "../src/descriptors.js";
import { FileDescriptor, PreparedBlob } from "../src/fileDescriptor.browser.js";
import { DataFormat, IngestionPropertiesInput } from "../src/ingestionProperties.js";
import { gunzipSync, gzipSync } from "zlib";
import pako from "pako";

describe("Kcsb", () => {
    describe("queued file preparation", () => {
        let sandbox: sinon.SinonSandbox;
        let client: IngestClient;

        beforeEach(() => {
            sandbox = sinon.createSandbox();
            client = new IngestClient("https://cluster.kusto.windows.net", { table: "table", database: "db" });
        });

        afterEach(() => {
            sandbox.restore();
            client.close();
        });

        it.each([null, 1234])("compresses a real Blob and queues raw-size hint %s", async (size) => {
            const input = new Blob(["value\n123\n"]);
            const descriptor = new FileDescriptor(input, null, size);
            assert.strictEqual(descriptor.size, size ?? input.size);
            const queued = sandbox.stub(client, "ingestFromBlob").resolves();
            const upload = sandbox.stub(client, "uploadToBlobWithRetry").resolves("https://storage.blob.core.windows.net/container/file.csv.gz");

            await client.ingestFromFile(descriptor);

            sandbox.assert.calledOnce(upload);
            sandbox.assert.calledOnce(queued);
            const uploaded = upload.firstCall.args[0];
            assert.ok(uploaded instanceof Blob);
            assert.deepStrictEqual(gunzipSync(Buffer.from(await uploaded.arrayBuffer())), Buffer.from(await input.arrayBuffer()));
            const blobDescriptor = queued.firstCall.args[0];
            assert.ok(blobDescriptor instanceof BlobDescriptor);
            assert.strictEqual(blobDescriptor.size, size ?? input.size);
        });

        it.each([CompressionType.None, CompressionType.GZIP])("captures prepared metadata before uploading a %s Blob", async (compressionType) => {
            const input = new Blob([new Uint8Array(gzipSync("value\n123\n"))]);
            const descriptor = new FileDescriptor(input, null, null, compressionType);
            const sourceId = descriptor.sourceId;
            sandbox.stub(client, "uploadToBlobWithRetry").callsFake(() => {
                descriptor.size = 1234;
                descriptor.sourceId = "848aedc3-f0e3-48ba-917b-066725bcd862";
                return Promise.resolve("https://storage.blob.core.windows.net/container/file");
            });
            const queued = sandbox.stub(client, "ingestFromBlob").resolves();

            await client.ingestFromFile(descriptor);

            const blob = queued.firstCall.args[0];
            assert.ok(blob instanceof BlobDescriptor);
            assert.strictEqual(blob.size, input.size * (compressionType === CompressionType.None ? 1 : 11));
            assert.strictEqual(blob.sourceId, sourceId);
            assert.strictEqual(descriptor.size, 1234);
        });

        it.each([false, true])("keeps overlapping browser preparations' metadata separate (wrapped prepare: %s)", async (wrapped) => {
            const input = new Blob(["value\n123\n"]);
            const content = await input.arrayBuffer();
            const descriptor = new FileDescriptor(input, null, 1234);
            const sourceIds = [descriptor.sourceId, "848aedc3-f0e3-48ba-917b-066725bcd862"];
            const release = [sinon.promise<ArrayBuffer>(), sinon.promise<ArrayBuffer>()];
            if (wrapped) {
                sandbox.spy(descriptor, "prepare");
            }
            const read = sandbox.stub(input, "arrayBuffer");
            read.onFirstCall().returns(release[0]);
            read.onSecondCall().returns(release[1]);
            sandbox.stub(client, "uploadToBlobWithRetry").resolves("https://storage.blob.core.windows.net/container/file");
            const queued = sandbox.stub(client, "ingestFromBlob").resolves();
            const operations: Promise<unknown>[] = [];

            try {
                operations.push(client.ingestFromFile(descriptor));
                descriptor.size = 5678;
                descriptor.sourceId = sourceIds[1];
                operations.push(client.ingestFromFile(descriptor));
                for (const gate of release) {
                    void gate.resolve(content);
                }
                await Promise.all(operations);

                for (let index = 0; index < operations.length; index++) {
                    const blob = queued.getCall(index).args[0];
                    assert.ok(blob instanceof BlobDescriptor);
                    assert.strictEqual(blob.size, index === 0 ? 1234 : 5678);
                    assert.strictEqual(blob.sourceId, sourceIds[index]);
                }
            } finally {
                for (const gate of release) {
                    if (gate.status === "pending") {
                        void gate.resolve(content);
                    }
                }
                await Promise.allSettled(operations);
            }
        });

        it.each([false, true])("preserves legacy custom browser preparation and its assigned metadata (delegating: %s)", async (delegates) => {
            const input = new Blob(["value\n123\n"]);
            const sourceId = "848aedc3-f0e3-48ba-917b-066725bcd862";
            class CustomDescriptor extends FileDescriptor {
                async prepare(props?: IngestionPropertiesInput): Promise<Blob> {
                    const prepared = delegates ? await super.prepare(props) : input;
                    this.size = 4321;
                    this.sourceId = sourceId;
                    return prepared;
                }
            }
            const descriptor = new CustomDescriptor(input);
            const prepare = sandbox.spy(descriptor, "prepare");
            sandbox.stub(client, "uploadToBlobWithRetry").resolves("https://storage.blob.core.windows.net/container/file");
            const queued = sandbox.stub(client, "ingestFromBlob").resolves();

            await client.ingestFromFile(descriptor);

            sandbox.assert.calledOnce(prepare);
            sandbox.assert.calledOn(prepare, descriptor);
            const blob = queued.firstCall.args[0];
            assert.ok(blob instanceof BlobDescriptor);
            assert.strictEqual(blob.size, 4321);
            assert.strictEqual(blob.sourceId, sourceId);
        });

        it("honors operation-owned metadata returned by custom asynchronous browser preparations", async () => {
            const input = new Blob(["value\n123\n"]);
            const release = [sinon.promise<void>(), sinon.promise<void>()];
            const sourceIds = ["848aedc3-f0e3-48ba-917b-066725bcd862", "c0f1ccbb-520d-43e5-a292-09eb97399297"];
            let preparations = 0;
            class CustomDescriptor extends FileDescriptor {
                async prepareForUpload(): Promise<PreparedBlob> {
                    const index = preparations++;
                    await release[index];
                    return { blob: input, size: index === 0 ? 1234 : 5678, sourceId: sourceIds[index] };
                }
            }
            const descriptor = new CustomDescriptor(input);
            const upload = sandbox.stub(client, "uploadToBlobWithRetry").resolves("https://storage.blob.core.windows.net/container/file");
            const queued = sandbox.stub(client, "ingestFromBlob").resolves();
            const operations: Promise<unknown>[] = [];

            try {
                operations.push(client.ingestFromFile(descriptor), client.ingestFromFile(descriptor));
                for (const gate of release) {
                    void gate.resolve(undefined);
                }
                await Promise.all(operations);

                for (let index = 0; index < operations.length; index++) {
                    const blob = queued.getCall(index).args[0];
                    assert.ok(blob instanceof BlobDescriptor);
                    assert.strictEqual(blob.size, index === 0 ? 1234 : 5678);
                    assert.strictEqual(blob.sourceId, sourceIds[index]);
                    assert.ok(upload.getCall(index).args[1].includes(sourceIds[index]));
                }
            } finally {
                for (const gate of release) {
                    if (gate.status === "pending") {
                        void gate.resolve(undefined);
                    }
                }
                await Promise.allSettled(operations);
            }
        });

        it.each([
            { name: "plain", size: null, compressionType: CompressionType.None, format: DataFormat.CSV },
            { name: "positive size hint", size: 1234, compressionType: CompressionType.None, format: DataFormat.CSV },
            { name: "compressed", size: null, compressionType: CompressionType.GZIP, format: DataFormat.CSV },
            { name: "binary", size: null, compressionType: CompressionType.None, format: DataFormat.AVRO },
        ])("rejects an empty Blob ($name) before uploading or queuing", async ({ size, compressionType, format }) => {
            const upload = sandbox.stub(client, "uploadToBlobWithRetry").resolves("https://storage.blob.core.windows.net/container/file");
            const queued = sandbox.stub(client, "ingestFromBlob").resolves();
            const descriptor = new FileDescriptor(new Blob([]), null, size, compressionType);

            await assert.rejects(client.ingestFromFile(descriptor, { format }), /Empty file/);

            sandbox.assert.notCalled(upload);
            sandbox.assert.notCalled(queued);
        });

        it.each(["read", "gzip"])("propagates a Blob %s failure without uploading or queuing", async (operation) => {
            const input = new Blob(["value\n123\n"]);
            const error = new Error(`Failed to ${operation}`);
            if (operation === "read") {
                sandbox.stub(input, "arrayBuffer").rejects(error);
            } else {
                sandbox.stub(pako, "gzip").throws(error);
            }
            const upload = sandbox.stub(client, "uploadToBlobWithRetry").resolves("https://storage.blob.core.windows.net/container/file");
            const queued = sandbox.stub(client, "ingestFromBlob").resolves();

            await assert.rejects(client.ingestFromFile(input), (actual) => actual === error);

            sandbox.assert.notCalled(upload);
            sandbox.assert.notCalled(queued);
        });

        it.each(["default", "zero", "explicit"] as const)("queues raw size for an already-compressed Blob with a %s hint", async (hint) => {
            const input = new Blob([new Uint8Array(gzipSync("value\n123\n"))]);
            const size = hint === "default" ? null : hint === "zero" ? 0 : input.size;
            const descriptor = new FileDescriptor(input, null, size, CompressionType.GZIP);
            assert.strictEqual(descriptor.size, size || input.size);
            const upload = sandbox.stub(client, "uploadToBlobWithRetry").resolves("https://storage.blob.core.windows.net/container/file.csv.gz");
            const queued = sandbox.stub(client, "ingestFromBlob").resolves();

            await client.ingestFromFile(descriptor);

            assert.strictEqual(upload.firstCall.args[0], input);
            const blobDescriptor = queued.firstCall.args[0];
            assert.ok(blobDescriptor instanceof BlobDescriptor);
            assert.strictEqual(blobDescriptor.size, descriptor.size);
            if (hint === "explicit") {
                assert.strictEqual(blobDescriptor.size, size);
            } else {
                assert.ok(blobDescriptor.size !== null && blobDescriptor.size > input.size);
            }
            assert.strictEqual(await descriptor.prepare(), input);
            assert.strictEqual(descriptor.size, blobDescriptor.size);
        });

        it.each([false, true])("preserves an assigned raw-size hint after prior preparation: %s", async (prepareFirst) => {
            const input = new Blob([new Uint8Array(gzipSync("value\n123\n"))]);
            const descriptor = new FileDescriptor(input, null, null, CompressionType.GZIP);
            if (prepareFirst) {
                await descriptor.prepare();
            }
            descriptor.size = input.size;
            sandbox.stub(client, "uploadToBlobWithRetry").resolves("https://storage.blob.core.windows.net/container/file.csv.gz");
            const queued = sandbox.stub(client, "ingestFromBlob").resolves();

            await client.ingestFromFile(descriptor);

            const blobDescriptor = queued.firstCall.args[0];
            assert.ok(blobDescriptor instanceof BlobDescriptor);
            assert.strictEqual(blobDescriptor.size, input.size);
            assert.strictEqual(await descriptor.prepare(), input);
            assert.strictEqual(descriptor.size, input.size);
        });

        it("does not compress or inflate the raw size of uncompressed binary data", async () => {
            const input = new Blob(["uncompressed binary data"]);
            const upload = sandbox.stub(client, "uploadToBlobWithRetry").resolves("https://storage.blob.core.windows.net/container/file.avro");
            const queued = sandbox.stub(client, "ingestFromBlob").resolves();

            await client.ingestFromFile(input, { format: DataFormat.AVRO });

            assert.strictEqual(upload.firstCall.args[0], input);
            const blobDescriptor = queued.firstCall.args[0];
            assert.ok(blobDescriptor instanceof BlobDescriptor);
            assert.strictEqual(blobDescriptor.size, input.size);
        });
    });

    it.concurrent("auto correct from query endpoint", () => {
        const client = new IngestClient("https://somecluster.kusto.windows.net");
        assert.strictEqual(
            client.resourceManager.kustoClient.cluster,
            "https://ingest-somecluster.kusto.windows.net",
            "Kusto cluster URL does not match expected value",
        );
    });
    it.concurrent("auto correct from ingestion endpoint", () => {
        const client = new IngestClient("https://ingest-somecluster.kusto.windows.net");
        assert.strictEqual(
            client.resourceManager.kustoClient.cluster,
            "https://ingest-somecluster.kusto.windows.net",
            "Kusto cluster URL does not match expected value",
        );
    });
});
