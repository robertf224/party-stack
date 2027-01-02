import { it } from "@effect/vitest";
import { configurationError } from "@party-stack/ontology-storage/driver";
import { make as memory } from "@party-stack/ontology-storage/memory/tables";
import {
    readModuleState,
    readUpgradeProgress,
    planStorageChange,
    type ManagedChange,
    type ManagedRequest,
    type ManagedObservation,
    type StorageChange,
} from "@party-stack/ontology-storage/module";
import { Table, transactionMode } from "@party-stack/ontology-storage/tables";
import { notesUpgradeFixture } from "@party-stack/ontology-storage/testing";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { expect } from "vitest";
import { readObjects } from "./query.js";
import { objectSubset } from "./subset.js";
import { ownedFixture, upgradeFixture } from "./testing.js";

const { v1, contentAndPins } = notesUpgradeFixture;
const expected = { revision: "1", generation: 1 };
const operationId = "deploy";
const namespace = "provider-test";
const providerId = "native-job";
const failure = () => configurationError("test.provider", "Lost response.");
const active = { desired: "active" } as const;
const cancel = { desired: "cancelled" } as const;
const activation = Table.make<string>({ name: "provider-activation" });

const setup = Effect.fnUntraced(function* (cutover: "automatic" | "gated" | "atomic") {
    const tables = yield* memory();
    const options = { tables, namespace };
    const source = yield* ownedFixture({ ...options, module: v1 });
    const change = { ...options, expected, module: contentAndPins, operationId };
    const step = yield* planStorageChange(change);
    const calls: ManagedRequest[] = [];
    const plans: StorageChange[] = [];
    const operations = new Set<string>();
    const provider: ManagedChange = {
        id: "test-provider",
        plan: (request) =>
            Effect.gen(function* () {
                expect(yield* transactionMode(tables)).toBeUndefined();
                plans.push(request);
                return { cutover, keepsSourceLive: true as const, payload: "persisted" };
            }),
        reconcile: (request) =>
            Effect.gen(function* () {
                expect(yield* transactionMode(tables)).toBeUndefined();
                const status = yield* readUpgradeProgress(tables, namespace, request.operationId);
                expect(status?.managed?.driver).toBe(provider.id);
                expect(request.step).toEqual(step);
                expect(request.plan.payload).toBe("persisted");
                operations.add(request.operationId);
                calls.push(request);
                const phase: ManagedObservation["phase"] =
                    request.desired === "prepared" ? "ready" : request.desired;
                return { providerId, phase };
            }),
        // The mock provider finishes its transfer under the local fence.
        // A remote provider would verify an already current target here.
        activate: (tx, request) =>
            Effect.gen(function* () {
                expect(request.providerId).toBe(providerId);
                expect(request.desired).toBe("active");
                expect(yield* transactionMode(tables)).toBe("readwrite");
                const from = Table.make<{ id: string; body: string }>({
                    name: step.source.state.layout.objects.Note!.table,
                    keyField: "id",
                });
                const to = Table.make<{ id: string; content: string; pinned: boolean }>({
                    name: step.target.state.layout.objects.Note!.table,
                    keyField: "id",
                });
                const rows = yield* tx.query(from);
                yield* tx.putMany(
                    to,
                    rows.map(({ key, value }) => ({
                        key,
                        value: { id: value.id, content: value.body, pinned: false },
                    }))
                );
                yield* tx.put(activation, request.operationId, providerId);
            }),
    };
    const open = (overrides: Partial<ManagedChange> = {}, id = operationId) =>
        upgradeFixture({
            ...change,
            operationId: id,
            store: { migrations: { ...provider, ...overrides } },
        });
    const revision = readModuleState(tables, namespace).pipe(Effect.map((r) => r?.revision));
    const write = (body: string) => source.storage.transaction((tx) => tx.put("Note", { id: "a", body }));
    const read = Effect.gen(function* () {
        const target = yield* ownedFixture({ ...options, module: contentAndPins });
        return (yield* readObjects(target, objectSubset("Note"))).rows.map((r) => r.value);
    });
    return { tables, change, provider, step, open, revision, write, read, plans, calls, operations };
});

it.effect("a gated provider owns preparation across a lost submission, cutover and failed activation", () =>
    Effect.gen(function* () {
        const { tables, change, provider, step, open, revision, write, read, plans, calls, operations } =
            yield* setup("gated");
        const first = yield* open({
            reconcile: (req) => provider.reconcile(req).pipe(Effect.andThen(Effect.fail(failure()))),
        });
        expect(plans).toEqual([step]);
        expect(calls).toHaveLength(0);
        expect(Exit.isFailure(yield* Effect.exit(first.advance()))).toBe(true);
        expect((yield* first.status).managed?.providerId).toBeUndefined();
        expect(Exit.isFailure(yield* Effect.exit(upgradeFixture(change)))).toBe(true);
        expect(Exit.isFailure(yield* Effect.exit(open({ id: "other" })))).toBe(true);
        expect(Exit.isFailure(yield* Effect.exit(open({}, "competitor")))).toBe(true);
        const second = yield* open({ plan: () => Effect.die("Re-planned an existing operation") });
        expect(yield* second.advance()).toMatchObject({ phase: "ready", managed: { providerId } });
        yield* write("during preparation");
        const third = yield* open({
            reconcile: (req) => provider.reconcile(req).pipe(Effect.andThen(Effect.fail(failure()))),
        });
        expect(Exit.isFailure(yield* Effect.exit(third.advance(active)))).toBe(true);
        expect((yield* third.status).managed?.desired).toBe("active");
        expect(Exit.isFailure(yield* Effect.exit(third.advance(cancel)))).toBe(true);
        expect(yield* revision).toBe("1");

        const fourth = yield* open({
            activate: (tx, request) =>
                provider.activate(tx, request).pipe(Effect.andThen(Effect.fail(failure()))),
        });
        expect(Exit.isFailure(yield* Effect.exit(fourth.advance()))).toBe(true);
        expect(yield* tables.get(activation, operationId)).toBeUndefined();
        expect(yield* fourth.status).toMatchObject({
            phase: "activating",
            managed: { observed: "active", providerId },
        });
        expect(yield* revision).toBe("1");
        yield* write("still serving");
        const fifth = yield* open({ reconcile: () => Effect.die("Already have a durable cutover receipt") });
        expect(yield* fifth.advance()).toMatchObject({
            phase: "active",
            copiedRows: 0,
            to: { generation: 2 },
        });
        expect(yield* tables.get(activation, operationId)).toBe(providerId);
        expect(yield* revision).toBe("2");
        expect(yield* read).toEqual([{ id: "a", content: "still serving", pinned: false }]);
        expect(calls.map((c) => [c.desired, c.providerId])).toEqual([
            ["prepared", undefined],
            ["prepared", undefined],
            ["active", providerId],
            ["active", providerId],
        ]);
        expect(plans).toHaveLength(1);
        expect([...operations]).toEqual([operationId]);
        expect((yield* (yield* upgradeFixture(change)).advance(active)).phase).toBe("active");
    })
);
it.effect("automatic physical completion can beat cancellation but needs logical approval", () =>
    Effect.gen(function* () {
        const { open, revision, provider, write, read } = yield* setup("automatic");
        const handle = yield* open({
            reconcile: (req) =>
                provider.reconcile(req).pipe(Effect.as({ phase: "active" as const, providerId })),
        });
        expect(yield* handle.advance(cancel)).toMatchObject({
            phase: "ready",
            managed: { observed: "active", desired: "prepared" },
        });
        expect(Exit.isFailure(yield* Effect.exit(handle.advance(cancel)))).toBe(true);
        yield* write("after switch");
        expect(yield* revision).toBe("1");
        expect((yield* (yield* open()).advance(active)).phase).toBe("active");
        expect(yield* read).toEqual([{ id: "a", content: "after switch", pinned: false }]);
    })
);
it.effect("a delayed ready response cannot undo a cancellation or steal the next reservation", () =>
    Effect.gen(function* () {
        const { open, revision, provider } = yield* setup("gated");
        const sent = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const worker = yield* open({
            reconcile: (req) =>
                provider.reconcile(req).pipe(
                    Effect.tap(() => Deferred.succeed(sent, undefined)),
                    Effect.tap(() => Deferred.await(release))
                ),
        });
        const blocked = yield* Effect.forkChild(worker.advance());
        yield* Deferred.await(sent);
        const lost = yield* open({ reconcile: () => Effect.fail(failure()) });
        expect(Exit.isFailure(yield* Effect.exit(lost.advance(cancel)))).toBe(true);
        expect((yield* worker.status).phase).toBe("cancelling");
        const again = yield* open();
        expect((yield* again.advance()).phase).toBe("cancelled");
        const next = yield* open({}, "new");
        yield* Deferred.succeed(release, undefined);
        expect((yield* Fiber.join(blocked)).phase).toBe("cancelled");
        expect((yield* next.status).phase).toBe("preparing");
        expect(yield* revision).toBe("1");
        expect((yield* next.advance(cancel)).phase).toBe("cancelled");
    })
);
it.effect(
    "the gate stages first, rejects an early switch or a different remote job, and survives a restart",
    () =>
        Effect.gen(function* () {
            const { open, calls, revision } = yield* setup("gated");
            const bad = yield* open({ reconcile: () => Effect.succeed({ phase: "active" as const }) });
            expect(Exit.isFailure(yield* Effect.exit(bad.advance(active)))).toBe(true);
            const valid = yield* open();
            expect((yield* valid.advance()).phase).toBe("ready");
            const mismatch = yield* open({
                reconcile: () => Effect.succeed({ phase: "active" as const, providerId: "wrong" }),
            });
            expect(Exit.isFailure(yield* Effect.exit(mismatch.advance()))).toBe(true);
            expect(yield* revision).toBe("1");
            expect((yield* valid.advance()).phase).toBe("active");
            expect(calls.map((c) => c.desired)).toEqual(["prepared", "active"]);
        })
);
it.effect("declining a plan selects the portable copy for every future attempt", () =>
    Effect.gen(function* () {
        const { open, write, read, calls, plans } = yield* setup("atomic");
        yield* write("portable");
        const first = yield* open({ plan: () => Effect.succeed(undefined) });
        expect(yield* first.advance()).toMatchObject({ phase: "catchingUp", copiedRows: 1 });
        const reopened = yield* open();
        expect((yield* reopened.advance(active)).phase).toBe("active");
        expect(calls).toHaveLength(0);
        expect(plans).toHaveLength(0);
        expect(yield* read).toEqual([{ id: "a", content: "portable", pinned: false }]);
    })
);

it.effect(
    "an early activation request can be abandoned while a gated provider has only received prepare",
    () =>
        Effect.gen(function* () {
            const { open, calls, revision } = yield* setup("gated");
            const handle = yield* open();
            expect((yield* handle.advance(active)).phase).toBe("ready");
            expect((yield* handle.advance(cancel)).phase).toBe("cancelled");
            expect(calls.map((c) => c.desired)).toEqual(["prepared", "cancelled"]);
            expect(yield* revision).toBe("1");
        })
);
