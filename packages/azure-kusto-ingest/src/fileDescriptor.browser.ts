// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import pako from "pako";
import { AbstractDescriptor, CompressionType, FileDescriptorBase, shouldCompressFileByExtension } from "./descriptors.js";
import { IngestionPropertiesInput, shouldCompressFileByFormat } from "./ingestionProperties.js";

export interface PreparedBlob {
    readonly blob: Blob;
    readonly size: number | null;
    readonly sourceId: string | null;
}

export class FileDescriptor extends AbstractDescriptor implements FileDescriptorBase {
    zipped: boolean;
    compressionType: CompressionType;
    shouldNotCompress: boolean;
    cleanupTmp?: () => Promise<void>;
    private _hasSizeHint: boolean;
    private readonly _preparations = new WeakMap<Promise<Blob>, Promise<PreparedBlob>>();

    constructor(
        readonly file: Blob,
        sourceId: string | null = null,
        size: number | null = null,
        compressionType: CompressionType = CompressionType.None,
        readonly extension?: string,
        readonly name?: string,
    ) {
        super(sourceId, size || file.size);
        this._hasSizeHint = size !== null && size > 0;
        let currentSize = this.size;
        Object.defineProperty(this, "size", {
            configurable: true,
            enumerable: true,
            get: () => currentSize,
            set: (value: number | null) => {
                currentSize = value;
                this._hasSizeHint = value !== null && value > 0;
            },
        });
        this.compressionType = compressionType;
        this.zipped = compressionType !== CompressionType.None || this.extension === ".gz" || this.extension === ".zip";
        this.shouldNotCompress = !shouldCompressFileByExtension(this.extension);
    }

    prepare(ingestionProperties?: IngestionPropertiesInput): Promise<Blob> {
        const prepared = this._prepareBlob(ingestionProperties);
        const blob = prepared.then((result) => result.blob);
        this._preparations.set(blob, prepared);
        return blob;
    }

    /** Custom async prepare hooks should return their own metadata here when sharing a descriptor concurrently. */
    async prepareForUpload(ingestionProperties?: IngestionPropertiesInput): Promise<PreparedBlob> {
        const operation = this.prepare(ingestionProperties);
        const prepared = this._preparations.get(operation);
        const blob = await operation;
        return prepared ?? { blob, size: this.size, sourceId: this.sourceId };
    }

    private async _prepareBlob(ingestionProperties?: IngestionPropertiesInput): Promise<PreparedBlob> {
        if (this.zipped && !this._hasSizeHint) {
            // The constructor's Blob-size fallback is not a raw-size hint for compressed input.
            this.size = null;
        }
        this._calculateSize(this.file.size, this.zipped);
        const size = this.size;
        const sourceId = this.sourceId;

        const shouldNotCompressByFormat = !shouldCompressFileByFormat(ingestionProperties);
        if (this.zipped || this.shouldNotCompress || shouldNotCompressByFormat) {
            return { blob: this.file, size, sourceId };
        }

        const gzipped = pako.gzip(await this.file.arrayBuffer());
        return { blob: new Blob([gzipped]), size, sourceId };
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
