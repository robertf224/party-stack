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
        // Expo derives the type from the extension. Hashed filenames have none, and native then
        // returns null despite the declared string. The filename itself is a storage detail:
        // reporting it as the name would give unnamed attachments one they never had.
        type: file.type || "application/octet-stream",
        stream: Stream.unwrap(
            Effect.gen(function* () {
                const handle = yield* Effect.acquireRelease(
                    Effect.try(() => file.open(FileMode.ReadOnly)),
                    // A failed close loses no bytes, so it must not replace the read's own result.
                    (open) => Effect.try(() => open.close()).pipe(Effect.ignore)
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
    /** The file for a storage key, for native readers that use it in place. It takes no lease:
     * the URI is only good while storage retains this key, which the caller must check. */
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

    /** Only `#write` creates the directory, through `intermediates`. Lookups leave it missing. */
    #file(id: string): Promise<File> {
        return hashStorageName(id).then(
            (name) => new File(new Directory(Paths.document, this.#directoryName), name)
        );
    }
}
