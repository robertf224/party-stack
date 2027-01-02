import { it } from "@effect/vitest";
import { queryData, readObjects } from "@party-stack/ontology-backend";
// Prepare the real guest bundle at test collection. The checks below time the
// installation and admission paths, independently of the nested Vite build.
import "./guestSource.js";
import { objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { egressAuthority } from "@party-stack/ontology-spec";
import {
    adapter,
    cachedProxy,
    compose,
    moduleReference,
    implementOntology,
    provide,
    proxy,
    replica,
    router,
    schema as s,
    type OntologyReference,
    type ModuleOutput,
} from "@party-stack/ontology-spec";
import { deleteObject, deriveEgress, instantiate, lookup } from "@party-stack/ontology-spec/program";
import { field, sub, selectField } from "@party-stack/ontology-spec/query/ir";
import {
    build,
    decodeGraph,
    encodeGraph,
    module,
    moduleSignature,
} from "@party-stack/ontology-storage/module";
import { Table } from "@party-stack/ontology-storage/tables";
import { Platform, MemoryRuntime } from "@party-stack/runtime";
import { Effect, Exit, Scope, Stream } from "effect";
import { authenticatedHost, session } from "./installation.fixture.js";

const directory = s.ontology({
    id: "directory",
    user: s.string(),
    objectTypes: {
        Person: s.objectType({ primaryKey: "id", properties: { id: s.string() } }),
    },
});
const inputs = {
    version: s.string(),
    api: s.egressReference(),
};
const slot = moduleSignature({ imports: inputs, exports: { ontology: directory } });
const app = s.ontology({
    id: "app",
    user: s.string(),
    context: { type: s.struct({ privateClaim: s.optional(s.string()) }) },
    objectTypes: {
        Account: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), api: s.egressReference("network") },
        }),
        Source: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), data: s.ontologyReference(directory) },
        }),
    },
    actionTypes: ({ createObject, objectReference }) => ({
        enroll: s.actionType({
            parameters: { id: s.string() },
            program: ({ id }) => [createObject("Account", { id, api: deriveEgress("network") })],
        }),
        revoke: s.actionType({
            parameters: { account: objectReference("Account") },
            program: ({ account }) => [deleteObject(account)],
        }),
        add: s.actionType({
            parameters: {
                account: objectReference("Account"),
                version: s.string(),
                deployment: moduleReference(slot),
            },
            program: ({ account, version, deployment }) => [
                createObject("Source", {
                    id: version,
                    data: instantiate(deployment, { api: lookup(account).api, version }).ontology,
                }),
            ],
        }),
    }),
});
const catalog = (version = "1.0.0") =>
    decodeGraph(
        encodeGraph(
            build(
                provide(implementOntology(app, { version }), {
                    directory: provide(replica(directory), { upstream: slot }),
                    network: egressAuthority("https://example.org"),
                })
            )
        )
    );
const code = { javascript: "export default () => {}" };
const vendor = build(adapter(directory, { imports: inputs, run: code }));
const installer = session("admin");
const target = { ...installer, for: { deployment: "directory-app" } };
const platform = Platform.layer(MemoryRuntime.layer, {
    executor: {
        inspect: () => Effect.succeed(["default"]),
        invoke: () => Effect.die("A deployment operation cannot invoke adapter handlers."),
        stream: () => Stream.die("unexpected stream"),
    },
    egress: {
        version: "1",
        allow: [egressAuthority("https://example.org")],
        fetch: () => Effect.die("unexpected fetch"),
    },
});

it.live.each(["proxy", "cachedProxy", "replica"])(
    "a package's %s reopens its private adapter with only the instance grants and approved claims",
    (mode, { expect }) =>
        Effect.gen(function* () {
            const opens: string[] = [];
            const wire = Table.make<unknown>({ name: "ontology-worker" });
            const host = yield* authenticatedHost().pipe(
                Effect.updateService(Platform, (p) => ({
                    ...p,
                    executor: {
                        ...p.executor!,
                        invoke: (_code, _method, value, dispatch) =>
                            Effect.gen(function* () {
                                const { env, user, session, parentObject, operation } = wire.decode(
                                    value
                                ) as {
                                    env: { version: string };
                                    user: string;
                                    session: Record<string, unknown>;
                                    parentObject: unknown;
                                    operation: { kind: string };
                                };
                                expect(env).toEqual({ api: { egress: "api" }, version: env.version });
                                expect(session).toEqual({});
                                expect(parentObject).toBeNull();
                                const id = user + "/" + env.version;
                                if (operation.kind === "open") {
                                    const handle = yield* dispatch!(
                                        wire.encode({ kind: "egress", port: 0, slot: "api" })
                                    );
                                    expect(typeof handle).toBe("string");
                                    expect(
                                        yield* Effect.isFailure(
                                            dispatch!(
                                                wire.encode({
                                                    kind: "fetch",
                                                    handle: wire.decode(handle as string),
                                                    path: "/private",
                                                    method: "GET",
                                                    headers: {},
                                                })
                                            )
                                        )
                                    ).toBe(true);
                                    opens.push(id);
                                    return wire.encode({ watches: [false] });
                                }
                                expect(operation.kind).toBe("query");
                                return wire.encode({
                                    data: { rows: [{ value: { id } }] },
                                    coverage: { complete: true, keys: [id] },
                                });
                            }),
                    },
                }))
            );
            yield* host.deploy(
                "directory-app",
                build(
                    provide(implementOntology(app), {
                        directory: slot,
                        network: egressAuthority("https://example.org"),
                    })
                ),
                installer
            );
            const local = s.ontology({
                id: "private",
                user: s.string(),
                context: { type: s.struct({ privateClaim: s.optional(s.string()) }) },
                objectTypes: {
                    Person: s.objectType({ primaryKey: "id", properties: { id: s.string() } }),
                },
            });
            const wrap = mode === "proxy" ? proxy : mode === "cachedProxy" ? cachedProxy : replica;
            const bundle = (extra = false) =>
                build({
                    exports: {
                        ontology: provide(wrap(directory), {
                            upstream: compose({
                                ontology: directory,
                                imports: {
                                    service: adapter(local, {
                                        imports: extra ? { ...inputs, secret: s.string() } : inputs,
                                        run: code,
                                    }),
                                },
                            }),
                        }),
                    },
                });
            expect((yield* Effect.flip(host.plan("provider", bundle(true), target))).kind).toBe(
                "InvalidConfiguration"
            );
            const plan = yield* host.plan("provider", decodeGraph(encodeGraph(bundle())), target);
            expect(plan.nodes.map((node) => node.implementation)).toEqual(
                expect.arrayContaining([mode, "composed", "adapter"])
            );
            const { name, release, generation } = yield* host.deploy(plan, installer);
            const application = yield* host.bind("directory-app", app);
            const alice = yield* application.get({ user: "alice", privateClaim: "hidden" });
            yield* alice.backend.applyAction({
                id: "account",
                name: "enroll",
                parameters: { id: "account" },
            });
            for (const version of ["one", "two"])
                yield* alice.backend.applyAction({
                    id: version,
                    name: "add",
                    parameters: {
                        version,
                        account: "account",
                        deployment: { name, release, generation },
                    },
                });
            const { rows } = yield* queryData(
                alice.backend,
                objectDocument(objectSubset("Source"), ["id", "data"])
            );
            const references = new Map(
                (rows as { id: string; data: OntologyReference }[]).map(({ id, data }) => [id, data])
            );
            const people = objectSubset("Person");
            const first = references.get("one")!;
            const scope = yield* Scope.make();
            const opened = yield* Scope.provide(alice.open(first), scope);
            expect((yield* readObjects(opened.backend, people)).rows[0]?.key).toBe("alice/one");
            const again = yield* alice.open(first);
            yield* Scope.close(scope, Exit.void);
            expect((yield* readObjects(again.backend, people)).rows[0]?.key).toBe("alice/one");
            const second = yield* alice.open(references.get("two")!);
            expect((yield* readObjects(second.backend, people)).rows[0]?.key).toBe("alice/two");
            const bob = yield* (yield* application.get({ user: "bob" })).open(first);
            expect((yield* readObjects(bob.backend, people)).rows[0]?.key).toBe("bob/one");
            expect(opens).toEqual(["alice/one", "alice/two", "bob/one"]);
            yield* alice.backend.applyAction({
                id: "revoke",
                name: "revoke",
                parameters: { account: "account" },
            });
            for (const saved of [again, second, bob])
                expect(yield* Effect.isFailure(readObjects(saved.backend, people))).toBe(true);
        }).pipe(Effect.scoped, Effect.provide(platform))
);
it.effect(
    "approval checks the exact imports and contract of a packaged upstream before it can receive a grant",
    ({ expect }) =>
        Effect.gen(function* () {
            const host = yield* authenticatedHost();
            yield* host.deploy("directory-app", catalog(), installer);
            const other = session("other");
            expect((yield* Effect.flip(host.plan("acme", vendor, { ...other, for: target.for }))).kind).toBe(
                "Forbidden"
            );
            expect(yield* Effect.isFailure(host.plan("acme", vendor, installer))).toBe(true);
            for (const invalid of [
                build(adapter("directory", { imports: inputs, run: code })),
                build(adapter(s.ontology({ id: "directory" }), { imports: inputs, run: code })),
                build(adapter(directory, { imports: { ...inputs, version: s.integer() }, run: code })),
                build(adapter(directory, { imports: { ...inputs, api: s.string() }, run: code })),
                build(adapter(directory, { imports: { ...inputs, api: s.ontologyReference() }, run: code })),
                build(adapter(directory, { imports: { ...inputs, deployment: s.string() }, run: code })),
                build(adapter(directory, { imports: { api: inputs.api }, run: code })),
            ]) {
                expect((yield* Effect.flip(host.plan("acme", invalid, target))).kind).toBe(
                    "InvalidConfiguration"
                );
            }
            const plan = yield* host.plan("acme", vendor, target);
            expect(plan.for).toMatchObject({ ...target.for, generation: 1 });
            yield* host.deploy(plan, installer);
            expect(yield* Effect.isFailure(host.bind("acme", directory))).toBe(true);
        }).pipe(Effect.scoped, Effect.provide(platform))
);
it.effect("a dynamic export permits fixed or discovered schemas and still checks every grant", ({ expect }) =>
    Effect.gen(function* () {
        const discovered = moduleSignature({
            imports: inputs,
            exports: { directory: s.ontologyReference() },
        });
        const parent = implementOntology(
            s.ontology({
                id: "catalog",
                user: s.string(),
                objectTypes: {
                    Source: s.objectType({
                        primaryKey: "id",
                        properties: { id: s.string(), data: s.ontologyReference() },
                    }),
                },
                actionTypes: ({ createObject }) => ({
                    add: s.actionType({
                        parameters: {
                            id: s.string(),
                            api: s.egressReference("network"),
                            deployment: moduleReference(discovered),
                        },
                        program: ({ id, api, deployment }) => [
                            createObject("Source", {
                                id,
                                data: instantiate(deployment, { version: id, api }).directory,
                            }),
                        ],
                    }),
                }),
            })
        );
        const consumer = (directory: ModuleOutput) => build(provide(parent, { directory }));
        const host = yield* authenticatedHost();
        yield* host.deploy("directory-app", consumer(discovered), installer);
        const dynamic = build(adapter("directory", { imports: inputs, run: code }));
        const empty = s.ontology({ id: "directory" });
        const fixed = build(adapter(empty, { imports: inputs, run: code }));
        const nested = build(
            provide(cachedProxy(empty), { upstream: adapter("directory", { imports: inputs, run: code }) })
        );
        expect((yield* Effect.flip(host.plan("connector", nested, installer))).kind).toBe(
            "InvalidConfiguration"
        );
        for (const source of [dynamic, fixed, vendor, nested]) {
            expect((yield* host.plan("connector", source, target)).for?.deployment).toBe("directory-app");
        }
        for (const source of [
            build(adapter("other", { imports: inputs, run: code })),
            build(adapter("directory", { imports: { ...inputs, secret: s.string() }, run: code })),
        ]) {
            expect((yield* Effect.flip(host.plan("connector", source, target))).kind).toBe(
                "InvalidConfiguration"
            );
        }
        yield* host.deploy(
            "directory-app",
            consumer(moduleSignature({ imports: inputs, exports: { directory: empty } })),
            installer
        );
        for (const source of [dynamic, nested])
            expect((yield* Effect.flip(host.plan("connector", source, target))).kind).toBe(
                "InvalidConfiguration"
            );
        expect((yield* host.plan("connector", fixed, target)).for?.deployment).toBe("directory-app");
    }).pipe(Effect.scoped, Effect.provide(platform))
);
it.effect(
    "an approved adapter cannot cross consumers and a reviewed plan expires with its consumer",
    ({ expect }) =>
        Effect.gen(function* () {
            const host = yield* authenticatedHost();
            const graph = catalog();
            yield* host.deploy("directory-app", graph, installer);
            yield* host.deploy("unrelated", graph, installer);
            const pin = yield* host.deploy("acme", vendor, target);
            const { name, release, generation } = pin;
            const claim = (deployment: string, version = generation) =>
                Effect.gen(function* () {
                    const view = yield* (yield* host.bind(deployment, app)).get({ user: "person" });
                    yield* view.backend.applyAction({
                        id: "new",
                        name: "enroll",
                        parameters: { id: "acct" },
                    });
                    yield* view.backend.applyAction({
                        id: "example",
                        name: "add",
                        parameters: {
                            account: "acct",
                            version: "v1",
                            deployment: { name, release, generation: version },
                        },
                    });
                });
            expect(yield* Effect.isFailure(claim("unrelated"))).toBe(true);
            expect(yield* Effect.isFailure(claim("directory-app", generation + 1))).toBe(true);
            yield* claim("directory-app");
            const next = yield* host.plan("next", vendor, target);
            yield* host.deploy("directory-app", catalog("1.0.1"), installer);
            expect((yield* Effect.flip(host.deploy(next, installer))).kind).toBe("ViewReplaced");
            expect(yield* Effect.isFailure(host.current("next"))).toBe(true);
            expect((yield* host.deploy("acme", vendor, target)).generation).toBe(generation + 1);
        }).pipe(Effect.scoped, Effect.provide(platform))
);
it.effect(
    "even an authenticated installation cannot opt into loading customer code in the host",
    ({ expect }) =>
        Effect.gen(function* () {
            const host = yield* authenticatedHost({
                loadJavaScript: () => Effect.die("trusted loader called"),
            });
            expect((yield* Effect.flip(host.plan("directory-app", catalog(), installer))).kind).toBe(
                "InvalidConfiguration"
            );
            expect((yield* Effect.flip(host.deploy("acme", vendor, target))).kind).toBe(
                "InvalidConfiguration"
            );
        }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
);

it.effect(
    "the same reference admits owned modules and packaged adapters without granting storage across instances",
    ({ expect }) =>
        Effect.gen(function* () {
            const notes = s.ontology({
                id: "notes",
                objectTypes: {
                    Note: s.objectType({ primaryKey: "id", properties: { id: s.string() } }),
                },
                actionTypes: ({ createObject }) => ({
                    add: s.actionType({
                        parameters: { id: s.string() },
                        program: (args) => [createObject("Note", args)],
                    }),
                }),
            });
            const provider = moduleSignature({ exports: { ontology: notes } });
            const notebooks = s.ontology({
                id: "books",
                user: s.string(),
                objectTypes: {
                    Book: s.objectType({
                        primaryKey: "id",
                        properties: { id: s.string(), notes: s.ontologyReference(notes) },
                    }),
                },
                actionTypes: ({ createObject }) => ({
                    create: s.actionType({
                        parameters: { id: s.string(), deployment: moduleReference(provider) },
                        program: ({ id, deployment }) => [
                            createObject("Book", { id, notes: instantiate(deployment).ontology }),
                        ],
                    }),
                }),
            });
            // Only the persistent partitions survive each host's scope.
            const disk = yield* Effect.scope;
            const runtime = yield* Platform;
            const start = authenticatedHost().pipe(
                Effect.provideService(
                    Platform,
                    Platform.of({
                        ...runtime,
                        acquire: (key) => Scope.provide(runtime.acquire(key), disk),
                    })
                )
            );
            const session = yield* Scope.fork(disk);
            const host = yield* Scope.provide(start, session);
            const application = build(provide(implementOntology(notebooks), { notes: provider }));
            yield* host.deploy("library", application, installer);
            const approval = { ...installer, for: { deployment: "library" } };
            const unapproved = implementOntology(notes, {
                actionTypes: { add: { external: "administrator", version: "1" } },
            });
            for (const source of [unapproved, provide(proxy(notes), { upstream: unapproved })])
                expect((yield* Effect.flip(host.plan("unsafe", build(source), approval))).kind).toBe(
                    "InvalidConfiguration"
                );
            const local = provide(
                module({
                    build: () => ({ notes: implementOntology(notes) }),
                })
            );
            const routes = router(notes, { "/add": { actionType: "add" } });
            const plan = yield* host.plan("local", build({ ...local.notes, router: routes }), approval);
            expect(plan.nodes[0]!.router).toEqual(routes);
            const { name, release, generation } = yield* host.deploy(plan, installer);
            yield* host.deploy("remote", build(adapter(notes, code)), approval);
            expect(yield* Effect.isFailure(host.bind("local", notes))).toBe(true);
            const books = yield* Scope.provide(
                (yield* host.bind("library", notebooks)).get({ user: "alice" }),
                session
            );
            for (const id of ["one", "two"])
                yield* books.backend.applyAction({
                    id,
                    name: "create",
                    parameters: { id, deployment: { name, release, generation } },
                });
            const { rows } = yield* queryData(books.backend, {
                select: [
                    sub("rows", {
                        from: { source: { objectType: "Book" }, binding: "b" },
                        select: [selectField("notes", field("b", "notes"))],
                    }),
                ],
            });
            const [first, second] = rows as { notes: OntologyReference }[];
            const editor = yield* Scope.provide(books.open(first!.notes), session);
            yield* editor.backend.applyAction({ id: "add", name: "add", parameters: { id: "note" } });
            const all = objectSubset("Note");
            yield* Scope.close(session, Exit.void);
            const recovered = yield* start;
            const shelf = yield* (yield* recovered.bind("library", notebooks)).get({ user: "alice" });
            const saved = yield* shelf.open(first!.notes);
            expect((yield* readObjects(saved.backend, all)).rows).toHaveLength(1);
            expect((yield* readObjects((yield* shelf.open(second!.notes)).backend, all)).rows).toHaveLength(
                0
            );
            yield* recovered.deploy("local", build(implementOntology(notes, { version: "1.0.1" })), approval);
            expect((yield* Effect.flip(readObjects(saved.backend, all))).kind).toBe("NotFound");
            expect(yield* Effect.isFailure(shelf.open(first!.notes))).toBe(true);
        }).pipe(Effect.scoped, Effect.provide(platform))
);

it.effect(
    "a reviewed package supplies all named exports together, with independent storage and joint revocation",
    ({ expect }) =>
        Effect.gen(function* () {
            const data = <const Id extends string>(id: Id) =>
                s.ontology({
                    id,
                    objectTypes: {
                        Item: s.objectType({ primaryKey: "id", properties: { id: s.string() } }),
                    },
                    actionTypes: ({ createObject }) => ({
                        add: s.actionType({
                            parameters: { id: s.string() },
                            program: (args) => [createObject("Item", args)],
                        }),
                    }),
                });
            const customers = data("people");
            const orders = data("sales");
            const crm = moduleSignature({ exports: { customers, orders } });
            const office = s.ontology({
                id: "office",
                user: s.string(),
                objectTypes: {
                    Account: s.objectType({
                        primaryKey: "id",
                        properties: {
                            id: s.string(),
                            customers: s.ontologyReference(customers),
                            orders: s.ontologyReference(orders),
                            other: s.ontologyReference(orders),
                        },
                    }),
                },
                actionTypes: ({ createObject }) => ({
                    install: s.actionType({
                        parameters: { id: s.string(), provider: moduleReference(crm) },
                        program: ({ id, provider }) => {
                            const first = instantiate(provider);
                            return [
                                createObject("Account", {
                                    id,
                                    ...first,
                                    other: instantiate(provider).orders,
                                }),
                            ];
                        },
                    }),
                }),
            });
            const graph = build(
                provide(implementOntology(office), {
                    people: crm.exports.customers,
                    sales: crm.exports.orders,
                })
            );
            const bundle = (version = "1.0.0") =>
                decodeGraph(
                    encodeGraph(
                        build({
                            exports: {
                                customers: implementOntology(customers),
                                orders: implementOntology(orders, { version }),
                            },
                        })
                    )
                );
            const host = yield* authenticatedHost();
            yield* host.deploy("office", graph, installer);
            const settings = { ...installer, for: { deployment: "office" } };
            expect((yield* Effect.flip(host.plan("crm", bundle(), installer))).kind).toBe(
                "InvalidConfiguration"
            );
            for (const invalid of [
                build({ exports: { customers: implementOntology(customers) } }),
                build({
                    exports: { orders: implementOntology(customers), customers: implementOntology(orders) },
                }),
                build({
                    exports: {
                        customers: implementOntology(customers),
                        orders: implementOntology(data("other")),
                    },
                }),
            ])
                expect((yield* Effect.flip(host.plan("crm", invalid, settings))).kind).toBe(
                    "InvalidConfiguration"
                );
            // Each selected contract alone fits, but the host must not combine
            // grants taken from two different module declarations.
            const unrelated = moduleSignature({ exports: { people: customers, orders } });
            const mixed = build(
                provide(implementOntology(office), {
                    people: crm.exports.customers,
                    sales: unrelated.exports.orders,
                })
            );
            yield* host.deploy("mixed", mixed, installer);
            expect(
                (yield* Effect.flip(
                    host.plan("crm", bundle(), {
                        ...installer,
                        for: { deployment: "mixed" },
                    })
                )).kind
            ).toBe("InvalidConfiguration");
            const plan = yield* host.plan("crm", bundle(), settings);
            expect(Object.keys(plan.for!.bindings).sort()).toEqual(["customers", "orders"]);
            const { name, release, generation } = yield* host.deploy(plan, installer);
            const view = yield* (yield* host.bind("office", office)).get({ user: "alice" });
            yield* view.backend.applyAction({
                id: "install",
                name: "install",
                parameters: { id: "first", provider: { name, release, generation } },
            });
            const { rows } = yield* queryData(view.backend, {
                select: [
                    sub("rows", {
                        from: { source: { objectType: "Account" }, binding: "a" },
                        select: ["customers", "orders", "other"].map((key) =>
                            selectField(key, field("a", key))
                        ),
                    }),
                ],
            });
            const [account] = rows as {
                customers: OntologyReference;
                orders: OntologyReference;
                other: OntologyReference;
            }[];
            expect(account!.orders.id).toBe(account!.customers.id);
            expect(account!.orders.id).not.toBe(account!.other.id);
            const people = yield* view.open(account!.customers);
            const sales = yield* view.open(account!.orders);
            const other = yield* view.open(account!.other);
            yield* sales.backend.applyAction({ id: "add", name: "add", parameters: { id: "order" } });
            const items = objectSubset("Item");
            expect((yield* readObjects(sales.backend, items)).rows).toHaveLength(1);
            expect((yield* readObjects(people.backend, items)).rows).toHaveLength(0);
            expect((yield* readObjects(other.backend, items)).rows).toHaveLength(0);
            yield* host.deploy("crm", bundle("1.0.1"), settings);
            for (const child of [people, sales, other])
                expect((yield* Effect.flip(readObjects(child.backend, items))).kind).toBe("NotFound");
        }).pipe(Effect.scoped, Effect.provide(platform))
);
