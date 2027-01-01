import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { crc32, deflateSync } from "node:zlib";
import { objectExecutor, makeOntologyBackend } from "@party-stack/ontology-backend";
import { objectDocument } from "@party-stack/ontology-backend/query";
import { compileObjectSubset, objectSubset } from "@party-stack/ontology-backend/subset";
/// <reference types="node" />
/**
 * A deterministic field survey on a cold device replica and a memory child.
 * node bench/fieldSurvey.ts [rowsPerType=3000] [fields=80] [seed=42] [latencyMs=20]
 * The source stores full rows in indexed SQLite on disk. Only independent sort
 * keys and row numbers are kept in memory to verify returned pages.
 * Device SQLite is prepared per statement like the Expo bridge. No customer data or network.
 */
import { makeReplicaHost } from "@party-stack/ontology-host";
import { seedOntology, type SeedDescription } from "@party-stack/ontology-seed";
import { replicaResolver, makeOntologyServer } from "@party-stack/ontology-server";
import { Type, type OntologyIR, type TypeDef } from "@party-stack/ontology-spec";
import { Table, field, like } from "@party-stack/ontology-storage/tables";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Exit, Layer, Scope, Stream } from "effect";
import { makePlatform, makeStallProbe, type StatementStats } from "./harness.ts";
import type { attachment } from "@party-stack/ontology-spec/values";

const built = <A>(path: string) => import(new URL(`../lib/${path}`, import.meta.url).href) as Promise<A>;
const { makeOntologyView } =
    await built<typeof import("../src/live/OntologyReplica.js")>("live/OntologyReplica.js");
const { localClient } = await built<typeof import("../src/local.js")>("local.js");

const [count = 3000, width = 80, seed = 42, latency = 20] = process.argv.slice(2).map(Number);
ok(Number.isSafeInteger(count) && count >= 300 && Number.isSafeInteger(width) && width >= 8);
ok(Number.isSafeInteger(latency) && latency >= 0);
const kinds = ["BirdSurvey", "TrailReport", "WaterSample"];
const property = (name: string, type: TypeDef = Type.string({})) => ({ name, displayName: name, type });
const entity = (name: string, properties: ReturnType<typeof property>[]) => ({
    name,
    displayName: name,
    pluralDisplayName: name + "s",
    primaryKey: "id",
    title: "title",
    properties,
});
const ir: OntologyIR = {
    actionTypes: [],
    functions: [],
    types: [],
    linkTypes: [],
    objectTypes: [
        entity("Station", [property("id"), property("title")]),
        ...kinds.map((name) =>
            entity(name, [
                property("id"),
                property("title"),
                property("stationId"),
                property("notes"),
                property("photo", Type.attachment({})),
                property("latitude", Type.double({})),
                property("longitude", Type.double({})),
                property("recorded", Type.timestamp({})),
                ...Array.from({ length: width - 8 }, (_, i) =>
                    property(
                        "measurement" + i,
                        i % 8 === 0 ? Type.boolean({}) : i % 5 === 0 ? Type.integer({}) : Type.string({})
                    )
                ),
            ])
        ),
    ],
};
const description: SeedDescription = {
    version: 1,
    seed,
    objects: {
        Station: { count: 100 },
        ...Object.fromEntries(
            kinds.map((name) => [
                name,
                {
                    count,
                    properties: {
                        title: {
                            kind: "choice",
                            values: [
                                "Pine ridge",
                                "Oak creek",
                                "Fern meadow",
                                "Pine bank",
                                "Pine hollow",
                                "South fork",
                            ],
                        },
                        stationId: {
                            kind: "reference",
                            target: "Station",
                            hot: { count: 5, probability: 0.8 },
                        },
                        notes: { kind: "paragraph", minLength: 10, maxLength: 8192 },
                        photo: { kind: "attachment", mediaType: "image/png", poolSize: 32 },
                        latitude: { kind: "integer", min: -85, max: 85 },
                        longitude: { kind: "integer", min: -180, max: 180 },
                        ...Object.fromEntries(
                            Array.from({ length: width - 8 }, (_, i) => i)
                                .filter((i) => i % 8 && i % 5)
                                .map((i) => [
                                    "measurement" + i,
                                    { kind: "paragraph", minLength: 3, maxLength: 32 + (i % 7) * 15 },
                                ])
                        ),
                    },
                },
            ])
        ),
    },
};
const seedData = seedOntology(ir, description);
const tables = new Map(
    Object.keys(description.objects).map((name) => [
        name,
        Table.make<Record<string, unknown>>({ name, keyField: "id" }),
    ])
);
const oracle = new Map<string, { key: string; title: string; index: number }[]>();
const scope = Effect.runSync(Scope.make());
const sourceSql: StatementStats = new Map();
const store = makePlatform("sqlite", sourceSql);
const photoIds = new Set<string>();
const started = performance.now();
let sourceBytes = 0;
const load = Effect.gen(function* () {
    const runtime = yield* (yield* Platform).acquire({ owner: "benchmark", namespace: "source" });
    const api = runtime.tables;
    for (const [name, table] of tables) {
        const expected: { key: string; title: string; index: number }[] = [];
        oracle.set(name, expected);
        for (const prop of ["title", "id"]) yield* api.ensureIndex(table, { name: prop, field: field(prop) });
        const total = seedData.count(name);
        for (let from = 0; from < total; from += 250) {
            const rows = Array.from(seedData.rows(name, from, Math.min(total, from + 250)), (value, i) => {
                const key = String(value.id);
                expected.push({ key, title: String(value.title), index: from + i });
                if (value.photo) photoIds.add((value.photo as attachment).id);
                sourceBytes += Buffer.byteLength(JSON.stringify(value));
                return { key, value };
            });
            yield* api.putMany(table, rows);
        }
        expected.sort((a, b) =>
            a.title === b.title ? (a.key < b.key ? -1 : a.key === b.key ? 0 : 1) : a.title < b.title ? -1 : 1
        );
    }
    return api;
});
const db = await Effect.runPromise(
    Scope.provide(
        Effect.gen(function* () {
            return yield* load.pipe(Effect.provideContext(yield* Layer.build(store.layer)));
        }),
        scope
    )
).catch(async (e: unknown) => {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    store.cleanup();
    throw e;
});
const loadedMs = Math.round(performance.now() - started);
// A real, decodable image for the byte path. The deterministic noisy pixels
// keep compressed payload sizes realistic without a file fixture or a source URL.
function photo(id: string) {
    const word = (n: number) => {
        const b = Buffer.alloc(4);
        b.writeUInt32BE(n);
        return b;
    };
    const chunk = (name: string, body: Uint8Array) => {
        const content = Buffer.concat([Buffer.from(name), body]);
        return Buffer.concat([word(body.length), content, word(crc32(content))]);
    };
    let state = crc32(id);
    const width = 512 + 128 * (state % 4),
        height = (width * 3) / 4,
        stride = 1 + width * 3;
    const pixels = Buffer.alloc(stride * height);
    for (let i = 0; i < pixels.length; i++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        if (i % stride) pixels[i] = state >>> 24;
    }
    const file = Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk("IHDR", Buffer.concat([word(width), word(height), Buffer.from([8, 2, 0, 0, 0])])),
        chunk("IDAT", deflateSync(pixels, { level: 1 })),
        chunk("IEND", new Uint8Array()),
    ]);
    return new Blob([new Uint8Array(file)], { type: "image/png" });
}

// Prepare bytes before measuring the replica. Reading rows must never fetch them.
const images = new Map([...photoIds].map((id) => [id, photo(id)]));
const remote = { decoded: 0, rows: 0, calls: 0, bytes: 0, photos: 0, photoBytes: 0 };
const source = makeOntologyBackend({
    ir,
    name: "park",
    sourceId: "park-" + seed,
    supportsIdempotency: true,
    executeFunction: () => Effect.void,
    applyAction: () => Effect.die("Read-only benchmark"),
    watch: () => Effect.succeed(Stream.never),
    execute: objectExecutor((request) =>
        Effect.gen(function* () {
            const subset = yield* compileObjectSubset(ir, request);
            remote.calls++;
            yield* Effect.sleep(latency);
            const table = tables.get(subset.objectType)!;
            const selected = yield* db
                .query(
                    {
                        ...table,
                        decode(data) {
                            remote.decoded++;
                            return table.decode(data);
                        },
                    },
                    subset.query ?? {}
                )
                .pipe(Effect.orDie);
            remote.rows += selected.length;
            remote.bytes += Buffer.byteLength(JSON.stringify(selected));
            return { complete: true, rows: selected };
        })
    ),
    attachments: {
        metadata: ({ id }) => Effect.sync(() => ({ size: images.get(id)!.size, type: "image/png" })),
        read: ({ id }, options) =>
            Effect.gen(function* () {
                yield* Effect.sleep(latency);
                const offset = options?.offset ?? 0;
                const blob = images
                    .get(id)!
                    .slice(
                        offset,
                        options?.length === undefined ? undefined : offset + options.length,
                        "image/png"
                    );
                remote.photos++;
                remote.photoBytes += blob.size;
                return blob;
            }),
    },
});
const profile = process.env.BENCH_PROFILE === "1";
const statements: StatementStats = new Map();
const platform = makePlatform("sqlite", statements);
const probe = makeStallProbe();
const phases: Record<string, unknown> = {};
const phase = async <A>(name: string, run: () => Promise<A>) => {
    const before = { ...remote };
    statements.clear();
    sourceSql.clear();
    probe.reset();
    const start = performance.now(),
        value = await run(),
        ms = performance.now() - start;
    await new Promise((resolve) => setTimeout(resolve, 0));
    phases[name] = {
        ms: Number(ms.toFixed(2)),
        sourceSql: [...sourceSql.values()].reduce((n, v) => n + v.count, 0),
        sql: [...statements.values()].reduce((n, item) => n + item.count, 0),
        ...Object.fromEntries(
            Object.keys(before).map((key) => [
                key,
                remote[key as keyof typeof remote] - before[key as keyof typeof remote],
            ])
        ),
        stalls: probe.summary(),
    };
    if (profile) {
        store.printStatements("source " + name);
        platform.printStatements(name);
    }
    return value;
};
const stop: (() => void)[] = [];
const open = Effect.gen(function* () {
    const context = yield* Layer.build(platform.layer);
    const localReplicas = yield* makeReplicaHost({
        scope: "benchmark",
        resolve: {
            parks: {
                definition: { kind: "static", ir },
                backend: source,
            },
        },
    }).pipe(Effect.provideContext(context));
    const server = yield* makeOntologyServer({
        enableRealtime: true,
        resolve: replicaResolver(localReplicas, { dangerouslyAllowInternalAccess: true }),
    });
    const client = yield* localClient(server, { ontology: "parks" });
    return yield* makeOntologyView({ client, parent: { label: "SQLite" } }).pipe(
        Effect.provide(Platform.layer(MemoryRuntime.layer))
    );
});
try {
    const view = await phase("open", () => Effect.runPromise(Scope.provide(open, scope)));
    const read = (name: string, limit: number, prefix = false) => {
        const subset = objectSubset(name, {
            orderBy: [{ field: field("title") }, { field: field("id") }],
            where: prefix ? like(field("title"), "Pine%") : undefined,
            limit,
        });
        const query = view.liveQuery(objectDocument(subset));
        return new Promise<Record<string, unknown>[]>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("No page from " + name)), 30_000);
            stop.push(
                query.subscribe({
                    onData: (result) => {
                        clearTimeout(timer);
                        resolve(
                            (result.rows as { value: Record<string, unknown> }[]).map((row) => row.value)
                        );
                    },
                    onError: (error) => {
                        clearTimeout(timer);
                        reject(error);
                    },
                })
            );
        });
    };
    const verify = (name: string, rows: Record<string, unknown>[], limit: number, prefix = false) => {
        const expected = oracle
            .get(name)!
            .filter((r) => !prefix || r.title.startsWith("Pine"))
            .slice(0, limit);
        deepStrictEqual(
            rows.map((r) => r.id),
            expected.map((row) => row.key)
        );
        equal(rows[0]?.notes, seedData.row(name, expected[0]!.index).notes);
    };
    const first = await phase("list", () => read("BirdSurvey", 101));
    verify("BirdSurvey", first, 101);
    const grown = await phase("grow", () => read("BirdSurvey", 201));
    verify("BirdSurvey", grown, 201);
    const search = await phase("prefix", () => read("BirdSurvey", 101, true));
    verify("BirdSurvey", search, 101, true);
    const map = await phase("map", () => Promise.all(kinds.map((name) => read(name, 100))));
    map.forEach((page, index) => verify(kinds[index]!, page, 100));
    equal(remote.photos, 0);
    const attachment = first[0]!.photo as attachment;
    const file = await phase("photo", () => view.attachments.blob(attachment));
    equal(file.size, images.get(attachment.id)!.size);
    deepStrictEqual(
        new Uint8Array(await file.arrayBuffer()),
        new Uint8Array(await images.get(attachment.id)!.arrayBuffer())
    );
    const reads = remote.photos;
    const cached = await phase("reopenPhoto", () => view.attachments.blob(attachment));
    equal(cached.size, file.size);
    equal(remote.photos, reads);
    ok(remote.rows < count * kinds.length);
    console.log(
        JSON.stringify({
            seed,
            count,
            width,
            latency,
            kinds,
            photos: images.size,
            loadedMs,
            sourceBytes,
            peakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024),
            phases,
        })
    );
} finally {
    for (const unsubscribe of stop) unsubscribe();
    probe.stop();
    await Effect.runPromise(Scope.close(scope, Exit.void));
    platform.cleanup();
    store.cleanup();
}
