import { it } from "@effect/vitest";
import {
    objectExecutor,
    readObjects,
    queryData,
    makeOntologyBackend,
    type OntologyBackendService,
} from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import {
    adapter,
    implementOntology,
    provide,
    cachedProxy,
    requirements,
    schema as s,
    type OntologyReference,
} from "@party-stack/ontology-spec";
import { createOntology } from "@party-stack/ontology-spec/program";
import { sub, selectField, field } from "@party-stack/ontology-spec/query/ir";
import { build, decodeGraph, encodeGraph } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { providerEnvironment } from "./projection.js";
import { adapterProvider } from "./index.js";
import { makeHost, type BackendAdapter } from "./index.js";

const parameters = { id: s.string(), text: s.string() };
const document = s.ontology({
    id: "document",
    objectTypes: { Line: s.objectType({ primaryKey: "id", properties: parameters }) },
    actionTypes: ({ createObject }) => ({
        append: s.actionType({
            parameters,
            program: ({ id, text }) => [createObject("Line", { id, text })],
        }),
    }),
});
const editor = s.ontology({
    id: "editor",
    actionTypes: { append: s.actionType({ parameters }) },
    functions: { preview: s.functionSignature({ parameters: {}, returnType: s.list(s.string()) }) },
});
const workspace = s.ontology({
    id: "workspace",
    context: { type: s.struct({ tenant: s.string() }) },
    objectTypes: {
        Page: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), editor: s.ontologyReference(editor) },
        }),
    },
    actionTypes: ({ createObject }) => ({
        add: s.actionType({
            parameters: { id: s.string() },
            program: ({ id }) => [createObject("Page", { id, editor: createOntology(editor) })],
        }),
    }),
});

// A document is private to the editor. It inherits the instance address, so
// no code needs to name the current document or construct its storage key.
const cached = provide(cachedProxy(document), { upstream: implementOntology(document) });
const editing = adapter(
    implementOntology(editor, {
        imports: { upstream: document },
    }),
    "editor"
);
const app = provide(implementOntology(workspace), {
    editor: provide(editing, { upstream: cached }),
});
const lines = (backend: OntologyBackendService) =>
    readObjects(backend, objectSubset("Line")).pipe(
        Effect.map(({ rows }) => rows.map((row) => row.value.text))
    );
const provider: BackendAdapter = {
    version: "1",
    open: ({ partition }) =>
        Effect.gen(function* () {
            expect(yield* Effect.isFailure(providerEnvironment({ imports: { sibling: document } }))).toBe(
                true
            );
            const { session, env, open } = yield* providerEnvironment(editing);
            expect(Object.keys(session)).toEqual([]);
            expect(env.upstream.ontology).toBe("document");
            // Serialized references and caller-constructed IDs never carry private access.
            expect(yield* Effect.isFailure(open({ ...env.upstream }))).toBe(true);
            const upstream = Effect.flatMap(providerEnvironment(editing), ({ env, open }) =>
                open(env.upstream)
            );
            return makeOntologyBackend({
                ir: editor,
                name: "editor",
                sourceId: partition.namespace,
                networks: [],
                supportsIdempotency: true,
                execute: objectExecutor(() => Effect.succeed({ rows: [], complete: true })),
                applyAction: (request) =>
                    Effect.scoped(Effect.flatMap(upstream, (u) => u.backend.applyAction(request))),
                executeFunction: () => Effect.scoped(Effect.flatMap(upstream, (u) => lines(u.backend))),
            });
        }),
};

it("checks instance binding contracts and dependency closure at build time", () => {
    const partial = provide(implementOntology(workspace), {
        editor: provide(editing, { upstream: cachedProxy(document) }),
    });
    expect(requirements(partial)).toEqual([["editor", "upstream", "upstream"]]);
    expect(requirements(app)).toEqual([]);
    expect(() =>
        build(provide(editing, { upstream: implementOntology(s.ontology({ id: "other" })) }))
    ).toThrow(/Incompatible/);
});

it.live(
    "a referenced editor can use a private replicated upstream without any instance selectors",
    () =>
        Effect.gen(function* () {
            const platform = yield* Platform;
            const acquired = new Set<string>();
            const host = yield* makeHost({ providers: [adapterProvider("editor", provider)] }).pipe(
                Effect.provideService(Platform, {
                    acquire: (partition) => {
                        acquired.add(partition.namespace);
                        return platform.acquire(partition);
                    },
                })
            );
            yield* host.deploy("office", decodeGraph(encodeGraph(build(app))));
            const home = yield* (yield* host.bind("office", workspace)).get({ tenant: "one" });
            for (const id of ["a", "b"])
                yield* home.backend.applyAction({ id, name: "add", parameters: { id } });
            const { rows } = yield* queryData(home.backend, {
                select: [
                    sub("rows", {
                        from: { source: { objectType: "Page" }, binding: "p" },
                        select: [
                            selectField("id", field("p", "id")),
                            selectField("editor", field("p", "editor")),
                        ],
                    }),
                ],
            });
            const pages = rows as { id: string; editor: OntologyReference }[];
            const ref = (id: string) => pages.find((p) => p.id === id)!.editor;
            acquired.clear();
            const a = yield* home.open(ref("a"));
            const b = yield* home.open(ref("b"));
            expect(acquired.size).toBe(0);
            expect(a.context).toEqual({});
            expect(yield* Effect.isFailure(providerEnvironment(editing))).toBe(true);
            yield* a.backend.applyAction({
                name: "append",
                id: "write",
                parameters: { id: "1", text: "hello" },
            });
            expect(yield* a.backend.executeFunction("preview", {})).toEqual(["hello"]);
            expect(acquired.size).toBe(2); // One cache and one authority.
            expect(yield* b.backend.executeFunction("preview", {})).toEqual([]);
            expect(acquired.size).toBe(4);
        }).pipe(
            Effect.scoped,
            Effect.provide(Platform.layer(MemoryRuntime.layer)),
            Effect.timeout("10 seconds")
        ),
    15000
);
