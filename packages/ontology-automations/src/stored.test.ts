import { it } from "@effect/vitest";
import { BackendError, type ActionRequest, type OntologyBackendService } from "@party-stack/ontology-backend";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { automationBuilder, schema as s } from "@party-stack/ontology-spec";
import { updateObject } from "@party-stack/ontology-spec/program";
import { eq, queryBuilder } from "@party-stack/ontology-spec/query";
import { Runtime } from "@party-stack/runtime";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { fixture } from "./fixture.js";
import { ownedQuery, runStoredAutomations, type AutomationQuery, type StoredAutomation } from "./index.js";

// A tenant can store rules in an ordinary, separately authorized ontology.
// Neither the engine nor the domain contract needs a reserved Automation type.
const fields = { id: s.string(), enabled: s.boolean(), definition: s.unknown() };
const catalog = s.ontology({
    id: "preferences",
    objectTypes: { Rule: s.objectType({ primaryKey: "id", properties: fields }) },
    actionTypes: (actions) => ({
        save: s.actionType({ parameters: fields, program: (args) => [actions.createObject("Rule", args)] }),
        edit: s.actionType({
            parameters: {
                rule: actions.objectReference("Rule"),
                definition: s.unknown(),
                enabled: s.boolean(),
            },
            program: ({ rule, definition, enabled }) => [updateObject(rule, { definition, enabled })],
        }),
    }),
});
const selected = queryBuilder<typeof catalog.Type>()
    .from({ r: "Rule" })
    .where(({ r }) => eq(r.enabled, true))
    .select(({ r }) => ({ id: r.id, definition: r.definition }));
const ontology = s.ontology({
    id: "hiring",
    objectTypes: {
        Candidate: s.objectType({ primaryKey: "id", properties: { id: s.string(), stage: s.string() } }),
        Review: s.objectType({ primaryKey: "candidate", properties: { candidate: s.string() } }),
    },
    actionTypes: ({ createObject }) => ({
        requestReview: s.actionType({
            parameters: { candidate: s.string() },
            program: (args) => [createObject("Review", args)],
        }),
    }),
});
const rule = (stage: string) =>
    automationBuilder(ontology).onEnter(
        queryBuilder<typeof ontology.Type>()
            .from({ c: "Candidate" })
            .where(({ c }) => eq(c.stage, stage))
            .select(({ c }) => ({ candidate: c.id })),
        { action: "requestReview" }
    );
const ready = rule("ready");
const offline = new BackendError({
    operation: "applyAction",
    kind: "Unavailable",
    actionOutcome: "not-committed",
    message: "offline",
    retryable: true,
});
const setup = Effect.gen(function* () {
    const { open } = yield* fixture();
    const start = Effect.fnUntraced(function* () {
        const runtime = yield* open;
        const preferences = yield* makeOwnedBackend({ namespace: "preferences", ir: catalog }).pipe(
            Effect.provideService(Runtime, runtime)
        );
        const owner = yield* makeOwnedBackend({ namespace: "hiring", ir: ontology }).pipe(
            Effect.provideService(Runtime, runtime)
        );
        const enabled = ownedQuery(preferences, selected);
        const install = (
            backend: OntologyBackendService = owner,
            query: AutomationQuery<StoredAutomation> = enabled,
            identity = "sam"
        ) =>
            runStoredAutomations({ name: "mine", ontology, query }, { backend, identity, owner }).pipe(
                Effect.provideService(Runtime, runtime)
            );
        const save = (id: string, definition: unknown = ready) =>
            preferences.applyAction({
                id: crypto.randomUUID(),
                name: "save",
                parameters: { id, enabled: true, definition },
            });
        const edit = (rule: string, enabled: boolean, definition: unknown = ready) =>
            preferences.applyAction({
                id: crypto.randomUUID(),
                name: "edit",
                parameters: { rule, enabled, definition },
            });
        const put = (id: string, stage = "ready") =>
            owner.storage.transaction((tx) => tx.put("Candidate", { id, stage }));
        const get = (id: string) => owner.storage.read((tx) => tx.get("Review", id));
        return { runtime, owner, enabled, install, save, edit, put, get, wake: runtime.scheduler.wake };
    });
    return start;
});
it.effect(
    "saving, replacing, disabling and resuming a rule are normal edits, with no backfill",
    ({ expect }) =>
        Effect.gen(function* () {
            const start = yield* setup;
            const { runtime, install, save, edit, put, get, wake } = yield* start();
            const handle = yield* install();
            yield* runtime.scheduler.start;
            yield* put("first");
            yield* save("review");
            yield* wake;
            expect(yield* handle.status("review")).toBe("active");
            yield* put("second");
            yield* put("third", "final");
            yield* wake;
            expect(yield* get("first")).toBeUndefined();
            expect(yield* get("second")).toEqual({ candidate: "second" });
            const delivered = yield* handle.delivery("review", "second");
            expect(delivered).toMatchObject({ status: "completed", attempt: 1 });
            expect(delivered).not.toHaveProperty("dispatch");
            expect(delivered).not.toHaveProperty("signature");
            yield* edit("review", true, rule("final"));
            expect(yield* handle.delivery("review", "second")).toBeUndefined();
            yield* wake;
            expect(yield* handle.delivery("review", "second")).toBeUndefined();
            yield* put("fourth", "final");
            yield* wake;
            expect(yield* get("third")).toBeUndefined();
            expect(yield* get("fourth")).toEqual({ candidate: "fourth" });
            yield* edit("review", false);
            yield* wake;
            expect(yield* handle.status("review")).toBeUndefined();
            yield* put("fifth", "final");
            yield* edit("review", true, rule("final"));
            yield* wake;
            yield* wake;
            expect(yield* get("fifth")).toBeUndefined();
            yield* put("sixth", "final");
            yield* wake;
            expect(yield* get("sixth")).toBeDefined();
        })
);
it.effect(
    "untrusted rules cannot supply their own authority, block siblings or keep a previous trigger alive",
    ({ expect }) =>
        Effect.gen(function* () {
            const start = yield* setup;
            const { runtime, install, save, edit, put, get, wake } = yield* start();
            yield* save("privileged", { ...ready, runAs: "installer" });
            yield* save("missing", { ...ready, action: "deleteEverything" });
            yield* save("nested", { kind: "catalog", query: ready.query });
            yield* put("first", "waiting");
            yield* put("second", "waiting");
            // Well formed, but this data cannot be keyed by a non-unique stage.
            yield* save(
                "ambiguous",
                automationBuilder(ontology).onEnter(
                    queryBuilder<typeof ontology.Type>()
                        .from({ c: "Candidate" })
                        .select(({ c }) => ({ candidate: c.id, bucket: c.stage })),
                    { key: "bucket", action: "requestReview" }
                )
            );
            yield* save("good");
            const handle = yield* install();
            yield* runtime.scheduler.start;
            expect(yield* handle.status("privileged")).toBe("invalid");
            expect(yield* handle.status("missing")).toBe("invalid");
            expect(yield* handle.status("nested")).toBe("invalid");
            expect(yield* handle.status("ambiguous")).toBe("invalid");
            expect(yield* handle.status("good")).toBe("active");
            yield* put("a");
            yield* wake;
            expect(yield* get("a")).toBeDefined();
            yield* edit("good", true, { ...ready, query: [] });
            yield* put("b");
            yield* wake;
            expect(yield* handle.status("good")).toBe("invalid");
            expect(yield* get("b")).toBeUndefined();
        })
);
it.effect("a restart resumes one pending receipt without rearming a disabled retry", ({ expect }) =>
    Effect.gen(function* () {
        const start = yield* setup;
        const sent: ActionRequest[] = [];
        const first = yield* Scope.fork(yield* Effect.scope);
        const a = yield* Scope.provide(start(), first);
        yield* a.save("review");
        yield* Scope.provide(
            a.install({
                ...a.owner,
                applyAction: (req) => {
                    sent.push(req);
                    return Effect.fail(offline);
                },
            }),
            first
        );
        yield* a.runtime.scheduler.start;
        yield* a.put("one");
        yield* a.wake;
        expect(sent).toHaveLength(1);
        yield* Scope.close(first, Exit.void);
        const b = yield* start();
        yield* b.install({
            ...b.owner,
            applyAction: (req) => {
                sent.push(req);
                return req.parameters.candidate === "two" ? Effect.fail(offline) : b.owner.applyAction(req);
            },
        });
        yield* b.runtime.scheduler.start;
        // Tuning throughput replaces the listener without turning the pending
        // occurrence into a fresh baseline or issuing a second action id.
        yield* b.edit("review", true, { ...ready, concurrency: 3 });
        yield* b.wake;
        expect(sent).toHaveLength(1);
        yield* TestClock.adjust(1000);
        yield* b.wake;
        expect(sent[1]).toEqual(sent[0]);
        expect(yield* b.get("one")).toBeDefined();
        yield* b.put("two");
        yield* b.wake;
        expect(sent).toHaveLength(3);
        yield* b.edit("review", false);
        yield* TestClock.adjust(1000);
        yield* b.wake;
        yield* b.edit("review", true);
        yield* b.wake;
        yield* TestClock.adjust(60_000);
        yield* b.wake;
        expect(sent).toHaveLength(3);
        expect(yield* b.get("two")).toBeUndefined();
    })
);
it.effect(
    "a catalog edit during dispatch fences the remaining rows before the next scheduler pass",
    ({ expect }) =>
        Effect.gen(function* () {
            const start = yield* setup;
            const { runtime, install, owner, save, edit, put, wake } = yield* start();
            yield* save("review");
            const sent: ActionRequest[] = [];
            const handle = yield* install({
                ...owner,
                applyAction: (request) =>
                    Effect.gen(function* () {
                        sent.push(request);
                        if (sent.length === 1) yield* edit("review", false);
                        return yield* owner.applyAction(request);
                    }),
            });
            yield* runtime.scheduler.start;
            yield* put("a");
            yield* put("b");
            yield* wake;
            expect(sent).toHaveLength(1);
            expect(yield* handle.status("review")).toBe("unavailable");
            yield* wake;
            expect(yield* handle.status("review")).toBeUndefined();
            expect(sent).toHaveLength(1);
        })
);
it.effect(
    "ambiguous selection or a failed catalog read suspends existing triggers until the catalog is current",
    ({ expect }) =>
        Effect.gen(function* () {
            const start = yield* setup;
            const { runtime, install, owner, enabled, save, put, wake, get } = yield* start();
            yield* save("review");
            let mode = "normal";
            const handle = yield* install(owner, {
                ...enabled,
                read: Effect.gen(function* () {
                    if (mode === "offline") return yield* offline;
                    const view = yield* enabled.read;
                    return mode === "duplicate" ? { rows: [...view.rows, ...view.rows] } : view;
                }),
            });
            yield* runtime.scheduler.start;
            for (const m of ["duplicate", "offline"]) {
                mode = m;
                yield* handle.invalidate;
                yield* put("a");
                yield* wake;
                expect(yield* handle.status("review")).toBe("unavailable");
                expect(yield* get("a")).toBeUndefined();
            }
            mode = "normal";
            yield* TestClock.adjust(60_000);
            yield* wake;
            expect(yield* handle.status("review")).toBe("active");
            expect(yield* get("a")).toBeDefined();
        })
);
