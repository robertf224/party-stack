import { Effect } from "effect";
import { Unavailable } from "../Errors.js";
import {
    makeSqlIndex,
    type IndexSettings,
    type Lookup,
    type Publication,
    type SqlDriver,
    type SqlValue,
} from "../SqlIndex.js";
import { CacheIndex, projectObject } from "../Storage.js";
import { makeR2ObjectStore } from "./R2ObjectStore.js";
import type { R2Bucket, SqlStorageValue } from "@cloudflare/workers-types";

/*
 * Each project's index lives in its own Durable Object, named by the project, so a
 * project's operations are serialized without locks. Messages to it carry bytes as base64,
 * because Alchemy's Durable Object bridge returns results as JSON.
 */

const toBase64 = (bytes: Uint8Array) => {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000)
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
};
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

export type WireLookup =
    | {
          readonly kind: "exact";
          readonly entries: ReadonlyArray<{
              readonly value: string | null;
              readonly valueObject: string | null;
              readonly blobId: string | null;
          }>;
      }
    | { readonly kind: "fallback"; readonly key: string }
    | null;

export interface WirePublication {
    readonly id: string;
    readonly key: string;
    readonly secondaryKey: string;
    readonly value: string | null;
    readonly valueObject: string | null;
    readonly blobId: string | null;
    readonly bytes: number;
}

/** The index Durable Object's methods, as they cross the RPC boundary. */
export interface IndexObjectMethods {
    readonly lookup: (
        key: string,
        secondaryKey: string,
        settings: IndexSettings
    ) => Effect.Effect<WireLookup, unknown>;
    readonly publish: (
        project: string,
        publication: WirePublication,
        settings: IndexSettings
    ) => Effect.Effect<null, unknown>;
}

const encodeLookup = (lookup: Lookup | undefined): WireLookup =>
    lookup === undefined
        ? null
        : lookup.kind === "fallback"
          ? { kind: "fallback", key: toBase64(lookup.key) }
          : {
                kind: "exact",
                entries: lookup.entries.map((entry) => ({
                    value: entry.value === null ? null : toBase64(entry.value),
                    valueObject: entry.valueObject,
                    blobId: entry.blobId,
                })),
            };

const decodeLookup = (lookup: WireLookup): Lookup | undefined =>
    lookup === null
        ? undefined
        : lookup.kind === "fallback"
          ? { kind: "fallback", key: fromBase64(lookup.key) }
          : {
                kind: "exact",
                entries: lookup.entries.map((entry) => ({
                    value: entry.value === null ? null : fromBase64(entry.value),
                    valueObject: entry.valueObject,
                    blobId: entry.blobId,
                })),
            };

/**
 * The parts of a Durable Object's state the index uses. Structural, so states typed by
 * different copies of `@cloudflare/workers-types` fit.
 */
export interface IndexObjectState {
    readonly storage: {
        readonly sql: {
            exec<T extends Record<string, SqlStorageValue>>(
                query: string,
                ...bindings: SqlStorageValue[]
            ): { toArray(): T[] };
        };
        transactionSync<T>(body: () => T): T;
        getAlarm(): Promise<number | null>;
        setAlarm(scheduledTime: number | Date): Promise<void>;
    };
}

const toSql = (value: SqlValue): SqlStorageValue =>
    value instanceof Uint8Array ? value.slice().buffer : value;
const fromSql = (value: unknown) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value);

/** A Durable Object's SQLite storage as an index driver. */
export const durableObjectDriver = (state: IndexObjectState): SqlDriver => ({
    query: (query, ...bindings) =>
        state.storage.sql
            .exec(query, ...bindings.map(toSql))
            .toArray()
            .map((row) =>
                Object.fromEntries(Object.entries(row).map(([key, value]) => [key, fromSql(value)]))
            ) as never,
    transaction: (body) => state.storage.transactionSync(body),
});

/** How often a project with entries collects expired and retired ones. */
export const COLLECT_INTERVAL_MS = 15 * 60 * 1000;
const COLLECT_BATCH = 500;

/**
 * The index Durable Object's behavior over its state and the objects bucket: lookups,
 * publication, and an alarm that collects expired entries and deletes their objects.
 */
export const makeIndexObject = (state: IndexObjectState, bucket: R2Bucket) => {
    const index = makeSqlIndex(durableObjectDriver(state));
    state.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS project (id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT NOT NULL)"
    );
    const objects = makeR2ObjectStore(bucket);

    const lookup = (key: string, secondaryKey: string, settings: IndexSettings) =>
        Effect.clockWith((clock) =>
            Effect.sync(() =>
                encodeLookup(
                    index.lookup(
                        fromBase64(key),
                        fromBase64(secondaryKey),
                        clock.currentTimeMillisUnsafe(),
                        settings
                    )
                )
            )
        );

    const publish = (project: string, publication: WirePublication, settings: IndexSettings) =>
        Effect.gen(function* () {
            const now = yield* Effect.clockWith((clock) => Effect.succeed(clock.currentTimeMillisUnsafe()));
            state.storage.sql.exec(
                "INSERT INTO project (id, name) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name",
                project
            );
            index.publish(
                {
                    ...publication,
                    key: fromBase64(publication.key),
                    secondaryKey: fromBase64(publication.secondaryKey),
                    value: publication.value === null ? null : fromBase64(publication.value),
                } satisfies Publication,
                now,
                settings
            );
            if ((yield* Effect.promise(() => state.storage.getAlarm())) === null)
                yield* Effect.promise(() => state.storage.setAlarm(now + COLLECT_INTERVAL_MS));
            return null;
        });

    const alarm = Effect.gen(function* () {
        const settings = index.savedSettings();
        const project = state.storage.sql
            .exec<{ name: string }>("SELECT name FROM project WHERE id = 1")
            .toArray()[0]?.name;
        if (settings === undefined || project === undefined) return;
        const now = yield* Effect.clockWith((clock) => Effect.succeed(clock.currentTimeMillisUnsafe()));
        const collected = index.collect(now, settings, COLLECT_BATCH);
        // Rows go first: a failed delete leaves an orphan that the bucket's lifecycle rule removes.
        yield* objects.delete(collected.objects.map((name) => projectObject(project, name)));
        if (collected.more) yield* Effect.promise(() => state.storage.setAlarm(now + 1000));
        else if (index.hasGenerations())
            yield* Effect.promise(() => state.storage.setAlarm(now + COLLECT_INTERVAL_MS));
    });

    return { lookup, publish, alarm, index };
};

/** {@link CacheIndex} over each project's index Durable Object. */
export const makeDurableCacheIndex = (
    stub: (project: string) => IndexObjectMethods
): CacheIndex["Service"] => {
    const unavailable = (cause: unknown) =>
        new Unavailable({ message: "The project index is unavailable.", cause });
    return CacheIndex.of({
        lookup: (project, key, secondaryKey, settings) =>
            stub(project)
                .lookup(toBase64(key), toBase64(secondaryKey), settings)
                .pipe(
                    Effect.map(decodeLookup),
                    Effect.mapError(unavailable),
                    Effect.catchDefect((defect) => Effect.fail(unavailable(defect)))
                ),
        publish: (project, publication, settings) =>
            stub(project)
                .publish(
                    project,
                    {
                        ...publication,
                        key: toBase64(publication.key),
                        secondaryKey: toBase64(publication.secondaryKey),
                        value: publication.value === null ? null : toBase64(publication.value),
                    },
                    settings
                )
                .pipe(
                    Effect.asVoid,
                    Effect.mapError(unavailable),
                    Effect.catchDefect((defect) => Effect.fail(unavailable(defect)))
                ),
    });
};
