import { byteChunkSize } from "@party-stack/ontology-storage/blobs";
import {
    byteSource,
    type ByteInput,
    byteIO,
    type BlobBytesService,
    type ByteSource,
} from "@party-stack/runtime";
import { Cause, Effect, Stream } from "effect";
import { Directory, File, FileMode, Paths } from "expo-file-system";
import { hashStorageName } from "./hashStorageName.js";

export interface ExpoFileSystemBlobBytesStoreOptions {
    directoryName: string;
}

// Expo's default file stream pulls 1 KiB at a time. Read one attachment
// frame per pull and scope the handle to each consumption, including early exit.
function fileSource(file: File): ByteSource {
    const size = file.size;
    return {
        size: Number.isSafeInteger(size) && size >= 0 ? size : undefined,
        type: file.type,
        name: file.name,
        stream: Stream.unwrap(
            Effect.gen(function* () {
                const handle = yield* Effect.acquireRelease(
                    Effect.try(() => file.open(FileMode.ReadOnly)),
                    (open) => Effect.sync(() => open.close())
                );
                return Stream.fromEffectRepeat(
                    Effect.flatMap(
                        Effect.try(() => handle.readBytes(byteChunkSize)),
                        (bytes) => (bytes.length ? Effect.succeed(bytes) : Cause.done())
                    )
                );
            })
        ),
    };
}

export class ExpoFileSystemBlobBytesStore implements BlobBytesService {
    #directoryName: string;

    readonly write = (id: string, value: ByteInput) => byteIO((signal) => this.#write(id, value, signal));
    readonly read = (id: string) =>
        Effect.tryPromise(async () => {
            const file = await this.#read(id);
            return file && fileSource(file);
        });
    /** A native consumer may use the file in place while storage retains this key. */
    readonly localUri = (id: string) => Effect.tryPromise(async () => (await this.#read(id))?.uri);
    readonly delete = (id: string) => Effect.tryPromise(() => this.#delete(id));
    readonly clear = () => Effect.tryPromise(() => this.#clear());

    constructor(options: ExpoFileSystemBlobBytesStoreOptions) {
        this.#directoryName = options.directoryName;
    }

    async #write(id: string, input: ByteInput, signal?: AbortSignal): Promise<void> {
        const file = await this.#file(id);
        file.create({ intermediates: true, overwrite: true });
        try {
            await Stream.toReadableStream(byteSource(input).stream).pipeTo(file.writableStream(), { signal });
        } catch (error) {
            if (file.exists) file.delete();
            throw error;
        }
    }

    async #read(id: string): Promise<File | undefined> {
        const file = await this.#file(id);
        return file.exists ? file : undefined;
    }

    #delete(id: string): Promise<void> {
        return Promise.resolve().then(async () => {
            const file = await this.#file(id);
            if (file.exists) file.delete();
        });
    }

    #clear(): Promise<void> {
        return Promise.resolve().then(() => {
            const directory = new Directory(Paths.document, this.#directoryName);
            if (directory.exists) directory.delete();
        });
    }

    #directory(): Directory {
        const directory = new Directory(Paths.document, this.#directoryName);
        directory.create({ idempotent: true, intermediates: true });
        return directory;
    }

    #file(id: string): Promise<File> {
        return hashStorageName(id).then((name) => new File(this.#directory(), name));
    }
}
