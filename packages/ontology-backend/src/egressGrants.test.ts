import { it } from "@effect/vitest";
import {
    adapter,
    ObjectEdit,
    Expression,
    schema as s,
    type EgressReference,
    type OntologyReference,
} from "@party-stack/ontology-spec";
import { createOntology, deriveEgress, lookup, updateObject } from "@party-stack/ontology-spec/program";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { buildModule, guestAction } from "@party-stack/ontology-storage/module";
import { Effect } from "effect";
import { executeAction } from "./actions.js";
import { CurrentInvocation } from "./invocation.js";
import { deployFixture, ownedFixture } from "./testing.js";

const saved = s.egressReference("saved");
const fields = { id: s.string(), label: s.string(), access: s.optional(saved) };
const account = s.objectType({ primaryKey: "id", properties: fields });
const guest = adapter("directory", { imports: { api: s.egressReference() }, run: "people" });
const ir = s.ontology({
    id: "accounts",
    objectTypes: {
        Account: account,
        Source: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), data: s.ontologyReference() },
        }),
    },
    actionTypes: ({ createObject, objectReference }) => ({
        approve: s.actionType({
            parameters: { account: objectReference("Account") },
            program: ({ account }) => [updateObject(account, { access: deriveEgress("saved") })],
        }),
        approveMany: s.actionType({
            parameters: { accounts: s.list(objectReference("Account")) },
            program: () => [
                ObjectEdit.updateObject({
                    object: { name: "accounts" },
                    values: [{ property: ["access"], value: Expression.deriveEgress("saved") }],
                }),
            ],
        }),
        revoke: s.actionType({
            parameters: { account: objectReference("Account") },
            program: ({ account }) => [updateObject(account, { access: null })],
        }),
        rename: s.actionType({
            parameters: { account: objectReference("Account"), label: s.string() },
            program: ({ account, label }) => [updateObject(account, { label })],
        }),
        replace: s.actionType({
            parameters: { account: objectReference("Account"), access: saved },
            program: ({ account, access }) => [updateObject(account, { access })],
        }),
        copy: s.actionType({
            parameters: { account: objectReference("Account"), from: objectReference("Account") },
            program: ({ account, from }) => [updateObject(account, { access: lookup(from).access })],
        }),
        attach: s.actionType({
            parameters: { id: s.string(), api: saved },
            program: ({ id, api }) => [createObject("Source", { id, data: createOntology(guest, { api }) })],
        }),
    }),
});
const host = {
    receiptAccess: "view",
    receiptScope: "caller",
    context: {},
    imports: {},
    egressIssuers: { saved: "issuer" },
};
const start = Effect.fnUntraced(function* () {
    const owner = yield* ownedFixture({
        ir,
        tables: yield* Memory.make(),
        namespace: "accounts",
        instanceParameters: new Map([
            [
                "directory",
                {
                    inputs: {
                        types: [],
                        objectKeys: {},
                        imports: [{ name: "api", displayName: "API", type: s.egressReference("api").ir }],
                    },
                },
            ],
        ]),
    });
    yield* owner.storage.transaction((tx) =>
        tx.append("Account", [
            { id: "a", label: "first" },
            { id: "b", label: "second" },
        ])
    );
    return owner;
});
const approval = {
    id: "approve",
    name: "approve",
    parameters: { account: "a" },
    replay: { now: "2026-01-01T00:00:00Z", seed: "same" },
};
const source = { objectType: "Account", primaryKey: "a", property: "access" };

it.effect("issuance requires an approved stored slot and never runs in a prediction", ({ expect }) =>
    Effect.gen(function* () {
        const owner = yield* start();
        for (const invocation of [
            undefined,
            { ...host, egressIssuers: { other: "issuer" } },
            { ...host, egress: { saved: () => Effect.die("unexpected open") } },
        ]) {
            const denied = yield* Effect.flip(
                owner.applyAction(approval).pipe(Effect.provideService(CurrentInvocation, invocation))
            );
            expect(denied.kind).toBe("Forbidden");
        }
        const predicted = owner.storage.transaction((tx) =>
            executeAction({ ir, request: approval, tx, prediction: true })
        );
        expect(
            (yield* Effect.flip(predicted.pipe(Effect.provideService(CurrentInvocation, host)))).kind
        ).toBe("Forbidden");
        expect((yield* owner.storage.read((tx) => tx.get("Account", "a")))?.access).toBeUndefined();
    })
);

it.effect(
    "a grant can be captured while live but never copied, forged or restored after revocation",
    ({ expect }) =>
        Effect.gen(function* () {
            const owner = yield* start();
            const read = owner.storage.read((tx) => tx.get("Account", "a"));
            const bulk = { name: "approveMany", id: "bulk", parameters: { accounts: ["a", "b"] } };
            expect((yield* Effect.flip(owner.applyAction(bulk))).kind).toBe("Forbidden");
            expect((yield* read)?.access).toBeUndefined();
            yield* owner.applyAction(approval);
            const access = (yield* read)!.access as EgressReference;
            expect(access).toEqual({
                egress: "saved",
                grant: expect.stringMatching(/^issuer:[0-9a-f-]{36}$/),
            });
            yield* owner.applyAction(approval);
            yield* owner.applyAction({
                name: "rename",
                id: "rename",
                parameters: { account: "a", label: "new" },
            });
            yield* owner.applyAction({ name: "copy", id: "keep", parameters: { account: "a", from: "a" } });
            expect(yield* read).toEqual({ id: "a", label: "new", access });

            const api = { ...access, source };
            for (const attempt of [
                { name: "replace", parameters: { account: "a", access: { egress: "saved" } } },
                {
                    name: "replace",
                    parameters: { account: "a", access: { egress: "saved", grant: "issuer:forged" } },
                },
                { name: "replace", parameters: { account: "b", access: api } },
                { name: "copy", parameters: { account: "b", from: "a" } },
            ]) {
                const denied = yield* Effect.flip(owner.applyAction({ id: "attempt", ...attempt }));
                expect(denied.kind).toBe("Forbidden");
            }
            const attach = { name: "attach", id: "attach", parameters: { id: "current", api } };
            yield* owner.applyAction(attach);
            const ref = (yield* owner.storage.read((tx) => tx.get("Source", "current")))!
                .data as OntologyReference;
            expect((yield* owner.instanceInputs!(ref))?.handles).toEqual([{ name: "api", ref: api }]);

            yield* owner.applyAction({ name: "revoke", id: "revoke", parameters: { account: "a" } });
            expect((yield* read)?.access).toBeUndefined();
            const restore = { name: "replace", id: "restore", parameters: { account: "a", access: api } };
            expect((yield* Effect.flip(owner.applyAction(restore))).kind).toBe("Forbidden");
            yield* owner.applyAction({ ...approval, id: "approve-again" });
            expect((yield* read)?.access).not.toEqual(access);
            const stale = { name: "attach", id: "stale", parameters: { id: "stale", api } };
            expect((yield* Effect.flip(owner.applyAction(stale))).kind).toBe("InvalidRequest");
            expect(yield* owner.storage.read((tx) => tx.get("Source", "stale"))).toBeUndefined();
        }).pipe(Effect.provideService(CurrentInvocation, host))
);

it.effect("JavaScript edits and stateful transactions cannot introduce nested grants", ({ expect }) =>
    Effect.gen(function* () {
        const properties = {
            id: s.string(),
            label: s.string(),
            entries: s.list(s.struct({ access: s.optional(saved) })),
        };
        const action = s.actionType({ parameters: properties });
        const release = buildModule({
            ontology: s.ontology({
                id: "records",
                objectTypes: { Record: s.objectType({ primaryKey: "id", properties }) },
                actionTypes: { edit: action, put: action, mutable: s.actionType({ parameters: {} }) },
            }),
            actionTypes: {
                edit: { javascript: "code" },
                put: { javascript: "code", mode: "atomic" },
                mutable: { javascript: "code" },
            },
        });
        const deployment = yield* deployFixture(release, {
            namespace: "records",
            tables: yield* Memory.make(),
            loadJavaScript: () =>
                Effect.succeed({
                    edit: ({ id, ...changes }: Record<string, unknown>) => ({
                        edits: [{ kind: "update", objectType: "Record", key: id, changes }],
                    }),
                    put: guestAction((values, ctx) => ctx.transaction((tx) => tx.put("Record", values))),
                    mutable: () => {
                        let reads = 0;
                        const entries = [
                            {
                                get access() {
                                    return ++reads > 2 ? { egress: "saved", grant: "forged" } : undefined;
                                },
                            },
                        ];
                        return {
                            edits: [{ kind: "update", objectType: "Record", key: "b", changes: { entries } }],
                        };
                    },
                }),
        });
        const owner = yield* deployment.open;
        const access = { egress: "saved", grant: "issuer:existing" };
        const entries = [{ access }];
        yield* owner.storage.transaction((tx) =>
            tx.append("Record", [
                { id: "a", label: "first", entries },
                { id: "b", label: "second", entries: [] },
            ])
        );
        yield* owner.applyAction({ name: "mutable", id: "mutable", parameters: {} });
        expect((yield* owner.storage.read((tx) => tx.get("Record", "b")))?.entries).toEqual([{}]);
        for (const name of ["edit", "put"]) {
            const apply = (id: string, target: string, values: unknown[]) =>
                owner.applyAction({
                    name,
                    id: name + id,
                    parameters: { id: target, label: name, entries: values },
                });
            yield* apply("keep", "a", entries);
            expect((yield* Effect.flip(apply("copy", "b", entries))).kind).toBe("Forbidden");
            expect((yield* Effect.flip(apply("duplicate", "a", [...entries, ...entries]))).kind).toBe(
                "Forbidden"
            );
            expect(yield* owner.storage.read((tx) => tx.get("Record", "a"))).toEqual({
                id: "a",
                label: name,
                entries,
            });
        }
    }).pipe(Effect.provideService(CurrentInvocation, host))
);
