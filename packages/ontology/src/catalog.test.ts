import { BackendError } from "@party-stack/ontology-backend";
import { makeHost, type BoundOntology } from "@party-stack/ontology-host";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { schema as s, type OntologyReference } from "@party-stack/ontology-spec";
import { queryBuilder } from "@party-stack/ontology-spec/query";
import { context, eq, field, literal, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Layer } from "effect";
import { expect, test } from "vite-plus/test";
import { makeOntologyReplica } from "./live/OntologyReplica.js";
import { localClient } from "./local.js";
import { build, implementation, provide, projected } from "./module.js";
import { createOntology } from "./program.js";

const id = s.string();
const member = eq(context("member"), literal(true));
const provision = eq(context("provision"), literal(true));
const fields = (objectType: string, ...names: string[]) => ({
    from: { source: { objectType }, binding: "row" },
    select: names.map((name) => selectField(name, field("row", name))),
});

const editor = s.ontology({
    id: "editor",
    objectTypes: { Run: s.objectType({ primaryKey: "id", properties: { id } }) },
    actionTypes: ({ createObject }) => ({
        append: s.actionType({ parameters: { id }, program: (args) => [createObject("Run", args)] }),
    }),
});
const caller = { member: s.boolean(), provision: s.boolean() };
const workspace = s.ontology({
    id: "workspace",
    user: id,
    context: { type: s.struct(caller) },
    objectTypes: {
        LoginMethod: s.objectType({ primaryKey: "id", properties: { id } }),
        Document: s.objectType({ primaryKey: "id", properties: { id, editor: s.ontologyReference(editor) } }),
    },
    actionTypes: ({ createObject }) => ({
        configure: s.actionType({
            parameters: { id },
            program: (args) => [createObject("LoginMethod", args)],
        }),
        add: s.actionType({
            parameters: { id },
            program: ({ id }) => [createObject("Document", { id, editor: createOntology(editor) })],
        }),
    }),
    policy: {
        objects: {
            select: [
                sub("methods", fields("LoginMethod", "id")),
                sub("documents", { ...fields("Document", "id", "editor"), where: member }),
            ],
        },
        actions: [
            { actionType: "configure", check: provision },
            { actionType: "add", check: member },
        ],
    },
});
const catalog = s.ontology({
    id: "catalog",
    user: id,
    context: { type: s.struct({ ...caller, hostname: id }) },
    objectTypes: {
        Tenant: s.objectType({
            primaryKey: "hostname",
            properties: { hostname: id, workspace: s.ontologyReference(workspace) },
        }),
    },
    actionTypes: ({ createObject }) => ({
        enroll: s.actionType({
            parameters: { hostname: id },
            program: ({ hostname }) => [
                createObject("Tenant", { hostname, workspace: createOntology(workspace) }),
            ],
        }),
    }),
    policy: {
        objects: {
            select: [
                sub("tenants", {
                    ...fields("Tenant", "hostname", "workspace"),
                    where: eq(field("row", "hostname"), context("hostname")),
                }),
            ],
        },
        actions: [{ actionType: "enroll", check: provision }],
    },
});
const release = build(
    provide(implementation({ ontology: catalog }), {
        workspace: provide(implementation({ ontology: workspace }), {
            editor: implementation({ ontology: editor }),
        }),
    })
);
const readerFields = { objectTypes: { Document: ["id"] } } as const;
const editorFields = { objectTypes: { Document: ["id", "editor"] }, actionTypes: ["add"] } as const;
const readerApp = projected(workspace, readerFields);
const editorApp = projected(workspace, editorFields);
const query = queryBuilder<typeof workspace.Type>();
const methods = query.from({ m: "LoginMethod" });
const documents = query.from({ d: "Document" });
const runs = queryBuilder<typeof editor.Type>().from({ r: "Run" });

const openWorkspace = Effect.fnUntraced(function* (directory: BoundOntology) {
    const result = yield* directory.backend.query({
        select: [sub("tenants", fields("Tenant", "workspace"))],
    });
    const [tenant] = result.tenants as { workspace: OntologyReference<"workspace"> }[];
    if (!tenant)
        return yield* new BackendError({
            kind: "NotFound",
            operation: "tenant",
            retryable: false,
            message: "Unknown tenant.",
        });
    return yield* directory.open(tenant.workspace);
});

test("a hostname selects a shared workspace through the catalog, then membership gates document handles", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const host = yield* makeHost();
                yield* host.deploy("docs", release);
                const root = yield* host.bind("docs", catalog);
                const device = yield* Layer.build(Platform.layer(MemoryRuntime.layer));
                // The ingress supplies a validated host and a verified identity for that host.
                // A new session after sign-in always goes back through the catalog.
                const connect = Effect.fnUntraced(function* (hostname: string, user?: string) {
                    const principal = {
                        hostname,
                        user: user ?? "guest",
                        member: user !== undefined,
                        provision: false,
                    };
                    const server = yield* makeOntologyServer({
                        bind: () => Effect.flatMap(root.get(principal), openWorkspace),
                    });
                    return yield* makeOntologyReplica<typeof workspace.Type>({
                        client: localClient(server),
                    }).pipe(Effect.provideContext(device));
                });
                for (const hostname of ["north.test", "south.test"]) {
                    const admin = yield* root.get({ hostname, user: "admin", member: true, provision: true });
                    yield* admin.backend.applyAction({
                        id: "enroll-" + hostname,
                        name: "enroll",
                        parameters: { hostname },
                    });
                    const site = yield* openWorkspace(admin);
                    yield* site.backend.applyAction({
                        id: "setup",
                        name: "configure",
                        parameters: { id: "login-" + hostname },
                    });
                }
                expect(yield* Effect.flip(connect("unknown.test"))).toMatchObject({ kind: "NotFound" });
                const alice = yield* connect("north.test", "alice");
                yield* alice.actions.add({ id: "doc" });
                const [doc] = yield* alice.query(documents, { readFrom: "replica" });
                expect(yield* alice.query(documents, { readFrom: "local" })).toEqual([doc]);
                const writer = yield* alice.open(doc!.editor);
                yield* writer.actions.append({ id: "text" });
                const guest = yield* connect("north.test");
                expect(yield* guest.query(methods)).toEqual([{ id: "login-north.test" }]);
                expect(yield* guest.query(documents)).toEqual([]);
                expect(yield* Effect.isFailure(guest.open(doc!.editor))).toBe(true);
                const bob = yield* connect("north.test", "bob");
                const [shared] = yield* bob.query(documents);
                const reader = yield* bob.open(shared!.editor);
                expect(yield* reader.query(runs)).toEqual([{ id: "text" }]);
                // Both apps connect directly to the same tenant. Only the
                // editor can traverse the handle or submit the add action.
                const appServer = (selection: typeof readerFields | typeof editorFields) =>
                    makeOntologyServer({
                        bind: () =>
                            root
                                .get({
                                    hostname: "north.test",
                                    user: "alice",
                                    member: true,
                                    provision: false,
                                })
                                .pipe(
                                    Effect.flatMap(openWorkspace),
                                    Effect.flatMap((view) => view.projected(selection))
                                ),
                    });
                const readOnly = yield* makeOntologyReplica<typeof readerApp.Type>({
                    client: localClient(yield* appServer(readerFields)),
                }).pipe(Effect.provideContext(device));
                const edit = yield* makeOntologyReplica<typeof editorApp.Type>({
                    client: localClient(yield* appServer(editorFields)),
                }).pipe(Effect.provideContext(device));
                const listing = queryBuilder<typeof readerApp.Type>().from({ d: "Document" });
                expect(yield* readOnly.query(listing, { readFrom: "replica" })).toEqual([{ id: "doc" }]);
                expect(yield* Effect.isFailure(readOnly.open(doc!.editor))).toBe(true);
                expect(yield* (yield* edit.open(doc!.editor)).query(runs)).toEqual([{ id: "text" }]);
                yield* edit.actions.add({ id: "second" });
                expect(yield* readOnly.query(listing)).toHaveLength(2);
                expect(yield* readOnly.query(listing, { readFrom: "local" })).toEqual([{ id: "doc" }]);
                const south = yield* connect("south.test", "alice");
                expect(yield* south.query(methods)).toEqual([{ id: "login-south.test" }]);
                expect(yield* south.query(documents, { readFrom: "local" })).toEqual([]);
                expect(yield* south.query(documents)).toEqual([]);
                yield* south.actions.add({ id: "doc" });
                expect(yield* Effect.isFailure(south.open(doc!.editor))).toBe(true);
                const [other] = yield* south.query(documents);
                expect(yield* (yield* south.open(other!.editor)).query(runs)).toEqual([]);
            }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
        )
    );
}, 15000);
