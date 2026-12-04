// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import zlib from "zlib";
import pathlib from "path";
import fs from "fs";
import { file as tmpFile } from "tmp-promise";
import { PassThrough } from "stream";
import { pipeline } from "stream/promises";
import { AsyncLocalStorage } from "async_hooks";
import { AbstractDescriptor, CompressionType, FileDescriptorBase, shouldCompressFileByExtension } from "./descriptors.js";
import { IngestionPropertiesInput, shouldCompressFileByFormat } from "./ingestionProperties.js";

export interface PreparedFile {
    readonly path: string;
    readonly size: number | null;
    readonly cleanup: () => Promise<void>;
}

interface FilePreparation {
    readonly descriptor: FileDescriptor;
    readonly files: Map<string, PreparedFile>;
    size?: number | null;
}

// Custom hooks may await and delegate to super; ownership must follow those calls.
const currentPreparation = new AsyncLocalStorage<FilePreparation>();

const onceCleanup = (cleanup: () => Promise<void>): (() => Promise<void>) => {
    let promise: Promise<void> | undefined;
    return () => (promise ??= cleanup());
};

const cleanupPreparedFiles = async (files: Map<string, PreparedFile>): Promise<void> => {
    await Promise.all(
        [...files.values()].map(async (file) => {
            await file.cleanup();
            files.delete(file.path);
        }),
    );
};

/**
 * Describes a file to be ingested. Use string to describe a local path in Node.JS and Blob object in browsers
 */
export class FileDescriptor extends AbstractDescriptor implements FileDescriptorBase {
    zipped: boolean;
    compressionType: CompressionType;
    shouldNotCompress: boolean;
    cleanupTmp?: () => Promise<void>;
    private readonly _preparedFiles = new Map<string, PreparedFile>();
    private _sizeHint: number | null;
    private _currentSize: number | null;
    private _sizeHintVersion = 0;

    constructor(
        /**
         * Use string in Node.JS and Blob in browser
         */
        readonly file: string | Blob,
        sourceId: string | null = null,
        size: number | null = null,
        compressionType: CompressionType = CompressionType.None,
        readonly extension?: string, // Extracted from file name by default
        readonly name?: string, // Extracted from file name by default
    ) {
        super(sourceId, size);
        this._sizeHint = size;
        this._currentSize = size;
        Object.defineProperty(this, "size", {
            configurable: true,
            enumerable: true,
            get: () => this._currentSize,
            set: (value: number | null) => {
                this._currentSize = value;
                this._sizeHint = value;
                this._sizeHintVersion++;
                const preparation = this._getPreparation();
                if (preparation) {
                    preparation.size = value;
                }
            },
        });
        this.compressionType = compressionType;
        this.name = name ? name : pathlib.basename(this.file as string);
        this.extension = extension ? extension : pathlib.extname(this.file as string).toLowerCase();

        this.zipped = compressionType !== CompressionType.None || this.extension === ".gz" || this.extension === ".zip";
        this.shouldNotCompress = !shouldCompressFileByExtension(this.extension);
    }

    async _gzip(): Promise<string> {
        return this._rememberPreparedFile(await this._prepareFile(true));
    }

    private async _prepareFile(compress: boolean): Promise<PreparedFile> {
        const sizeHint = this._sizeHint;
        const sizeHintVersion = this._sizeHintVersion;
        const zipped = this.zipped;
        let cleanup: (() => Promise<void>) | undefined;
        try {
            const file = await fs.promises.open(this.file as string, "r");
            try {
                // Some procfs values can only be read once, so probe with a full stream-sized chunk.
                const firstChunk = Buffer.alloc(64 * 1024);
                const { bytesRead } = await file.read(firstChunk);
                if (bytesRead === 0) {
                    this._getRawSize(0, zipped, sizeHint);
                }

                const temporary = await tmpFile({ postfix: compress ? ".gz" : this.extension, keep: false });
                cleanup = onceCleanup(temporary.cleanup);

                const input = file.createReadStream({ autoClose: false });
                const prefixed = new PassThrough();
                // Preserve the probe chunk without reopening a possibly non-seekable input.
                prefixed.write(firstChunk.subarray(0, bytesRead));
                const output = fs.createWriteStream(temporary.path);
                if (compress) {
                    await pipeline(input, prefixed, zlib.createGzip(), output);
                } else {
                    await pipeline(input, prefixed, output);
                }
                const size = this._getRawSize(bytesRead + input.bytesRead, zipped, sizeHint);
                if (this._sizeHintVersion === sizeHintVersion) {
                    this._currentSize = size;
                }
                return { path: temporary.path, size, cleanup };
            } finally {
                await file.close();
            }
        } catch (error) {
            await cleanup?.();
            throw error;
        }
    }

    private _getPreparation(): FilePreparation | undefined {
        const preparation = currentPreparation.getStore();
        return preparation?.descriptor === this ? preparation : undefined;
    }

    private _rememberPreparedFile(prepared: PreparedFile): string {
        const preparation = this._getPreparation();
        const files = preparation?.files ?? this._preparedFiles;
        files.set(prepared.path, prepared);
        if (preparation) {
            preparation.size = prepared.size;
        }
        this.cleanupTmp = () => cleanupPreparedFiles(this._getPreparation()?.files ?? this._preparedFiles);
        return prepared.path;
    }

    async prepare(ingestionProperties?: IngestionPropertiesInput): Promise<string> {
        const shouldNotCompressByFormat = !shouldCompressFileByFormat(ingestionProperties);
        const compress = !this.zipped && !this.shouldNotCompress && !shouldNotCompressByFormat;

        return compress ? this._gzip() : this._rememberPreparedFile(await this._prepareFile(false));
    }

    /** Keeps preparation and cleanup hooks scoped to this upload's SDK resources. */
    async prepareForUpload(ingestionProperties?: IngestionPropertiesInput): Promise<PreparedFile> {
        const preparation: FilePreparation = { descriptor: this, files: new Map() };
        const cleanup = onceCleanup(() =>
            currentPreparation.run(preparation, async () => {
                try {
                    await this.cleanup();
                } finally {
                    await cleanupPreparedFiles(preparation.files);
                }
            }),
        );

        return currentPreparation.run(preparation, async () => {
            try {
                const path = await this.prepare(ingestionProperties);
                return { path, size: preparation.size === undefined ? this.size : preparation.size, cleanup };
            } catch (error) {
                await cleanup();
                throw error;
            }
        });
    }

    async cleanup(): Promise<void> {
        if (this.cleanupTmp) {
            await this.cleanupTmp();
        }
    }

    getCompressionSuffix() {
        return this.compressionType ? `.${this.compressionType}` : ".gz";
    }
}
