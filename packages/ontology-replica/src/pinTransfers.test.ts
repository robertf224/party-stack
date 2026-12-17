import { expect, it } from "@effect/vitest";
import { makeOntologyBackend } from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { o } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { byteChunks, makeBlobStorage } from "@party-stack/ontology-storage/blobs";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Table } from "@party-stack/ontology-storage/tables";
import { makeNetworkConnectivity, MemoryBlobBytesStore } from "@party-stack/runtime";
import { Deferred, Effect, Exit, Fiber, Option, Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { makeReplica } from "./service.js";
import { pinRecordKey } from "./systemOntology.js";
import type { DemandPolicy } from "./demandCache.js";
import type { PinInstallation, PinObserver, PinProgress } from "./pinObservers.js";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { attachment } from "@party-stack/ontology-spec/values";

// Pins and foreground reads share one transfer per file. Each test holds a named transfer,
// so the order in which readers meet is fixed rather than left to timing.

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Task",
            displayName: "Task",
            pluralDisplayName: "Tasks",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: o.string({}) },
                { name: "list", displayName: "List", type: o.string({}) },
                { name: "note", displayName: "Note", type: o.optional({ type: o.string({}) }) },
                { name: "photo", displayName: "Photo", type: o.optional({ type: o.attachment({}) }) },
            ],
        },
    ],
};
/** Each pin selects its own list, so overlapping pins share files but not subsets. */
const pin = (list: string) => ({
    name: list,
    attachments: "all" as const,
    query: {
        select: [
            q.sub("tasks", {
                from: { source: { objectType: "Task" }, binding: "task" },
                where: q.eq(q.field("task", "list"), q.literal(list)),
                select: [q.selectField("id", q.field("task", "id"))],
            }),
        ],
    },
});
const task = (id: string, list: string, photo: string, note?: string) => ({
    id,
    list,
    note,
    photo: { id: photo },
});

/** Let every fiber that can run reach its next wait. Nothing here does real IO, so a few
 * turns of the event loop are enough, and no test depends on the number. */
const settle = Effect.promise(async () => {
    for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
});

type Hold = { entered: Deferred.Deferred<void>; finish: Deferred.Deferred<void> };
const makeHolds = () => {
    const holds = new Map<string, Hold>();
    return {
        holds,
        hold: Effect.fnUntraced(function* (id: string) {
            const hold = { entered: yield* Deferred.make<void>(), finish: yield* Deferred.make<void>() };
            holds.set(id, hold);
            return {
                entered: Deferred.await(hold.entered),
                release: Effect.sync(() => holds.delete(id)).pipe(
                    Effect.andThen(Deferred.succeed(hold.finish, undefined))
                ),
            };
        }),
        wait: (id: string) => {
            const hold = holds.get(id);
            return hold
                ? Deferred.succeed(hold.entered, undefined).pipe(Effect.andThen(Deferred.await(hold.finish)))
                : Effect.void;
        },
    };
};

/** Upstream reads that wait while their file is held, and how often each file was read. */
const makeUpstream = Effect.fnUntraced(function* (log: string[]) {
    const { holds, hold } = makeHolds();
    const reads: string[] = [];
    const counts = { active: 0, peak: 0 };
    return {
        reads,
        counts,
        hold,
        read: (file: attachment) =>
            Effect.gen(function* () {
                reads.push(file.id);
                log.push(`file ${file.id}`);
                counts.peak = Math.max(counts.peak, ++counts.active);
                yield* Effect.addFinalizer(() => Effect.sync(() => counts.active--));
                const hold = holds.get(file.id);
                // Deliver the first byte, so a held read is already writing to the cache.
                return {
                    type: "text/plain",
                    stream: Stream.concat(
                        Stream.make(new TextEncoder().encode("<")),
                        Stream.fromEffect(
                            (hold
                                ? Deferred.succeed(hold.entered, undefined).pipe(
                                      Effect.andThen(Deferred.await(hold.finish))
                                  )
                                : Effect.void
                            ).pipe(Effect.as(new TextEncoder().encode(`${file.id}>`)))
                        )
                    ),
                };
            }),
    };
});
const fixture = Effect.fnUntraced(function* (
    tasks: ReturnType<typeof task>[],
    settings: {
        readonly maxConcurrentLoads?: number;
        readonly live?: boolean;
        readonly demand?: DemandPolicy;
    } = {}
) {
    const tables = yield* Memory.make();
    const bytes = new MemoryBlobBytesStore();
    const store = Object.assign(bytes, {
        localUri: (key: string) => Effect.succeed(bytes.blobs.has(key) ? `file:///${key}` : undefined),
    });
    // Subset fetches and file transfers in the order they start.
    const log: string[] = [];
    const upstream = yield* makeUpstream(log);
    const fetches = makeHolds();
    const data = { tasks };
    const roots = Table.make({ name: JSON.stringify(["ontology", "files", "blobs", "roots"]) });
    const state = Table.make({ name: JSON.stringify(["replica", "transfers", "query-pin"]) });
    const files = Table.make({ name: JSON.stringify(["replica", "transfers", "pin-files"]) });
    const writes = { roots: 0, installs: 0, files: 0 };
    const counted: typeof tables = {
        ...tables,
        transaction: (body) =>
            tables.transaction((tx) =>
                body({
                    ...tx,
                    put: (table, key, value) => {
                        if (table.name === roots.name) writes.roots++;
                        if (table.name === state.name) writes.installs++;
                        if (table.name === files.name) writes.files++;
                        return tx.put(table, key, value);
                    },
                    delete: (table, key) => {
                        if (table.name === roots.name) writes.roots++;
                        return tx.delete(table, key);
                    },
                })
            ),
    };
    const backend = makeOntologyBackend({
        ir,
        name: "pin-transfers",
        sourceId: "pin-transfers",
        supportsIdempotency: false,
        applyAction: () => Effect.die("No actions in this fixture"),
        executeFunction: () => Effect.void,
        loadSubset: (request) =>
            Effect.gen(function* () {
                const subset = yield* compileObjectSubset(ir, request);
                const rows = evaluateQuery(
                    data.tasks.map((value) => ({ key: value.id, value })),
                    subset.query
                );
                // Fetches of one list can be held, by the list's name.
                const lists = [...new Set(rows.map((row) => row.value.list))];
                log.push(`fetch ${lists.join()}`);
                if (lists.length === 1) yield* fetches.wait(lists[0]!);
                return { complete: true, rows };
            }),
    });
    const open = Effect.gen(function* () {
        const blobs = yield* makeBlobStorage({ namespace: "files", tables: counted, bytes: store });
        const replica = yield* makeReplica({
            namespace: "transfers",
            ir,
            tables: counted,
            network: yield* makeNetworkConnectivity(true),
            backend,
            blobs,
            attachments: { read: (file) => upstream.read(file) },
            live: settings.live,
            demand: { ...settings.demand, maxConcurrentLoads: settings.maxConcurrentLoads },
        });
        const { pins } = replica.demand;
        /** Wait until these pins are ready, failing on the first error any pin reports. */
        const ready = (...lists: string[]) =>
            pins.changes.pipe(
                Stream.map((rows) => {
                    const failed = rows.find((row) => row.error);
                    if (failed) throw new Error(`${failed.name}: ${failed.error!.message}`);
                    return lists.every((list) => rows.some((row) => row.name === list && row.ready));
                }),
                Stream.filter((done) => done),
                Stream.runHead
            );
        const text = (id: string) =>
            replica.attachments
                .blob({ id })
                .pipe(Effect.andThen((blob) => Effect.promise(() => blob.text())));
        return { replica, blobs, pins, ready, text };
    });
    return { open, upstream, fetches, log, data, writes, bytes, tables, files };
});
const list = (name: string) => ({
    from: { source: { objectType: "Task" }, binding: "task" },
    where: q.eq(q.field("task", "list"), q.literal(name)),
});

// Background work, file transfers included, takes all but one of the load slots.
it.effect.each([
    { maxConcurrentLoads: undefined, slots: 5 },
    { maxConcurrentLoads: 2, slots: 1 },
    { maxConcurrentLoads: 4, slots: 3 },
])(
    "overlapping pins install while a shared file downloads, with $slots transfer slots",
    ({ maxConcurrentLoads, slots }) =>
        Effect.gen(function* () {
            const f = yield* fixture(
                [task("1", "a", "shared"), task("2", "b", "shared"), task("3", "b", "other")],
                { maxConcurrentLoads }
            );
            const shared = yield* f.upstream.hold("shared");
            const { pins, ready, replica } = yield* f.open;
            yield* pins.set(pin("a"));
            yield* shared.entered;
            // The second pin's rows refer to a file that is still downloading.
            yield* pins.set(pin("b"));
            yield* Effect.scoped(
                replica.demand.acquire({ from: { source: { objectType: "Task" }, binding: "task" } })
            );
            expect(yield* replica.get("Task", "2")).toMatchObject({ photo: { id: "shared" } });
            if (slots !== 1) {
                // One pin transfers the shared file, and the other fetches the rest meanwhile.
                yield* settle;
                expect(f.upstream.reads).toEqual(["shared", "other"]);
                expect(f.upstream.counts.active).toBe(1);
            }
            yield* shared.release;
            yield* ready("a", "b");
            expect(f.upstream.reads.sort()).toEqual(["other", "shared"]);
        })
);

it.effect.each([undefined, 2])(
    "a pin waits for a foreground read of the same file, with %s load slots",
    (maxConcurrentLoads) =>
        Effect.gen(function* () {
            const f = yield* fixture([task("1", "a", "open"), task("2", "a", "free")], {
                maxConcurrentLoads,
            });
            const held = yield* f.upstream.hold("open");
            const { pins, ready, text, blobs } = yield* f.open;
            const foreground = yield* Effect.forkScoped(text("open"));
            yield* held.entered;
            yield* pins.set(pin("a"));
            yield* settle;
            // The open file neither fails the pin nor delays its other file.
            expect((yield* blobs.metadata("free"))?.byteKey).toBeDefined();
            expect((yield* pins.list).map((row) => [row.ready, row.error])).toEqual([[false, undefined]]);
            yield* held.release;
            expect(yield* Fiber.join(foreground)).toBe("<open>");
            yield* ready("a");
            expect(f.upstream.reads.sort()).toEqual(["free", "open"]);
        })
);

it.effect.each([undefined, 2])(
    "a foreground read waits for a pin's transfer of the same file, with %s load slots",
    (maxConcurrentLoads) =>
        Effect.gen(function* () {
            const f = yield* fixture([task("1", "a", "photo")], { maxConcurrentLoads });
            const held = yield* f.upstream.hold("photo");
            const { pins, ready, text, replica } = yield* f.open;
            yield* pins.set(pin("a"));
            yield* held.entered;
            const first = yield* Effect.forkScoped(text("photo"));
            // Cancelling a waiting read ends it at once and leaves the pin's transfer alone.
            const cancelled = yield* Effect.forkScoped(text("photo"));
            const abort = new AbortController();
            const aborted = yield* Effect.forkScoped(
                Effect.scoped(replica.attachments.source({ id: "photo" }, { signal: abort.signal }))
            );
            yield* settle;
            yield* Fiber.interrupt(cancelled);
            abort.abort();
            expect(Exit.hasInterrupts(yield* Fiber.await(aborted))).toBe(true);
            yield* held.release;
            expect(yield* Fiber.join(first)).toBe("<photo>");
            yield* ready("a");
            expect(f.upstream.reads).toEqual(["photo"]);
        })
);

it.effect("a foreground read takes over when the pin downloading its file is removed", () =>
    Effect.gen(function* () {
        const f = yield* fixture([task("1", "a", "photo")]);
        const held = yield* f.upstream.hold("photo");
        const { pins, text } = yield* f.open;
        yield* pins.set(pin("a"));
        yield* held.entered;
        const foreground = yield* Effect.forkScoped(text("photo"));
        yield* settle;
        const retried = yield* f.upstream.hold("photo");
        yield* pins.remove(pinRecordKey(pin("a")));
        yield* retried.entered;
        yield* retried.release;
        expect(yield* Fiber.join(foreground)).toBe("<photo>");
        expect(f.upstream.reads).toEqual(["photo", "photo"]);
        expect(f.upstream.counts.active).toBe(0);
    })
);

it.effect("a pin takes over when a foreground reader abandons its file", () =>
    Effect.gen(function* () {
        const f = yield* fixture([task("1", "a", "video"), task("2", "b", "photo")], {
            maxConcurrentLoads: 2,
        });
        const held = yield* f.upstream.hold("video");
        const { pins, ready, replica } = yield* f.open;
        const reader = yield* Scope.fork(yield* Effect.scope);
        // Acquired but not consumed, like a paused player. It keeps the transfer open.
        yield* Scope.provide(replica.attachments.source({ id: "video" }), reader);
        yield* held.entered;
        yield* pins.set(pin("a"));
        yield* settle;
        // Waiting for the reader uses no slot, so another pin can still download.
        yield* pins.set(pin("b"));
        yield* ready("b");
        yield* TestClock.adjust(60_000);
        yield* settle;
        expect((yield* pins.list).find((row) => row.name === "a")).toMatchObject({ ready: false });
        expect((yield* pins.list).some((row) => row.error)).toBe(false);
        expect(f.upstream.reads).toEqual(["video", "photo"]);
        yield* Scope.close(reader, Exit.void);
        yield* held.release;
        yield* ready("a");
        expect(f.upstream.reads).toEqual(["video", "photo", "video"]);
    })
);

it.effect("a foreground read never waits behind a pin queued for a transfer slot", () =>
    Effect.gen(function* () {
        const f = yield* fixture([task("1", "a", "large"), task("2", "b", "small")], {
            maxConcurrentLoads: 2,
        });
        const large = yield* f.upstream.hold("large");
        const { pins, ready, text } = yield* f.open;
        yield* pins.set(pin("a"));
        yield* large.entered;
        yield* pins.set(pin("b"));
        yield* settle;
        expect(f.upstream.reads).toEqual(["large"]);
        expect(yield* text("small")).toBe("<small>");
        yield* large.release;
        yield* ready("a", "b");
        expect(f.upstream.reads).toEqual(["large", "small"]);
    })
);

it.effect("a paused reader of a stored file does not block other readers that waited with it", () =>
    Effect.gen(function* () {
        const f = yield* fixture([task("1", "a", "photo")]);
        const held = yield* f.upstream.hold("photo");
        const { pins, ready, replica, text } = yield* f.open;
        yield* pins.set(pin("a"));
        yield* held.entered;
        const paused = yield* Effect.forkScoped(replica.attachments.source({ id: "photo" }));
        yield* settle;
        const other = yield* Effect.forkScoped(text("photo"));
        yield* settle;
        yield* held.release;
        yield* ready("a");
        const source = yield* Fiber.join(paused);
        expect(yield* Fiber.join(other)).toBe("<photo>");
        expect((yield* Stream.runCollect(byteChunks(source))).length).toBeGreaterThan(0);
    })
);

it.effect("pins keep finishing while readers of their files keep opening and closing", () =>
    Effect.gen(function* () {
        const files = Array.from({ length: 12 }, (_, index) => `file-${index}`);
        const f = yield* fixture(
            files.flatMap((file, index) => [
                task(`a${index}`, "a", file),
                ...(index % 2 ? [task(`b${index}`, "b", file)] : []),
            ]),
            { maxConcurrentLoads: 3 }
        );
        const read = f.upstream.read;
        const slow: typeof read = (file) => Effect.delay(read(file), "50 millis");
        f.upstream.read = slow;
        const { pins, ready, replica } = yield* f.open;
        // Readers keep taking files, each abandoning the read partway through.
        const interference = yield* Effect.forkScoped(
            Effect.forEach(
                files,
                (id, index) =>
                    Effect.scoped(
                        replica.attachments.source({ id }).pipe(Effect.andThen(Effect.sleep(20 + index)))
                    ).pipe(
                        Effect.timeoutOption("40 millis"),
                        Effect.andThen(Effect.sleep(5)),
                        Effect.forever
                    ),
                { concurrency: "unbounded", discard: true }
            )
        );
        yield* pins.update({ set: [pin("a"), pin("b")] });
        const done = yield* Effect.forkScoped(ready("a", "b"));
        yield* TestClock.adjust("10 seconds");
        // Checked while the readers are still running.
        expect(interference.pollUnsafe()).toBeUndefined();
        expect(done.pollUnsafe()).toMatchObject({ _tag: "Success" });
    })
);

it.effect("a file lost from the byte store after its download is fetched again before the pin is ready", () =>
    Effect.gen(function* () {
        const f = yield* fixture([task("1", "a", "first"), task("2", "a", "second")]);
        const held = yield* f.upstream.hold("second");
        const { pins, ready, blobs, text } = yield* f.open;
        yield* pins.set(pin("a"));
        yield* held.entered;
        f.bytes.blobs.delete((yield* blobs.metadata("first"))!.byteKey!);
        // Reading detaches the missing copy. Nothing else notices before the pin installs.
        expect(yield* blobs.read("first")).toBeUndefined();
        yield* held.release;
        yield* ready("a");
        expect(f.upstream.reads).toEqual(["first", "second", "first"]);
        expect(yield* text("first")).toBe("<first>");
        expect(f.upstream.reads).toHaveLength(3);
    })
);

it.effect("refreshing an unchanged file set writes no file roots and repeats no notification", () =>
    Effect.gen(function* () {
        const installed: PinInstallation[] = [];
        const progress: PinProgress[] = [];
        const observer = {
            onInstalled: (event: PinInstallation) => installed.push(event),
            onProgress: (event: PinProgress) => progress.push(event),
            countResults: ({ tasks }: Readonly<Record<string, unknown>>) =>
                Array.isArray(tasks) ? tasks.length : undefined,
        };
        const f = yield* fixture([task("1", "a", "x"), task("2", "a", "y")], { live: false });
        const firstScope = yield* Scope.make();
        const first = yield* Scope.provide(f.open, firstScope);
        yield* Scope.provide(first.pins.observe(pinRecordKey(pin("a")), observer), firstScope);
        yield* first.pins.set(pin("a"));
        const { id, generation } = (yield* first.pins.list)[0]!;
        expect(installed).toMatchObject([{ id, generation }]);
        expect(progress.map((event) => [event.installed, event.results, event.downloaded])).toEqual([
            [false, 2, 0],
            [true, 2, 2],
        ]);
        const reset = () => {
            f.writes.roots = f.writes.installs = f.writes.files = 0;
            installed.length = progress.length = 0;
        };
        const edit = Effect.fnUntraced(function* (note: string, ...added: ReturnType<typeof task>[]) {
            f.data.tasks = [...f.data.tasks.map((row) => ({ ...row, note })), ...added];
            reset();
            yield* first.replica.revalidate;
            // Every edit installs the graph again, whether or not it is reported.
            expect(f.writes.installs).toBe(1);
        });

        // Rows can change without changing files.
        yield* edit("edited");
        expect(f.writes.files).toBe(0);
        expect(yield* first.replica.get("Task", "1")).toMatchObject({ note: "edited" });
        expect({ roots: f.writes.roots, installed, progress }).toEqual({
            roots: 0,
            installed: [],
            progress: [],
        });

        // A new file writes only its own roots, and reports the whole set.
        yield* edit("added", task("3", "a", "z"));
        expect(f.writes.files).toBe(1);
        expect(installed).toHaveLength(1);
        expect(installed[0]).toMatchObject({ id, generation });
        expect([...installed[0]!.files.keys()].sort()).toEqual(["x", "y", "z"]);
        // The row's root, then pending and installed roots for one file, and the pending release.
        expect(f.writes.roots).toBe(4);
        expect(progress).toMatchObject([{ id, generation, installed: true, results: 3, files: 3 }]);

        // Replacing a stored copy matters even though the file is the same.
        const before = yield* installed[0]!.localUri("x");
        f.bytes.blobs.delete((yield* first.blobs.metadata("x"))!.byteKey!);
        yield* first.text("x");
        yield* edit("replaced");
        expect(installed).toHaveLength(1);
        expect(yield* installed[0]!.localUri("x")).not.toBe(before);
        expect(yield* installed[0]!.localUri("unrelated")).toBeUndefined();
        yield* Scope.close(firstScope, Exit.void);

        // Reopening reports the current generation again without another root for each file,
        // to an observer that arrives after the replica restored it.
        const reopenedScope = yield* Scope.fork(yield* Effect.scope);
        reset();
        const reopened = yield* Scope.provide(f.open, reopenedScope);
        yield* Scope.provide(reopened.pins.observe(id, observer), reopenedScope);
        expect(installed).toMatchObject([{ id, generation }]);
        expect([...installed[0]!.files.keys()].sort()).toEqual(["x", "y", "z"]);
        expect(yield* installed[0]!.localUri("x")).toBeDefined();
        expect(progress).toEqual([{ id, generation, installed: true, results: 3, files: 3, downloaded: 3 }]);
        expect(f.writes.roots).toBe(0);
        expect(f.writes.files).toBe(0);

        // A new generation is a new installation even when its files match.
        yield* reopened.pins.remove(id);
        expect(yield* f.tables.get(f.files, id)).toBeUndefined();
        reset();
        yield* reopened.pins.set(pin("a"));
        expect(installed).toHaveLength(1);
        expect(installed[0]!.generation).not.toBe(generation);
        // Handles carry their source, as reads of the objects give them.
        expect(Option.fromNullishOr(installed[0]!.files.get("z"))).toEqual(
            Option.some({ id: "z", source: { objectType: "Task", primaryKey: "3", property: "photo" } })
        );
    })
);

it.effect.each(["refresh", "reopen", "upgrade"])(
    "a late observer sees only committed files while a replacement downloads during %s",
    (mode) =>
        Effect.gen(function* () {
            const f = yield* fixture([task("1", "a", "old")], {
                demand: { refresh: { maxCoverageAgeMs: 0, maxStaleAgeMs: 0 } },
            });
            const scope = yield* Scope.fork(yield* Effect.scope);
            const first = yield* Scope.provide(f.open, scope);
            const id = pinRecordKey(pin("a"));
            yield* first.pins.set(pin("a"));
            yield* first.ready("a");
            yield* settle;
            if (mode !== "refresh") yield* Scope.close(scope, Exit.void);
            // A previous release kept byte roots but no record of their attachment handles.
            if (mode === "upgrade") yield* f.tables.delete(f.files, id);
            const held = yield* f.upstream.hold("new");
            f.data.tasks = [task("1", "a", "new")];
            const current = mode === "refresh" ? first : yield* f.open;
            if (mode === "refresh") yield* Effect.forkScoped(current.replica.revalidate);
            yield* held.entered;
            expect(yield* current.replica.get("Task", "1")).toMatchObject({ photo: { id: "new" } });

            const installed: PinInstallation[] = [];
            yield* current.pins.observe(id, { onInstalled: (event) => installed.push(event) });
            const previous = mode === "upgrade" ? [] : [["old"]];
            expect(installed.map((event) => [...event.files.keys()])).toEqual(previous);
            if (mode !== "upgrade") {
                expect(yield* installed[0]!.localUri("old")).toBeDefined();
                expect(yield* installed[0]!.localUri("new")).toBeUndefined();
            }
            yield* held.release;
            yield* settle;
            expect(installed.map((event) => [...event.files.keys()])).toEqual([...previous, ["new"]]);
            expect(yield* installed.at(-1)!.localUri("new")).toBeDefined();
        })
);

it.effect("a one-shot replica forgets a removed download before the next observation", () =>
    Effect.gen(function* () {
        const f = yield* fixture([task("1", "a", "x")], { live: false });
        const { pins } = yield* f.open;
        const id = pinRecordKey(pin("a"));
        const early: PinInstallation[] = [];
        yield* pins.observe(id, { onInstalled: (event) => early.push(event) });
        yield* pins.set(pin("a"));
        expect(early).toHaveLength(1);
        yield* pins.remove(id);
        const progress: PinProgress[] = [];
        const late: PinInstallation[] = [];
        yield* pins.observe(id, {
            onProgress: (event) => progress.push(event),
            onInstalled: (event) => late.push(event),
        });
        expect({ progress, late }).toEqual({ progress: [], late: [] });
        yield* pins.set(pin("a"));
        expect(early).toHaveLength(2);
        expect(late).toHaveLength(1);
        expect(late[0]!.generation).toBe(early[1]!.generation);
        expect(late[0]!.generation).not.toBe(early[0]!.generation);
    })
);

it.effect("file transfers take background load slots, and a read waiting for a slot goes first", () =>
    Effect.gen(function* () {
        const f = yield* fixture(
            [
                task("1", "a", "x"),
                task("2", "a", "y"),
                task("3", "a", "z"),
                task("4", "c", "c-photo"),
                task("5", "d", "d-photo"),
            ],
            { maxConcurrentLoads: 3 }
        );
        const x = yield* f.upstream.hold("x");
        const y = yield* f.upstream.hold("y");
        const z = yield* f.upstream.hold("z");
        const c = yield* f.fetches.hold("c");
        const { pins, ready, replica } = yield* f.open;
        yield* pins.set(pin("a"));
        yield* x.entered;
        yield* y.entered;
        yield* settle;
        // Two transfers fill the background slots. The third load slot stays free for reads.
        expect(f.upstream.counts.active).toBe(2);
        expect(f.upstream.reads).not.toContain("z");
        const read = (name: string) =>
            Effect.forkScoped(Effect.scoped(replica.demand.acquire(list(name), { resultType: "complete" })));
        const first = yield* read("c");
        yield* c.entered;
        // Every load slot is taken: the next read waits for one, and the pin's next transfer
        // waits behind it.
        const second = yield* read("d");
        yield* settle;
        expect(f.log).not.toContain("fetch d");
        yield* x.release;
        yield* Fiber.join(second);
        yield* z.entered;
        expect(f.log.indexOf("fetch d")).toBeLessThan(f.log.indexOf("file z"));
        expect(f.upstream.counts.peak).toBe(2);
        yield* y.release;
        yield* z.release;
        yield* c.release;
        yield* Fiber.join(first);
        yield* ready("a");
        expect(f.upstream.reads.sort()).toEqual(["x", "y", "z"]);
    })
);

it.effect("each observer of a download starts from its current counts and leaves the others alone", () =>
    Effect.gen(function* () {
        const f = yield* fixture([task("1", "a", "x"), task("2", "a", "y"), task("3", "a", "z")]);
        const held = yield* f.upstream.hold("x");
        const { pins, ready } = yield* f.open;
        const id = pinRecordKey(pin("a"));
        const observe = Effect.fnUntraced(function* (key: string, observer: PinObserver) {
            const scope = yield* Scope.make();
            yield* Scope.provide(pins.observe(key, observer), scope);
            return Scope.close(scope, Exit.void);
        });
        const early: PinProgress[] = [];
        const unrelated: PinProgress[] = [];
        const late: PinProgress[] = [];
        const stopEarly = yield* observe(id, {
            countResults: ({ tasks }) => (Array.isArray(tasks) ? tasks.length : undefined),
            onProgress: (event) => early.push(event),
        });
        yield* observe(pinRecordKey(pin("b")), { onProgress: (event) => unrelated.push(event) });
        yield* pins.set(pin("a"));
        yield* held.entered;
        yield* settle;
        expect(early).toEqual([
            { id, generation: expect.any(String), results: 3, files: 3, downloaded: 0, installed: false },
        ]);
        // A later observer starts from the files stored so far, which observers are told of
        // only every few files or seconds.
        yield* observe(id, {
            countResults: () => 3,
            onProgress: (event) => late.push(event),
        });
        expect(late).toMatchObject([{ id, results: 3, files: 3, downloaded: 2, installed: false }]);
        // Coalesced counts reach observers even if the last transfer is still held.
        yield* TestClock.adjust(2000);
        expect(early.at(-1)).toEqual(late[0]);
        expect(late).toHaveLength(1);
        yield* stopEarly;
        yield* held.release;
        yield* ready("a");
        expect(early).toHaveLength(2);
        expect(late.at(-1)).toMatchObject({ results: 3, files: 3, downloaded: 3, installed: true });
        expect(unrelated).toEqual([]);
        // Observing requests nothing, and the counts are saved for observers elsewhere.
        expect(yield* pins.list).toMatchObject([
            { id, ready: true, progress: { files: 3, downloaded: 3, installed: true } },
        ]);
    })
);

it.effect("an observer of a restored download starts from its saved counts and current files", () =>
    Effect.gen(function* () {
        const f = yield* fixture([task("1", "a", "x"), task("2", "a", "y")], {
            // Every restore fetches again, so it can be held.
            demand: { refresh: { maxCoverageAgeMs: 0, maxStaleAgeMs: 0 } },
        });
        const id = pinRecordKey(pin("a"));
        const first = yield* Scope.make();
        const { pins, ready } = yield* Scope.provide(f.open, first);
        yield* pins.set(pin("a"));
        yield* ready("a");
        const saved = (yield* pins.list)[0]!;
        expect(saved.progress).toEqual({ files: 2, downloaded: 2, installed: true });
        yield* Scope.close(first, Exit.void);

        const restore = yield* f.fetches.hold("a");
        const reopened = yield* f.open;
        const progress: PinProgress[] = [];
        const installed: PinInstallation[] = [];
        yield* reopened.pins.observe(id, {
            countResults: ({ tasks }) => (Array.isArray(tasks) ? tasks.length : undefined),
            onProgress: (event) => progress.push(event),
            onInstalled: (event) => installed.push(event),
        });
        yield* restore.entered;
        const counts = { id, generation: saved.generation, files: 2, downloaded: 2, installed: true };
        expect(progress).toEqual([{ ...counts, results: 2 }]);
        expect(installed).toMatchObject([{ id, generation: saved.generation }]);
        expect([...installed[0]!.files.keys()].sort()).toEqual(["x", "y"]);
        expect(yield* installed[0]!.localUri("y")).toBe(
            `file:///${(yield* reopened.blobs.metadata("y"))!.byteKey}`
        );
        // Restoring the same graph is not news.
        f.writes.installs = 0;
        yield* restore.release;
        for (let turn = 0; turn < 20 && f.writes.installs === 0; turn++) yield* settle;
        expect(f.writes.installs).toBe(1);
        expect(progress).toHaveLength(1);
        expect(installed).toHaveLength(1);
        expect(f.upstream.reads.sort()).toEqual(["x", "y"]);
    })
);
