import { Context, type Effect, type Option, type Scope, type Stream } from "effect";
import type { Unavailable } from "./Errors.js";
import type { Collected, IndexSettings, Lookup, Publication } from "./SqlIndex.js";

/** Writes one object in pieces, for bodies of unknown length. */
export interface ObjectWriter {
    readonly write: (chunk: Uint8Array) => Effect.Effect<void, Unavailable>;
    /** Finishes the object and returns its size. */
    readonly close: Effect.Effect<number, Unavailable>;
}

export interface StoredObject {
    readonly size: number;
    readonly body: Stream.Stream<Uint8Array, Unavailable>;
}

/** Object storage for blobs and large values. Names are already scoped to a project. */
export class ObjectStore extends Context.Service<
    ObjectStore,
    {
        /** Starts an object. Closing the scope before `close` abandons it. */
        readonly upload: (name: string) => Effect.Effect<ObjectWriter, Unavailable, Scope.Scope>;
        readonly put: (name: string, bytes: Uint8Array) => Effect.Effect<void, Unavailable>;
        readonly get: (name: string) => Effect.Effect<Option.Option<StoredObject>, Unavailable>;
        readonly getBytes: (name: string) => Effect.Effect<Option.Option<Uint8Array>, Unavailable>;
        readonly delete: (names: ReadonlyArray<string>) => Effect.Effect<void, Unavailable>;
    }
>()("@party-stack/vite-plus-remote-cache/Storage/ObjectStore") {}

/** Each project's entry index. A project's operations are serialized. */
export class CacheIndex extends Context.Service<
    CacheIndex,
    {
        readonly lookup: (
            project: string,
            key: Uint8Array,
            secondaryKey: Uint8Array,
            settings: IndexSettings
        ) => Effect.Effect<Lookup | undefined, Unavailable>;
        readonly publish: (
            project: string,
            publication: Publication,
            settings: IndexSettings
        ) => Effect.Effect<void, Unavailable>;
    }
>()("@party-stack/vite-plus-remote-cache/Storage/CacheIndex") {}

/** Names a project's object, so projects never share object names. */
export const projectObject = (project: string, name: string) => `${project}/${name}`;

export type { Collected, IndexSettings, Lookup, Publication };
