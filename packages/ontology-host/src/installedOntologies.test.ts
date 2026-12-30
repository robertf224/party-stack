// Prepare the real guest bundle at test collection. The checks below time the
// installation and admission paths, independently of the nested Vite build.
import "./guestSource.js";
import { it } from "@effect/vitest";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import {
    adapter,
    deploymentReference,
    egress,
    implementation,
    installedOntology,
    provide,
    replica,
    schema as s,
    type OntologyReference,
} from "@party-stack/ontology-spec";
import { createOntology, lookup } from "@party-stack/ontology-spec/program";
import { field, sub, selectField } from "@party-stack/ontology-spec/query/ir";
import { build, decodeGraph, encodeGraph, module } from "@party-stack/ontology-storage/module";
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
    api: s.egressReference({ methods: ["GET"], pathPrefix: "/directory" }),
};
const slot = installedOntology(directory, { imports: inputs });
const app = s.ontology({
    id: "app",
    user: s.string(),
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
            parameters: { id: s.string(), api: s.egressReference("network") },
            program: (p) => [createObject("Account", p)],
        }),
        add: s.actionType({
            parameters: {
                account: objectReference("Account"),
                version: s.string(),
                deployment: deploymentReference(),
            },
            program: ({ account, version, deployment }) => [
                createObject("Source", {
                    id: version,
                    data: createOntology(slot, { api: lookup(account).api, version, deployment }),
                }),
            ],
        }),
    }),
});
const catalog = (version = "1.0.0") =>
    decodeGraph(
        encodeGraph(
            build(
                provide(implementation(app, { version }), {
                    directory: provide(replica(directory), { upstream: slot }),
                    network: egress("https://example.org"),
                })
            )
        )
    );
const code = { javascript: "export default () => {}" };
const vendor = build(adapter(directory, code, { imports: inputs }));
const installer = session("admin");
const target = { ...installer, for: { deployment: "directory-app", ontology: "directory" } };
const platform = Platform.layer(MemoryRuntime.layer, {
    executor: {
        inspect: () => Effect.succeed(["default"]),
        invoke: () => Effect.die("A deployment operation cannot invoke adapter handlers."),
        stream: () => Stream.die("unexpected stream"),
    },
    egress: { version: "1", allow: ["https://example.org"], fetch: () => Effect.die("unexpected fetch") },
});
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
                build(adapter("directory", code, { imports: inputs })),
                build(adapter(s.ontology({ id: "directory" }), code, { imports: inputs })),
                build(adapter(directory, code, { imports: { ...inputs, version: s.integer() } })),
                build(
                    adapter(directory, code, {
                        imports: {
                            ...inputs,
                            api: s.egressReference({ methods: ["GET", "POST"], pathPrefix: "/directory" }),
                        },
                    })
                ),
                build(
                    adapter(directory, code, {
                        imports: { ...inputs, api: s.egressReference({ methods: ["GET"], pathPrefix: "/" }) },
                    })
                ),
                build(
                    adapter(directory, code, { imports: { ...inputs, deployment: deploymentReference() } })
                ),
                build(adapter(directory, code, { imports: { api: inputs.api } })),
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
                        parameters: { id: "acct", api: { egress: "network" } },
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
            const provider = installedOntology(notes);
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
                        parameters: { id: s.string(), deployment: deploymentReference() },
                        program: ({ id, deployment }) => [
                            createObject("Book", { id, notes: createOntology(provider, { deployment }) }),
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
            const application = build(provide(implementation(notebooks), { notes: provider }));
            yield* host.deploy("library", application, installer);
            const approval = { ...installer, for: { deployment: "library", ontology: "notes" } };
            const unapproved = build(
                implementation(notes, { actionTypes: { add: { external: "administrator", version: "1" } } })
            );
            expect((yield* Effect.flip(host.plan("unsafe", unapproved, approval))).kind).toBe(
                "InvalidConfiguration"
            );
            const local = module({
                build: () => ({ notes: implementation(notes) }),
            })();
            const { name, release, generation } = yield* host.deploy("local", build(local.notes), approval);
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
            const { rows } = yield* books.backend.query({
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
            expect((yield* saved.backend.query(all)).rows).toHaveLength(1);
            expect((yield* (yield* shelf.open(second!.notes)).backend.query(all)).rows).toHaveLength(0);
            yield* recovered.deploy("local", build(implementation(notes, { version: "1.0.1" })), approval);
            expect((yield* Effect.flip(saved.backend.query(all))).kind).toBe("NotFound");
            expect(yield* Effect.isFailure(shelf.open(first!.notes))).toBe(true);
        }).pipe(Effect.scoped, Effect.provide(platform))
);
