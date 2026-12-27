import { it } from "@effect/vitest";
import { BackendError, type ActionRequest, type OntologyBackendService } from "@party-stack/ontology-backend";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { module, schema as s } from "@party-stack/ontology-spec";
import { eq, queryBuilder } from "@party-stack/ontology-spec/query";
import { buildModule, encodeRelease, decodeRelease } from "@party-stack/ontology-storage/module";
import { Runtime } from "@party-stack/runtime";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { fixture } from "./fixture.js";
import { runAutomations } from "./index.js";

const ontology = s.ontology({
    id: "support",
    objectTypes: {
        Ticket: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), ready: s.boolean(), author: s.string() },
        }),
        Notice: s.objectType({
            primaryKey: "ticket",
            properties: { ticket: s.string(), recipient: s.string() },
        }),
    },
    actionTypes: ({ createObject }) => ({
        mark: s.actionType({
            parameters: { author: s.string() },
            program: ({ author }) => [createObject("Notice", { ticket: author, recipient: author })],
        }),
        notify: s.actionType({
            parameters: { ticket: s.string(), recipient: s.string() },
            program: (args) => [createObject("Notice", args)],
        }),
    }),
});
const tickets = queryBuilder<typeof ontology.Type>()
    .from({ t: "Ticket" })
    .where(({ t }) => eq(t.ready, true))
    .select(({ t }) => ({ ticket: t.id, recipient: t.author }));
const release = decodeRelease(
    encodeRelease(
        buildModule(
            module({
                ontology,
                automations: ({ onEnter }) => ({
                    notices: onEnter(tickets, { action: "notify" }),
                }),
            })
        )
    )
);
const setup = Effect.gen(function* () {
    const { open, slot } = yield* fixture();
    const runtime = yield* open;
    const owner = yield* makeOwnedBackend({ ir: ontology }).pipe(Effect.provideService(Runtime, runtime));
    const put = (id: string, ready: boolean, author = "a") =>
        owner.storage.transaction((tx) => tx.put("Ticket", { id, ready, author }));
    const get = (ticket: string) => owner.storage.read((tx) => tx.get("Notice", ticket));
    const start = (backend: OntologyBackendService, version?: string) =>
        runAutomations({ ...release.manifest, version }, { backend, owner, identity: "service" }).pipe(
            Effect.provideService(Runtime, runtime),
            Effect.map((handles) => {
                const handle = handles.get("notices")!;
                if (!("state" in handle)) throw new Error("Expected a leaf rule.");
                return handle;
            })
        );
    return { runtime, owner, slot, put, get, start, wake: runtime.scheduler.wake };
});

it.effect("an action whose acknowledgement is lost survives a rollout and only writes once", ({ expect }) =>
    Effect.gen(function* () {
        const { owner, runtime, wake, put, get, start } = yield* setup;
        yield* put("existing", true);
        const sent: ActionRequest[] = [];
        const destination = {
            ...owner,
            applyAction: (request: ActionRequest) =>
                Effect.gen(function* () {
                    sent.push(request);
                    const receipt = yield* owner.applyAction(request);
                    if (sent.length === 1)
                        return yield* new BackendError({
                            operation: "applyAction",
                            kind: "Unavailable",
                            retryable: true,
                            message: "lost",
                            actionOutcome: "unknown",
                        });
                    return receipt;
                }),
        };
        const session = yield* Scope.fork(yield* Effect.scope);
        const first = yield* Scope.provide(start(destination, "1.0.0"), session);
        yield* runtime.scheduler.start;
        yield* put("new", true);
        yield* wake;
        expect(yield* get("new")).toEqual({ ticket: "new", recipient: "a" });
        expect((yield* first.state("new"))?.status).toBe("retrying");
        expect(yield* get("existing")).toBeUndefined();
        yield* Scope.close(session, Exit.void);
        const second = yield* start(destination, "1.0.1");
        yield* wake;
        expect(sent).toHaveLength(1);
        yield* TestClock.adjust(1_000);
        yield* wake;
        expect(sent).toHaveLength(2);
        expect(sent[1]).toEqual(sent[0]);
        expect((yield* second.state("new"))?.status).toBe("completed");
        yield* put("existing", false);
        yield* put("new", true, "b");
        yield* wake;
        expect(sent).toHaveLength(2);
        yield* put("existing", true);
        yield* wake;
        expect(yield* get("existing")).toEqual({ ticket: "existing", recipient: "a" });
        expect(sent[2]?.id).not.toBe(sent[0]!.id);
    })
);
it.effect("an old delivery id cannot be retried with a different payload", ({ expect }) =>
    Effect.gen(function* () {
        const { owner, runtime, wake, put, start } = yield* setup;
        const sent: ActionRequest[] = [];
        const handle = yield* start({
            ...owner,
            applyAction: (request) =>
                Effect.gen(function* () {
                    sent.push(request);
                    return yield* new BackendError({
                        operation: "applyAction",
                        kind: "Unavailable",
                        retryable: true,
                        message: "offline",
                    });
                }),
        });
        yield* runtime.scheduler.start;
        yield* put("T", true, "first");
        yield* wake;
        yield* put("T", true, "second");
        yield* TestClock.adjust(1000);
        yield* wake;
        expect(sent).toHaveLength(1);
        expect(yield* handle.state("T")).toMatchObject({ status: "failed", attempt: 1 });
        expect(yield* handle.retry("T")).toBe(true);
        yield* wake;
        expect(sent).toHaveLength(1);
        yield* put("T", false);
        yield* wake;
        yield* put("T", true, "second");
        yield* wake;
        expect(sent[1]?.parameters).toEqual({ ticket: "T", recipient: "second" });
        expect(sent[1]?.id).not.toBe(sent[0]!.id);
    })
);
it.effect("a remote source must accept keyed retries and observes arrivals while offline", ({ expect }) =>
    Effect.gen(function* () {
        const { owner, put, get } = yield* setup;
        const { open } = yield* fixture();
        const runtime = yield* open;
        const install = (backend: OntologyBackendService) =>
            runAutomations(release.manifest, { backend, identity: "service", recheckMs: 250 }).pipe(
                Effect.provideService(Runtime, runtime)
            );
        expect(
            yield* Effect.isFailure(install({ ...owner, supportsIdempotency: false, actionCapabilities: [] }))
        ).toBe(true);
        yield* install({
            ...owner,
            watch: undefined,
            changes: undefined,
            liveQuery: undefined,
            supports: undefined,
        });
        yield* runtime.scheduler.start;
        yield* put("remote", true);
        yield* TestClock.adjust(250);
        yield* runtime.scheduler.wake;
        expect(yield* get("remote")).toMatchObject({ ticket: "remote" });
    })
);

it.effect(
    "an inferred group key identifies a result independently of the contributing objects",
    ({ expect }) =>
        Effect.gen(function* () {
            const { owner, runtime, put, wake } = yield* setup;
            const teams = queryBuilder<typeof ontology.Type>()
                .from({ t: "Ticket" })
                .where(({ t }) => eq(t.ready, true))
                .groupBy(({ t }) => ({ name: t.author }))
                .select(({ name }) => ({ author: name }));
            const grouped = buildModule(
                module({
                    ontology,
                    automations: ({ onEnter }) => ({ byAuthor: onEnter(teams, { action: "mark" }) }),
                })
            );
            const seen: ActionRequest[] = [];
            const handles = yield* runAutomations(grouped.manifest, {
                owner,
                identity: "service",
                backend: {
                    ...owner,
                    applyAction: (request) =>
                        Effect.sync(() => {
                            seen.push(request);
                            return { outcome: "committed" as const, operationId: request.id };
                        }),
                },
            }).pipe(Effect.provideService(Runtime, runtime));
            yield* runtime.scheduler.start;
            yield* put("a", true, "team");
            yield* wake;
            yield* put("b", true, "team");
            yield* put("a", false, "team");
            yield* wake;
            expect(seen.map((r) => r.parameters)).toEqual([{ author: "team" }]);
            const handle = handles.get("byAuthor")!;
            if (!("state" in handle)) throw new Error("Expected a leaf rule.");
            expect((yield* handle.state("team"))?.status).toBe("completed");
            yield* put("b", false, "team");
            yield* wake;
            yield* put("b", true, "team");
            yield* wake;
            expect(seen).toHaveLength(2);
            expect(seen[0]!.id).not.toBe(seen[1]!.id);
        })
);
