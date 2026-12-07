import { SqliteClient } from "@effect/sql-sqlite-do";
import { Effect, Result } from "effect";
import { Base64 } from "effect/encoding";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";
import { Unavailable } from "../Errors.js";
import { makeSqlIndex, type IndexSettings, type Lookup, type Publication } from "../SqlIndex.js";
import { CacheIndex, projectObject } from "../Storage.js";
import { makeR2ObjectStore } from "./R2ObjectStore.js";
import type { DurableObjectStorage, R2Bucket } from "@cloudflare/workers-types";

/*
 * Each project's index lives in its own SQLite Durable Object, named by the project, so a
 * project's writes are serialized. Messages to it carry bytes as base64, because Alchemy's
 * Durable Object bridge returns results as JSON.
 */

const fromBase64 = (text: string) => Result.getOrThrow(Base64.decode(text));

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
          ? { kind: "fallback", key: Base64.encode(lookup.key) }
          : {
                kind: "exact",
                entries: lookup.entries.map((entry) => ({
                    value: entry.value === null ? null : Base64.encode(entry.value),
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
 * The Durable Object storage the index needs. Typed loosely, so storage typed by another copy
 * of `@cloudflare/workers-types`, such as Alchemy's, fits.
 */
export interface IndexObjectState {
    readonly storage: {
        getAlarm(): Promise<number | null>;
        setAlarm(scheduledTime: number): Promise<void>;
    };
}

/** How often a project with entries collects expired and retired ones. */
export const COLLECT_INTERVAL_MS = 15 * 60 * 1000;
const COLLECT_BATCH = 500;

const now = Effect.clockWith((clock) => Effect.succeed(clock.currentTimeMillisUnsafe()));

/**
 * The index Durable Object's behavior over its state and the objects bucket: lookups,
 * publication, and an alarm that collects expired entries and deletes their objects. The
 * SQL client lives as long as `Scope`.
 */
export const makeIndexObject = Effect.fnUntraced(function* (state: IndexObjectState, bucket: R2Bucket) {
    const sql = yield* SqliteClient.make({ storage: state.storage as unknown as DurableObjectStorage }).pipe(
        Effect.provide(Reactivity.layer)
    );
    const index = yield* makeSqlIndex.pipe(Effect.provideService(SqlClient.SqlClient, sql));
    yield* sql`CREATE TABLE IF NOT EXISTS project (id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT NOT NULL)`;
    const objects = makeR2ObjectStore(bucket);

    const lookup = (key: string, secondaryKey: string, settings: IndexSettings) =>
        Effect.flatMap(now, (time) =>
            index.lookup(fromBase64(key), fromBase64(secondaryKey), time, settings)
        ).pipe(Effect.map(encodeLookup));

    const publish = (project: string, publication: WirePublication, settings: IndexSettings) =>
        Effect.gen(function* () {
            const time = yield* now;
            yield* sql`
                INSERT INTO project (id, name) VALUES (1, ${project})
                ON CONFLICT (id) DO UPDATE SET name = excluded.name
            `;
            yield* index.publish(
                {
                    ...publication,
                    key: fromBase64(publication.key),
                    secondaryKey: fromBase64(publication.secondaryKey),
                    value: publication.value === null ? null : fromBase64(publication.value),
                } satisfies Publication,
                time,
                settings
            );
            if ((yield* Effect.promise(() => state.storage.getAlarm())) === null)
                yield* Effect.promise(() => state.storage.setAlarm(time + COLLECT_INTERVAL_MS));
            return null;
        });

    const alarm = Effect.gen(function* () {
        const settings = yield* index.savedSettings;
        const [project] = yield* sql<{ name: string }>`SELECT name FROM project WHERE id = 1`;
        if (settings === undefined || project === undefined) return;
        const time = yield* now;
        const collected = yield* index.collect(time, settings, COLLECT_BATCH);
        // Rows go first: a failed delete leaves an orphan that the bucket's lifecycle rule removes.
        yield* objects.delete(collected.objects.map((name) => projectObject(project.name, name)));
        if (collected.more) yield* Effect.promise(() => state.storage.setAlarm(time + 1000));
        else if (yield* index.hasGenerations)
            yield* Effect.promise(() => state.storage.setAlarm(time + COLLECT_INTERVAL_MS));
    });

    return { lookup, publish, alarm, index };
});

/** {@link CacheIndex} over each project's index Durable Object. */
export const makeDurableCacheIndex = (
    stub: (project: string) => IndexObjectMethods
): CacheIndex["Service"] => {
    const unavailable = (cause: unknown) =>
        new Unavailable({ message: "The project index is unavailable.", cause });
    const call = <A>(effect: Effect.Effect<A, unknown>) =>
        effect.pipe(
            Effect.mapError(unavailable),
            Effect.catchDefect((defect) => Effect.fail(unavailable(defect)))
        );
    return CacheIndex.of({
        lookup: (project, key, secondaryKey, settings) =>
            call(stub(project).lookup(Base64.encode(key), Base64.encode(secondaryKey), settings)).pipe(
                Effect.map(decodeLookup)
            ),
        publish: (project, publication, settings) =>
            call(
                stub(project).publish(
                    project,
                    {
                        ...publication,
                        key: Base64.encode(publication.key),
                        secondaryKey: Base64.encode(publication.secondaryKey),
                        value: publication.value === null ? null : Base64.encode(publication.value),
                    },
                    settings
                )
            ).pipe(Effect.asVoid),
    });
};
