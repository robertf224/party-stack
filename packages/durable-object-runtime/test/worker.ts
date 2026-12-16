import { createLiveOntology } from "@party-stack/ontology";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { beforeCommit, Table } from "@party-stack/ontology-storage/tables";
import {
    runSQLiteOntologyConformanceCase,
    sqliteOntologyConformanceIR,
    type SQLiteOntologyConformanceCaseId,
} from "@party-stack/ontology/testing/sqlite";
import { makeSQLiteTestBackend } from "@party-stack/ontology/testing/sqliteBackend";
import { Runtime, RuntimePartition } from "@party-stack/runtime";
import { queryOnce } from "@tanstack/db";
import { DurableObject } from "cloudflare:workers";
import { Clock, Effect, Scope } from "effect";
import { makeDurableObjectRuntime, type DurableObjectRuntimeService } from "../src/index.js";
import { NativeAlarm } from "../src/nativeAlarm.js";
import { r2Prefix } from "../src/r2Keys.js";
import {
    makeDurableObjectOntologyStorage,
    makeR2Bytes,
    createDurableObjectSQLiteDatabase,
    destroyDurableObjectOntologyStorage,
    type DurableObjectSQLiteDatabase,
} from "../src/storage.js";
import { testBucket, withTestRuntime } from "./bindings.js";
import { runProxyScenario } from "./proxy.js";

interface TestEnvironment {
    BLOBS: R2Bucket;
}

export class DurableObjectOntologyTest extends DurableObject<TestEnvironment> {
    readonly database: DurableObjectSQLiteDatabase;
    readonly initialized: Promise<void>;

    constructor(state: DurableObjectState, environment: TestEnvironment) {
        super(state, environment);
        this.database = createDurableObjectSQLiteDatabase(state.storage);
        this.initialized = state.blockConcurrencyWhile(async () => {
            const binding = makeSQLiteTestBackend({
                ir: sqliteOntologyConformanceIR,
                database: this.database,
                name: "sqlite",
            });
            const ontology = await createLiveOntology({
                ir: sqliteOntologyConformanceIR,
                backend: binding,
            });
            await ontology.cleanup();
        });
    }

    async runConformance(id: SQLiteOntologyConformanceCaseId): Promise<void> {
        await this.initialized;
        await runSQLiteOntologyConformanceCase(id, this.database);
    }

    async runProxy(kind: "proxy" | "cached-proxy") {
        await this.initialized;
        return Effect.runPromise(Effect.scoped(runProxyScenario(this.ctx.storage, kind)));
    }

    withOntology<A>(
        inline: boolean,
        body: (ontology: Awaited<ReturnType<typeof createLiveOntology>>) => Promise<A>
    ) {
        const state = this.ctx;
        const bucket = this.env.BLOBS;
        return Effect.runPromise(
            withTestRuntime(
                Effect.scoped(
                    Effect.gen(function* () {
                        const storage = yield* makeDurableObjectOntologyStorage({
                            storage: state.storage,
                            ontologyId: "ontology",
                            bytes: inline
                                ? undefined
                                : yield* makeR2Bytes({
                                      bucket: testBucket(bucket),
                                      installationId: state.id.toString(),
                                      ontologyId: "ontology",
                                  }),
                        });
                        const runtime = yield* Runtime.make({
                            tables: storage.tables,
                            blobBytes: storage.bytes,
                        }).pipe(
                            Effect.provideService(RuntimePartition, {
                                owner: "fixture",
                                namespace: "ontology",
                            })
                        );
                        const backend = yield* makeOwnedBackend({
                            ir: sqliteOntologyConformanceIR,
                            namespace: "ontology",
                            blobs: storage.blobs,
                            maintenance: false,
                        }).pipe(Effect.provideService(Runtime, runtime));
                        const ontology = yield* Effect.acquireRelease(
                            Effect.promise(() =>
                                createLiveOntology({
                                    ir: sqliteOntologyConformanceIR,
                                    backend: Effect.succeed(backend),
                                    context: { user: "fixture" },
                                })
                            ),
                            (ontology) => Effect.promise(() => ontology.cleanup())
                        );
                        return yield* Effect.promise(() => body(ontology));
                    })
                ),
                bucket
            )
        );
    }

    createAndListNote(id?: string, title?: string): Promise<string[]> {
        return this.withOntology(true, async (ontology) => {
            if (id && title) await ontology.actions.createNote!({ id, title });
            await queryOnce((query) =>
                query.from({ note: ontology.objects.Note! }).select(({ note }) => note)
            );
            return [...ontology.objects.Note!.values()].map((note) => String(note.title));
        });
    }

    runR2Backend() {
        return this.withOntology(false, async (ontology) => {
            const created = await ontology.attachments.create(
                new Blob(["r2-content"], { type: "text/plain" }),
                {
                    target: { kind: "objectProperty", objectType: "Asset", property: "attachment" },
                }
            );
            await ontology.actions.createAsset!({ id: "asset-1", attachment: created.attachment });
            const blob = await ontology.attachments.blob(created.attachment);
            const inline = this.database
                .prepare("SELECT COUNT(*) AS count FROM party_blob_generations")
                .get() as {
                count: number;
            };
            return { content: await blob.text(), type: blob.type, sqlBytesAreExternal: inline.count === 0 };
        });
    }

    runInlineBackendWithoutR2() {
        return this.withOntology(true, async (ontology) => {
            const created = await ontology.attachments.create(new Blob(["inline"], { type: "text/plain" }), {
                target: { kind: "objectProperty", objectType: "Asset", property: "attachment" },
            });
            await ontology.actions.createAsset!({ id: "inline-asset", attachment: created.attachment });
            const inline = this.database
                .prepare("SELECT COUNT(*) AS count FROM party_blob_generations")
                .get() as {
                count: number;
            };
            return inline.count > 0;
        });
    }

    async runR2Destruction(): Promise<{
        quiesced: boolean;
        r2Empty: boolean;
    }> {
        await this.runR2Backend();
        let quiesced = false;
        const installationId = this.ctx.id.toString();
        await Effect.runPromise(
            withTestRuntime(
                destroyDurableObjectOntologyStorage({
                    storage: this.ctx.storage,
                    bucket: testBucket(this.env.BLOBS),
                    installationId,
                    quiesce: Effect.sync(() => {
                        quiesced = true;
                    }),
                }),
                this.env.BLOBS
            )
        );
        const listed = await this.env.BLOBS.list({
            prefix: await r2Prefix({ installationId, ontologyId: "ontology" }),
        });
        return {
            quiesced,
            r2Empty: listed.objects.length === 0,
        };
    }

    async destroyStorage(): Promise<void> {
        await Effect.runPromise(
            withTestRuntime(
                destroyDurableObjectOntologyStorage({
                    storage: this.ctx.storage,
                    bucket: testBucket(this.env.BLOBS),
                    installationId: this.ctx.id.toString(),
                    quiesce: Effect.void,
                }),
                this.env.BLOBS
            )
        );
    }

    fetch(): Response {
        return new Response("ok");
    }
}

export default {
    fetch(): Response {
        return new Response("ok");
    },
};

export { AlchemyOntologyTest } from "./alchemy.js";

const deadlines = Table.make<{ at: number }>({ name: "test:deadlines" });

export class RuntimeAlarmTest extends DurableObject<TestEnvironment> {
    readonly scope = Effect.runSync(Scope.make());
    readonly host: Promise<DurableObjectRuntimeService>;
    runs = 0;

    constructor(state: DurableObjectState, environment: TestEnvironment) {
        super(state, environment);
        const count = () => {
            this.runs++;
        };
        this.host = state.blockConcurrencyWhile(() =>
            Effect.runPromise(
                Effect.gen(function* () {
                    const host = yield* makeDurableObjectRuntime({
                        storage: state.storage,
                        owner: state.id.toString(),
                        namespace: "runtime-alarm",
                    });
                    const { tables, scheduler } = host.runtime;
                    const next = Effect.map(tables.get(deadlines, "task"), (row) => row?.at ?? null);
                    yield* scheduler.register("task", {
                        next,
                        runDue: tables.withTransaction(
                            Effect.gen(function* () {
                                const at = yield* next;
                                const now = yield* Clock.currentTimeMillis;
                                if (at === null || at > now) return;
                                yield* tables.put(deadlines, "task", { at: now + 60_000 });
                                yield* scheduler.refresh;
                                count();
                            })
                        ),
                    });
                    yield* scheduler.start;
                    return host;
                }).pipe(Scope.provide(this.scope))
            )
        );
    }

    async edit(at: number | null, rollback = false) {
        const { tables, scheduler } = (await this.host).runtime;
        let staged: number | null | undefined;
        const result = await Effect.runPromise(
            Effect.result(
                tables.withTransaction(
                    Effect.gen(function* () {
                        if (at === null) yield* tables.delete(deadlines, "task");
                        else yield* tables.put(deadlines, "task", { at });
                        yield* scheduler.refresh;
                        // This runs after the scheduler prepared its write. Observe the native
                        // slot inside the transaction before deliberately aborting the attempt.
                        if (rollback)
                            yield* beforeCommit(
                                tables,
                                Effect.gen(function* () {
                                    const active = yield* NativeAlarm;
                                    if (active) staged = yield* Effect.promise(() => active.txn.getAlarm());
                                    return yield* Effect.fail("rollback");
                                })
                            );
                    })
                )
            )
        );
        return { result: result._tag, staged, ...(await this.state()) };
    }

    async state() {
        const { tables } = (await this.host).runtime;
        const row = await Effect.runPromise(tables.get(deadlines, "task"));
        return { runs: this.runs, alarm: await this.ctx.storage.getAlarm(), at: row?.at ?? null };
    }

    override async alarm() {
        await Effect.runPromise((await this.host).alarm);
    }
}
