// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import pako from "pako";
import { AbstractDescriptor, CompressionType, FileDescriptorBase, shouldCompressFileByExtension } from "./descriptors.js";
import { IngestionPropertiesInput, shouldCompressFileByFormat } from "./ingestionProperties.js";

export class FileDescriptor extends AbstractDescriptor implements FileDescriptorBase {
    size: number | null;
    zipped: boolean;
    compressionType: CompressionType;
    shouldNotCompress: boolean;
    cleanupTmp?: () => Promise<void>;

    constructor(
        readonly file: Blob,
        sourceId: string | null = null,
        size: number | null = null,
        compressionType: CompressionType = CompressionType.None,
        readonly extension?: string,
        readonly name?: string,
    ) {
        super(sourceId);
        this.compressionType = compressionType;
        this.size = size || file.size;
        this.zipped = compressionType !== CompressionType.None || this.extension === ".gz" || this.extension === ".zip";
        this.shouldNotCompress = !shouldCompressFileByExtension(this.extension);
    }

    async prepare(ingestionProperties?: IngestionPropertiesInput): Promise<Blob> {
        const shouldNotCompressByFormat = !shouldCompressFileByFormat(ingestionProperties);
        if (!this.zipped && !this.shouldNotCompress && !shouldNotCompressByFormat) {
            try {
                const gzipped = pako.gzip(await this.file.arrayBuffer());
                return new Blob([gzipped]);
            } catch (e) {
                // Ignore - return the file itself
            }
        }

        return this.file;
    }

    async cleanup(): Promise<void> {
        if (this.cleanupTmp) {
            await this.cleanupTmp();
        }
    }

    getCompressionSuffix(ingestionProperties?: IngestionPropertiesInput) {
        if (this.compressionType) {
            return `.${this.compressionType}`;
        }
        // Kusto picks the decompression from the blob extension, so keep the archive extension when a custom name drops it.
        // Without a name, the blob name is built from the extension itself.
        if (this.zipped) {
            return !this.name || this.name.toLowerCase().endsWith(this.extension!) ? "" : this.extension!;
        }
        // Only add ".gz" when prepare() gzips the file.
        return this.shouldNotCompress || !shouldCompressFileByFormat(ingestionProperties) ? "" : ".gz";
    }
}
