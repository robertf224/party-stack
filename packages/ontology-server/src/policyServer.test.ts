import { objectExecutor, queryData, readObjects, makeOntologyBackend } from "@party-stack/ontology-backend";
import { executeAction } from "@party-stack/ontology-backend/actions";
import { CurrentExecutionContext } from "@party-stack/ontology-backend/policy";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { Type, ObjectEdit, Expression } from "@party-stack/ontology-spec";
import {
    and,
    user as currentUser,
    context,
    eq,
    exists,
    field,
    input,
    literal,
    selectCase,
    selectField,
    sub,
    validatePolicy,
} from "@party-stack/ontology-spec/query/ir";
import { replicaOwner } from "@party-stack/ontology-spec/utils";
import { ontologyDefinitionHash } from "@party-stack/ontology-storage";
import { makeBlobStorage } from "@party-stack/ontology-storage/blobs";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { RpcTest } from "effect/rpc";
import { expect, test } from "vite-plus/test";
import { makeReplica } from "../../ontology-replica/lib/service.js";
import { projectOntologyBackend } from "./authorization.js";
import { makeOntologyServer } from "./routing.js";
import { OntologyRpcs, ontologyRpcHandlers } from "./rpc.js";
import { makeOntologyHttpHandler } from "./rpcHttp.js";
import { makeOntologyHttpClient } from "./rpcHttp.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type {
    OwnedReadTransaction,
    OwnedStorageService,
    OwnedBackendService,
} from "@party-stack/ontology-backend/owned";
import type { OntologyIR, TypeDef } from "@party-stack/ontology-spec";

const property = (name: string, type: TypeDef = Type.string({})) => ({ name, displayName: name, type });
function definition(): OntologyIR {
    const target = {
        from: { source: { objectType: "Item" }, binding: "target" },
        where: and(eq(field("target", "id"), input("item")), eq(field("target", "owner"), currentUser())),
        select: [selectField("id", field("target", "id"))],
    };
    return {
        types: [],
        linkTypes: [],
        user: Type.string({}),
        context: { type: Type.struct({ fields: [property("tenant"), property("role")] }) },
        objectTypes: [
            {
                name: "Item",
                displayName: "Item",
                pluralDisplayName: "Items",
                primaryKey: "id",
                properties: [
                    property("id"),
                    property("owner"),
                    property("title"),
                    property("secret", Type.optional({ type: Type.string({}) })),
                    property("personal", Type.optional({ type: Type.string({}) })),
                ],
            },
        ],
        actionTypes: [
            {
                name: "edit",
                displayName: "Edit",
                parameters: [
                    property("item", Type.objectReference({ objectType: "Item" })),
                    property("title"),
                    property("owner"),
                ],
            },
        ],
        functions: ["peek", "privileged"].map((name) => ({
            name,
            displayName: name,
            parameters: [property("item", Type.objectReference({ objectType: "Item" }))],
            returnType: Type.optional({ type: Type.string({}) }),
        })),
        policy: {
            objects: {
                select: [
                    sub("items", {
                        from: { source: { objectType: "Item" }, binding: "i" },
                        where: eq(field("i", "owner"), currentUser()),
                        select: [
                            ...["id", "owner", "title"].map((name) => selectField(name, field("i", name))),
                            selectCase({
                                branches: [
                                    {
                                        condition: eq(context("role"), literal("admin")),
                                        select: [selectField("secret", field("i", "secret"))],
                                    },
                                ],
                            }),
                            selectCase({
                                branches: [
                                    {
                                        condition: eq(field("i", "title"), literal("Personal")),
                                        select: [selectField("personal", field("i", "personal"))],
                                    },
                                ],
                            }),
                        ],
                    }),
                ],
            },
            actions: [
                {
                    actionType: "edit",
                    check: exists(target),
                    bind: [{ parameter: "owner", expression: currentUser() }],
                },
            ],
            functions: [
                { function: "peek", check: exists(target) },
                {
                    function: "privileged",
                    check: exists(target),
                    additionalObjects: {
                        select: [
                            sub("privateRead", {
                                ...target,
                                select: [
                                    selectField("id", field("target", "id")),
                                    selectField("secret", field("target", "secret")),
                                ],
                            }),
                        ],
                    },
                },
            ],
        },
    };
}
const principal = { user: "alice", tenant: "org", role: "member" };

test.each(["inline", "named"] as const)(
    "policy projection and RPC preserve %s action results",
    async (kind) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const ir = definition();
                    const resultType = Type.struct({ fields: [property("message")] });
                    if (kind === "named") ir.types.push({ name: "SaveResult", type: resultType });
                    ir.actionTypes[0]!.returnType =
                        kind === "named" ? Type.reference({ name: "SaveResult" }) : resultType;
                    const result = { message: "saved" };
                    const backend = yield* ownedFixture({
                        ir,
                        namespace: "projected-result",
                        tables: yield* Memory.make(),
                        mutators: { edit: () => Effect.succeed(result) },
                    });
                    yield* backend.storage.transaction((tx) =>
                        tx.put("Item", { id: "a", owner: "alice", title: "A" })
                    );
                    const view = yield* projectOntologyBackend({ ir, backend, context: principal }, "owned");
                    if (kind === "named")
                        expect(view.ir.types.find((type) => type.name === "SaveResult")?.type).toEqual(
                            resultType
                        );
                    const client = yield* RpcTest.makeClient(OntologyRpcs).pipe(
                        Effect.provide(ontologyRpcHandlers({ ...view, enableRealtime: true }))
                    );
                    const receipt = yield* client.ApplyAction({
                        id: "result",
                        name: "edit",
                        parameters: { item: "a", title: "New" },
                    });
                    expect(receipt.result).toEqual(result);
                    expect(
                        (yield* client.ApplyAction({
                            id: "result",
                            name: "edit",
                            parameters: { item: "a", title: "New" },
                        })).result
                    ).toEqual(result);
                })
            )
        );
    }
);

test("draft checks preserve unknown parameters without permitting an unknown action check", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const ir = definition();
                let applied = 0;
                const owned = yield* ownedFixture({
                    ir,
                    namespace: "draft-policy",
                    tables: yield* Memory.make(),
                    mutators: {
                        edit: () =>
                            Effect.sync(() => {
                                applied++;
                            }),
                    },
                });
                yield* owned.storage.transaction((tx) =>
                    tx.put("Item", { id: "a", owner: "alice", title: "A" })
                );
                const view = yield* projectOntologyBackend({ backend: owned, ir, context: principal });
                expect(yield* view.backend.validateAction!("edit", {}, { knownParameters: [] })).toEqual({
                    certain: false,
                });
                const denied = yield* Effect.result(
                    view.backend.applyAction({
                        id: "missing",
                        name: "edit",
                        parameters: { item: "missing", title: "Edit" },
                    })
                );
                expect(denied).toMatchObject({ _tag: "Failure", failure: { kind: "NotFound" } });
                expect(applied).toBe(0);
                expect(
                    (yield* view.backend.applyAction({
                        id: "known",
                        name: "edit",
                        parameters: { item: "a", title: "Edit" },
                    })).outcome
                ).toBe("committed");
                expect(applied).toBe(1);
            })
        )
    );
});

test("a projected query reads linked items once and drops a revoked parent on the next read", async () => {
    const ir = definition();
    ir.actionTypes = [];
    ir.functions = [];
    ir.objectTypes.push({
        name: "Project",
        displayName: "Project",
        pluralDisplayName: "Projects",
        primaryKey: "id",
        properties: [property("id"), property("admin")],
    });
    const projects = { source: { objectType: "Project" }, binding: "p" };
    const items = { source: { objectType: "Item" }, binding: "item" };
    const link = eq(field("p", "id"), field("item", "owner"));
    const id = selectField("id", field("p", "id"));
    ir.policy = {
        objects: {
            select: [
                sub("adminProjects", {
                    from: projects,
                    where: eq(field("p", "admin"), currentUser()),
                    select: [
                        id,
                        sub("visibleItems", {
                            from: items,
                            where: link,
                            select: ["owner", "title"].map((name) => selectField(name, field("item", name))),
                        }),
                    ],
                }),
            ],
        },
    };
    const query = {
        select: [
            sub("projects", {
                from: projects,
                select: [
                    id,
                    sub("tasks", {
                        from: items,
                        where: link,
                        select: [selectField("title", field("item", "title"))],
                    }),
                ],
            }),
        ],
    };
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* ownedFixture({
                    ir,
                    namespace: "admin-projects",
                    tables: yield* Memory.make(),
                    mutators: {},
                });
                yield* owned.storage.transaction((tx) =>
                    Effect.gen(function* () {
                        for (const id of ["a", "b", "c"]) {
                            yield* tx.put("Project", { id, admin: id === "b" ? "bob" : "alice" });
                            yield* tx.put("Item", { id, owner: id, title: id, secret: "never returned" });
                        }
                    })
                );
                const reads: string[] = [];
                const storage: OwnedStorageService = {
                    ...owned.storage,
                    read: (work, plan) =>
                        owned.storage.read(
                            (tx) =>
                                work({
                                    ...tx,
                                    loadSubset: (type, scan) => {
                                        reads.push(type);
                                        return tx.loadSubset(type, scan);
                                    },
                                }),
                            plan
                        ),
                };
                const instrumented: OwnedBackendService = { ...owned, storage };
                const { backend } = yield* projectOntologyBackend({
                    backend: instrumented,
                    ir,
                    context: principal,
                });
                const row = (id: string) => ({ id, tasks: [{ title: id }] });
                reads.length = 0;
                expect(yield* queryData(backend, query)).toEqual({ projects: [row("a"), row("c")] });
                expect(reads).toEqual(["Project", "Item"]);
                yield* owned.storage.transaction((tx) => tx.put("Project", { id: "a", admin: "bob" }));
                expect(yield* queryData(backend, query)).toEqual({ projects: [row("c")] });
                expect(
                    yield* queryData(backend, {
                        select: [
                            sub("direct", {
                                from: items,
                                where: eq(field("item", "owner"), literal("a")),
                                select: [selectField("title", field("item", "title"))],
                            }),
                        ],
                    })
                ).toEqual({ direct: [] });
            })
        )
    );
});

test("schema projection includes grants from repeated types and ancestor selections", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const ir = definition();
                ir.policy = {
                    objects: {
                        select: [
                            sub("first", {
                                from: { source: { objectType: "Item" }, binding: "a" },
                                where: eq(field("a", "id"), literal("a")),
                                select: [
                                    sub("second", {
                                        from: { source: { objectType: "Item" }, binding: "b" },
                                        where: eq(field("b", "id"), literal("b")),
                                        select: [
                                            selectField("title", field("b", "title")),
                                            selectField("secret", field("a", "secret")),
                                        ],
                                    }),
                                ],
                            }),
                        ],
                    },
                };
                const owned = yield* ownedFixture({
                    ir,
                    namespace: "nested-policy",
                    tables: yield* Memory.make(),
                    mutators: {},
                });
                yield* owned.storage.transaction((tx) =>
                    Effect.gen(function* () {
                        yield* tx.put("Item", { id: "a", owner: "alice", title: "A", secret: "a-secret" });
                        yield* tx.put("Item", { id: "b", owner: "bob", title: "B", secret: "b-secret" });
                    })
                );
                const view = yield* projectOntologyBackend({ backend: owned, ir, context: principal });
                expect(view.ir.objectTypes[0]!.properties.map((p) => p.name)).toEqual([
                    "id",
                    "title",
                    "secret",
                ]);
                expect(
                    (yield* readObjects(view.backend, objectSubset("Item"))).rows.map((r) => r.value)
                ).toEqual([
                    { id: "a", secret: "a-secret" },
                    { id: "b", title: "B" },
                ]);
            })
        )
    );
});

test("a policy-bound owned function cannot receive an independent storage reader", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const ir = definition();
                ir.functions.push({
                    name: "inspect",
                    displayName: "Inspect",
                    parameters: [property("file", Type.attachment({}))],
                    returnType: Type.boolean({}),
                });
                ir.policy!.functions!.push({ function: "inspect", check: literal(true) });
                const owned = yield* ownedFixture({
                    ir,
                    namespace: "file-policy",
                    tables: yield* Memory.make(),
                    mutators: {},
                    attachments: {
                        read: () => Effect.die("Forbidden read"),
                        metadata: () => Effect.die("Forbidden metadata"),
                    },
                    functions: { inspect: (_tx, _args, ...extra) => Effect.succeed(extra.length > 0) },
                });
                const view = yield* projectOntologyBackend({ backend: owned, ir, context: principal });
                const file = { id: "unreadable" };
                expect(yield* Effect.result(view.backend.attachments!.read(file))).toMatchObject({
                    _tag: "Failure",
                });
                expect(yield* view.backend.executeFunction("inspect", { file })).toBe(false);
            })
        )
    );
});

test("owned checks share the mutation snapshot and handlers only receive their granted read view", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const ir = definition();
            let observed: unknown = "not-run";
            const owned = yield* ownedFixture({
                ir,
                namespace: "atomic-policy",
                tables: yield* Memory.make(),
                mutators: {
                    edit: (tx, request) =>
                        Effect.gen(function* () {
                            const previous = yield* tx.get("Item", String(request.parameters.item));
                            observed = previous?.secret;
                            yield* tx.put("Item", {
                                id: request.parameters.item,
                                owner: request.parameters.owner,
                                title: request.parameters.title,
                                secret: "private",
                            });
                        }),
                },
                functions: Object.fromEntries(
                    ["peek", "privileged"].map((name) => [
                        name,
                        (tx: OwnedReadTransaction, parameters: Record<string, unknown>) =>
                            tx.get("Item", String(parameters.item)).pipe(Effect.map((row) => row?.secret)),
                    ])
                ),
            });
            yield* owned.storage.transaction((tx) =>
                tx.put("Item", { id: "a", owner: "alice", title: "Old", secret: "private" })
            );
            let revoke = false;
            let preflightReads = 0;
            const publicStorage: OwnedStorageService = {
                ...owned.storage,
                read: (body) => {
                    preflightReads++;
                    return owned.storage.read(body);
                },
            };
            const backend = {
                ...owned,
                storage: publicStorage,
                applyAction: (request) =>
                    Effect.gen(function* () {
                        if (revoke)
                            yield* owned.storage.transaction((tx) =>
                                tx.put("Item", { id: "a", owner: "bob", title: "Old", secret: "private" })
                            );
                        return yield* owned.applyAction(request);
                    }),
            } satisfies OwnedBackendService;
            const view = yield* projectOntologyBackend({ backend, ir, context: principal });
            expect(yield* view.backend.executeFunction("peek", { item: "a" })).toBeUndefined();
            expect(preflightReads).toBe(1);
            expect(yield* view.backend.executeFunction("privileged", { item: "a" })).toBe("private");
            // Each row-dependent function has one admission check even if
            // its handler never reads. Actions must still check inside the write.
            expect(preflightReads).toBe(2);
            preflightReads = 0;
            const action = {
                id: "one",
                name: "edit",
                parameters: { item: "a", title: "New", owner: "tampered" },
            };
            revoke = true;
            const denied = yield* Effect.result(view.backend.applyAction(action));
            expect(denied).toMatchObject({
                _tag: "Failure",
                failure: { kind: "NotFound", actionOutcome: "not-committed" },
            });
            expect(observed).toBe("not-run");
            expect(preflightReads).toBe(0);
            expect((yield* owned.storage.read((tx) => tx.get("Item", "a")))?.title).toBe("Old");
            revoke = false;
            yield* owned.storage.transaction((tx) =>
                tx.put("Item", { id: "a", owner: "alice", title: "Old", secret: "private" })
            );
            expect((yield* view.backend.applyAction(action)).outcome).toBe("committed");
            expect(observed).toBeUndefined();
            yield* owned.storage.transaction((tx) =>
                tx.put("Item", { id: "b", owner: "bob", title: "Bob", secret: "private" })
            );
            const bob = yield* projectOntologyBackend({
                backend,
                ir,
                context: { ...principal, user: "bob" },
            });
            expect(
                (yield* bob.backend.applyAction({
                    ...action,
                    parameters: { item: "b", title: "Bob changed" },
                })).outcome
            ).toBe("committed");
            expect((yield* owned.storage.read((tx) => tx.get("Item", "b")))?.title).toBe("Bob changed");

            expect(yield* owned.storage.read((tx) => tx.get("Item", "a"))).toMatchObject({
                owner: "alice",
                title: "New",
            });
        }).pipe(Effect.scoped)
    );
});

test("generated action updates preserve unread properties and untouched nested fields", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const ir = definition();
            ir.objectTypes[0]!.properties.push(
                property("profile", Type.struct({ fields: [property("visible"), property("hidden")] }))
            );
            const root = ir.policy!.objects.select[0]!;
            if (root.kind === "sub")
                root.value.query.select = root.value.query.select.filter(
                    (s) => s.kind !== "field" || s.value.name !== "owner"
                );
            ir.actionTypes[0]!.program = {
                kind: "atomic",
                edits: [
                    ObjectEdit.updateObject({
                        object: { name: "item" },
                        values: [
                            { property: ["title"], value: Expression.inputReference({ name: "title" }) },
                            {
                                property: ["profile", "visible"],
                                value: Expression.inputReference({ name: "title" }),
                            },
                        ],
                    }),
                ],
            };
            const owned = yield* ownedFixture({
                ir,
                namespace: "private-field-updates",
                tables: yield* Memory.make(),
                mutators: {
                    edit: (tx, request) =>
                        executeAction({
                            ir,
                            tx,
                            request,
                            context: principal,
                        }).pipe(Effect.asVoid),
                },
            });
            yield* owned.storage.transaction((tx) =>
                tx.put("Item", {
                    id: "a",
                    owner: "alice",
                    title: "Old",
                    secret: "private",
                    profile: { visible: "old", hidden: "keep" },
                })
            );
            const view = yield* projectOntologyBackend({ backend: owned, ir, context: principal });
            yield* view.backend.applyAction({
                id: "edit",
                name: "edit",
                parameters: { item: "a", title: "New" },
            });
            expect(yield* owned.storage.read((tx) => tx.get("Item", "a"))).toEqual({
                id: "a",
                owner: "alice",
                title: "New",
                secret: "private",
                profile: { visible: "New", hidden: "keep" },
            });
            expect((yield* readObjects(view.backend, objectSubset("Item"))).rows[0]?.value).toEqual({
                id: "a",
                title: "New",
            });
        }).pipe(Effect.scoped)
    );
});

test("a shared native backend uses each invocation's trusted context without retaining it", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const ir = definition();
            ir.actionTypes[0]!.program = {
                kind: "atomic",
                edits: [
                    ObjectEdit.updateObject({
                        object: { name: "item" },
                        values: [
                            { property: ["title"], value: Expression.inputReference({ name: "title" }) },
                            { property: ["owner"], value: Expression.user() },
                        ],
                    }),
                ],
            };
            ir.functions.push({
                name: "actor",
                displayName: "Actor",
                parameters: [],
                returnType: Type.string({}),
            });
            ir.policy!.functions!.push({ function: "actor", check: literal(true) });
            const tables = yield* Memory.make();
            const blobs = yield* makeBlobStorage({
                namespace: "shared-context",
                tables,
                attachmentBytesRetentionMode: "authoritative",
                bytes: {
                    read: () => Effect.succeed(undefined),
                    write: () => Effect.void,
                    delete: () => Effect.void,
                },
            });
            const owned = yield* ownedFixture({
                ir,
                namespace: "shared-context",
                tables,
                blobs,
                context: { user: "service", tenant: "org", role: "service" },
                functions: {
                    actor: () => Effect.map(CurrentExecutionContext, (context) => context?.user ?? "service"),
                },
            });
            yield* owned.storage.transaction((tx) =>
                Effect.gen(function* () {
                    for (const user of ["alice", "bob"])
                        yield* tx.put("Item", { id: user, owner: user, title: "Old", secret: "private" });
                })
            );
            for (const user of ["alice", "bob"]) {
                const view = yield* makeOntologyServer({
                    enableRealtime: true,
                    kind: "owned",
                    backend: owned,
                    ir,
                    context: { ...principal, user },
                }).pipe(Effect.flatMap((server) => server.bind("")));
                expect(yield* view.options.backend!.executeFunction("actor", {})).toBe(user);
                yield* view.options.backend!.applyAction({
                    id: "same-operation-id",
                    name: "edit",
                    parameters: { item: user, title: "New" },
                });
                expect((yield* owned.storage.read((tx) => tx.get("Item", user)))?.owner).toBe(user);
            }
            expect(yield* owned.executeFunction("actor", {})).toBe("service");
        })
            .pipe(Effect.scoped)
            .pipe(Effect.scoped)
    );
});

test("projected discovery, finite queries and private protocol boundaries use the same IR policy", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const ir = definition();
                const owned = yield* ownedFixture({
                    ir,
                    namespace: "policy-description",
                    tables: yield* Memory.make(),
                    mutators: {},
                });
                yield* owned.storage.transaction((tx) =>
                    tx.put("Item", {
                        id: "a",
                        owner: "alice",
                        title: "Personal",
                        secret: "private",
                        personal: "allowed",
                    })
                );
                const view = yield* projectOntologyBackend({
                    backend: owned,
                    ir,
                    context: principal,
                });
                expect(view.ir.policy).toBeUndefined();
                expect(view.ir.context?.type).toEqual(ir.context?.type);
                expect(view.ir.context).toEqual(ir.context);
                expect(view.ir.objectTypes[0]?.properties.find((p) => p.name === "secret")).toBeUndefined();
                expect(view.ir.objectTypes[0]?.properties.find((p) => p.name === "personal")?.type.kind).toBe(
                    "optional"
                );
                expect(view.ir.actionTypes[0]?.parameters.map((p) => p.name)).toEqual(["item", "title"]);
                expect(view.backend.changes?.mode).toBe("projection");
                expect(view.backend.liveQuery).toBeDefined();
                const other = yield* projectOntologyBackend({
                    backend: owned,
                    ir,
                    context: { ...principal, tenant: "other" },
                });
                expect(replicaOwner(other.context)).toBe(replicaOwner(view.context));
                const admin = yield* projectOntologyBackend({
                    backend: owned,
                    ir,
                    context: { ...principal, role: "admin" },
                });
                expect(admin.ir.objectTypes[0]?.properties.some((p) => p.name === "secret")).toBe(true);
                const client = yield* RpcTest.makeClient(OntologyRpcs).pipe(
                    Effect.provide(ontologyRpcHandlers({ ...view, enableRealtime: true }))
                );
                const description = yield* client.Describe();
                // The caller is described the projected definition, which its `meta` resource serves.
                expect(description.definitionHash).toBe(yield* ontologyDefinitionHash(view.ir));
                expect(description.context).toEqual(principal);
                expect(description).not.toHaveProperty("query");
                expect(description.changes?.mode).toBe("projection");
                const answer = yield* client.Query({
                    document: {
                        select: [
                            sub("items", {
                                from: { source: { objectType: "Item" }, binding: "item" },
                                select: [selectField("title", field("item", "title"))],
                            }),
                        ],
                    },
                });
                expect(answer).toEqual({ data: { items: [{ title: "Personal" }] } });
                const page = yield* client.PullChanges({});
                expect(page.commits).toEqual([
                    {
                        cursor: page.cursor,
                        changes: [
                            {
                                kind: "put",
                                objectType: "Item",
                                key: "a",
                                value: { id: "a", owner: "alice", title: "Personal", personal: "allowed" },
                            },
                        ],
                    },
                ]);
                yield* owned.storage.transaction((tx) =>
                    tx.patch("Item", "a", [{ path: ["secret"], value: "changed" }])
                );
                expect(yield* client.PullChanges({ cursor: page.cursor })).toEqual({
                    cursor: page.cursor,
                    commits: [],
                    hasMore: false,
                });
                const native = yield* owned.changes!.pull({});
                expect(yield* Effect.result(client.PullChanges({ cursor: native.cursor }))).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "HistoryExpired" },
                });
                expect(yield* Effect.result(client.DeleteLocalData())).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "NotFound" },
                });
            })
        )
    );
});

test("an incomplete provider subset cannot establish an authorization grant or absence", async () => {
    const backend: OntologyBackendService = makeOntologyBackend({
        ir: definition(),
        name: "partial",
        sourceId: "partial",
        supportsIdempotency: false,
        execute: objectExecutor(() => Effect.succeed({ rows: [], complete: false })),
        applyAction: () => Effect.die("Unexpected write"),
        executeFunction: () => Effect.void,
    });
    const view = await Effect.runPromise(
        projectOntologyBackend({ backend, ir: definition(), context: principal })
    );
    expect(view.backend.changes).toBeUndefined();
    expect(
        await Effect.runPromise(Effect.result(readObjects(view.backend, objectSubset("Item"))))
    ).toMatchObject({
        _tag: "Failure",
        failure: { kind: "InvalidResponse" },
    });
});

test("HTTP cached-proxy views guard warm shared data independently for each principal", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const ir = definition();
                const owned = yield* ownedFixture({
                    ir,
                    namespace: "cached-policy-source",
                    tables: yield* Memory.make(),
                    mutators: {},
                });
                yield* owned.storage.transaction((tx) =>
                    Effect.gen(function* () {
                        yield* tx.put("Item", {
                            id: "a",
                            owner: "alice",
                            title: "Alice",
                            secret: "alice-secret",
                        });
                        yield* tx.put("Item", { id: "b", owner: "bob", title: "Bob", secret: "bob-secret" });
                    })
                );
                const upstream: OntologyBackendService = makeOntologyBackend({
                    ir,
                    name: owned.name,
                    sourceId: owned.sourceId,
                    supportsIdempotency: true,
                    execute: objectExecutor((request) => readObjects(owned, request)),
                    applyAction: owned.applyAction,
                    executeFunction: owned.executeFunction,
                });
                const cache = yield* makeReplica({
                    ir,
                    namespace: "shared-private-cache",
                    tables: yield* Memory.make(),
                    backend: upstream,
                    live: false,
                });
                yield* cache.demand.acquire({ from: { source: { objectType: "Item" }, binding: "row" } });
                yield* cache.syncOnce;
                expect((yield* cache.get("Item", "b"))?.secret).toBe("bob-secret");
                const partitions: string[] = [];
                for (const user of ["alice", "bob"]) {
                    const server = yield* makeOntologyServer({
                        enableRealtime: true,
                        kind: "cached-proxy",
                        backend: upstream,
                        cache,
                        ir,
                        context: { ...principal, user },
                    }).pipe(
                        Effect.flatMap((server) => makeOntologyHttpHandler(server)),
                        Effect.map((handleRequest) => ({ handleRequest }))
                    );
                    yield* Effect.gen(function* () {
                        const connection = yield* makeOntologyHttpClient({
                            url: "https://ontology.test/rpc",
                        }).pipe(Effect.flatMap((server) => server.ontology()));
                        partitions.push(replicaOwner(connection.context!));
                        expect(connection.context?.user).toBe(user);
                        expect(connection.backend.changes).toBeUndefined();
                        const rows = yield* readObjects(connection.backend, objectSubset("Item"));
                        expect(rows.rows.map((r) => r.value)).toEqual([
                            {
                                id: user === "alice" ? "a" : "b",
                                owner: user,
                                title: user === "alice" ? "Alice" : "Bob",
                            },
                        ]);
                        const result = yield* connection.operations.query({
                            select: [
                                sub("items", {
                                    from: { source: { objectType: "Item" }, binding: "item" },
                                    select: [selectField("title", field("item", "title"))],
                                }),
                            ],
                        });
                        expect(result).toEqual({ items: [{ title: user === "alice" ? "Alice" : "Bob" }] });
                    }).pipe(
                        Effect.provide(FetchHttpClient.layer),
                        Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
                            server.handleRequest(new Request(input, init))
                        )
                    );
                }
                expect(partitions[0]).not.toBe(partitions[1]);
            })
        )
    );
});

test("a token gateway replaces upstream context and policy, strips bindings and isolates a shared cache", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const object = (name: string, fields: string[]) => ({
                    name,
                    displayName: name,
                    pluralDisplayName: `${name}s`,
                    primaryKey: "id",
                    properties: ["id", ...fields].map((name) => property(name)),
                });
                const sourceIR: OntologyIR = {
                    types: [],
                    linkTypes: [],
                    functions: [],
                    user: Type.string({}),
                    objectTypes: [
                        object("PostApproval", ["person"]),
                        object("Person", ["name", "ssn"]),
                        object("Bid", ["approval", "title", "createdBy"]),
                        object("Post", ["name"]),
                    ],
                    actionTypes: [
                        {
                            name: "submitBid",
                            displayName: "Submit bid",
                            parameters: [
                                property("approval", Type.objectReference({ objectType: "PostApproval" })),
                                property("title"),
                                {
                                    ...property("note", Type.optional({ type: Type.string({}) })),
                                    defaultValue: currentUser(),
                                },
                            ],
                            program: {
                                kind: "atomic",
                                edits: [
                                    ObjectEdit.createObject({
                                        objectType: "Bid",
                                        values: [
                                            { property: ["id"], value: literal("new-bid") },
                                            { property: ["approval"], value: input("approval") },
                                            { property: ["title"], value: input("title") },
                                            { property: ["createdBy"], value: currentUser() },
                                        ],
                                    }),
                                ],
                            },
                        },
                    ],
                };
                const received: Record<string, unknown>[] = [];
                const owned = yield* ownedFixture({
                    ir: sourceIR,
                    namespace: "token-gateway-source",
                    tables: yield* Memory.make(),
                    mutators: {
                        submitBid: (_tx, request) =>
                            Effect.sync(() => {
                                received.push(request.parameters);
                            }),
                    },
                });
                yield* owned.storage.transaction((tx) =>
                    Effect.gen(function* () {
                        for (const id of ["a", "b"]) {
                            yield* tx.put("PostApproval", { id, person: `person-${id}` });
                            yield* tx.put("Person", {
                                id: `person-${id}`,
                                name: `Person ${id}`,
                                ssn: "secret",
                            });
                            yield* tx.put("Bid", {
                                id: `bid-${id}`,
                                approval: id,
                                title: `Bid ${id}`,
                                createdBy: "service",
                            });
                        }
                        yield* tx.put("Post", { id: "anywhere", name: "Anywhere" });
                    })
                );
                const upstream: OntologyBackendService = makeOntologyBackend({
                    ir: sourceIR,
                    name: owned.name,
                    sourceId: owned.sourceId,
                    supportsIdempotency: true,
                    execute: objectExecutor((request) => readObjects(owned, request)),
                    applyAction: owned.applyAction,
                    executeFunction: owned.executeFunction,
                });
                const cache = yield* makeReplica({
                    ir: sourceIR,
                    namespace: "token-gateway-cache",
                    tables: yield* Memory.make(),
                    backend: upstream,
                    live: false,
                });
                for (const type of sourceIR.objectTypes)
                    yield* cache.demand.acquire({
                        from: { source: { objectType: type.name }, binding: "row" },
                    });
                yield* cache.syncOnce;
                const fields = (binding: string, names: string[]) =>
                    names.map((name) => selectField(name, field(binding, name)));
                const tokenIR: OntologyIR = {
                    ...sourceIR,
                    user: undefined,
                    context: {
                        type: Type.struct({
                            fields: [
                                property("approval", Type.objectReference({ objectType: "PostApproval" })),
                            ],
                        }),
                    },
                    policy: {
                        objects: {
                            select: [
                                sub("approval", {
                                    from: { source: { objectType: "PostApproval" }, binding: "a" },
                                    where: eq(field("a", "id"), context("approval")),
                                    select: [
                                        ...fields("a", ["id", "person"]),
                                        sub(
                                            "personDetails",
                                            {
                                                from: { source: { objectType: "Person" }, binding: "p" },
                                                where: eq(field("p", "id"), field("a", "person")),
                                                select: fields("p", ["id", "name"]),
                                            },
                                            "one"
                                        ),
                                        sub("bids", {
                                            from: { source: { objectType: "Bid" }, binding: "b" },
                                            where: eq(field("b", "approval"), field("a", "id")),
                                            select: fields("b", ["id", "approval", "title"]),
                                        }),
                                    ],
                                }),
                                sub("posts", {
                                    from: { source: { objectType: "Post" }, binding: "p" },
                                    select: fields("p", ["id", "name"]),
                                }),
                            ],
                        },
                        actions: [
                            {
                                actionType: "submitBid",
                                check: literal(true),
                                bind: [{ parameter: "approval", expression: context("approval") }],
                            },
                        ],
                    },
                };
                expect(validatePolicy(tokenIR)).toEqual([]);
                for (const approval of ["a", "b"]) {
                    const bound = { approval };
                    const server = yield* makeOntologyServer({
                        enableRealtime: true,
                        kind: "cached-proxy",
                        backend: upstream,
                        cache,
                        ir: tokenIR,
                        context: bound,
                    }).pipe(
                        Effect.flatMap((server) => makeOntologyHttpHandler(server)),
                        Effect.map((handleRequest) => ({ handleRequest }))
                    );
                    // Mutating application-owned configuration cannot change an authenticated binding.
                    bound.approval = approval === "a" ? "b" : "a";
                    yield* Effect.gen(function* () {
                        const client = yield* makeOntologyHttpClient({
                            url: "https://gateway.test/rpc",
                        }).pipe(Effect.flatMap((server) => server.ontology()));
                        expect(client.context).toEqual({ approval });
                        expect(client.ir?.context).toEqual(tokenIR.context);
                        expect(client.ir?.policy).toBeUndefined();
                        const publicProperties = Object.fromEntries(
                            client.ir!.objectTypes.map((type) => [
                                type.name,
                                type.properties.map((property) => property.name),
                            ])
                        );
                        expect(publicProperties).toEqual({
                            PostApproval: ["id", "person"],
                            Person: ["id", "name"],
                            Bid: ["id", "approval", "title"],
                            Post: ["id", "name"],
                        });
                        const action = client.ir!.actionTypes[0]!;
                        expect(action.parameters.map((p) => p.name)).toEqual(["title", "note"]);
                        expect(action.parameters[1]!.defaultValue).toBeUndefined();
                        expect(action.prediction).toBeUndefined();
                        expect(
                            (yield* readObjects(client.backend, objectSubset("PostApproval"))).rows.map(
                                (row) => row.key
                            )
                        ).toEqual([approval]);
                        expect(
                            (yield* readObjects(client.backend, objectSubset("Person"))).rows.map(
                                (row) => row.value
                            )
                        ).toEqual([{ id: `person-${approval}`, name: `Person ${approval}` }]);
                        expect(
                            (yield* readObjects(client.backend, objectSubset("Bid"))).rows.map(
                                (row) => row.key
                            )
                        ).toEqual([`bid-${approval}`]);
                        expect(
                            (yield* readObjects(client.backend, objectSubset("Post"))).rows.map(
                                (row) => row.key
                            )
                        ).toEqual(["anywhere"]);
                        yield* client.backend.applyAction({
                            id: `submission-${approval}`,
                            name: "submitBid",
                            parameters: { approval: "spoofed", title: "A bid" },
                        });
                        expect(received.at(-1)).toEqual({ approval, title: "A bid" });
                    }).pipe(
                        Effect.provide(FetchHttpClient.layer),
                        Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
                            server.handleRequest(new Request(input, init))
                        )
                    );
                }
            })
        )
    );
});

test("ontology drift in policy fields, bound parameters or their types fails closed before provider access", async () => {
    let providerCalls = 0;
    const backend: OntologyBackendService = makeOntologyBackend({
        ir: definition(),
        name: "drift",
        sourceId: "drift",
        supportsIdempotency: false,
        execute: objectExecutor(() =>
            Effect.sync(() => {
                providerCalls++;
                return { complete: true, rows: [] };
            })
        ),
        applyAction: () =>
            Effect.sync(() => {
                providerCalls++;
                return { operationId: "unexpected", outcome: "committed" as const };
            }),
        executeFunction: () =>
            Effect.sync(() => {
                providerCalls++;
            }),
    });
    const changedField = definition();
    changedField.objectTypes[0]!.properties = changedField.objectTypes[0]!.properties.filter(
        (p) => p.name !== "owner"
    );
    const removedParameter = definition();
    removedParameter.actionTypes[0]!.parameters = removedParameter.actionTypes[0]!.parameters.filter(
        (p) => p.name !== "owner"
    );
    const changedParameter = definition();
    changedParameter.actionTypes[0]!.parameters.find((p) => p.name === "owner")!.type = Type.integer({});
    for (const ir of [changedField, removedParameter, changedParameter]) {
        expect(
            await Effect.runPromise(
                Effect.result(projectOntologyBackend({ backend, ir, context: principal }))
            )
        ).toMatchObject({
            _tag: "Failure",
            failure: { kind: "InvalidConfiguration" },
        });
    }
    expect(providerCalls).toBe(0);
});
