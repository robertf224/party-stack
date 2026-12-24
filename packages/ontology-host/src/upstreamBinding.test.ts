import { it } from "@effect/vitest";
import { makeOntologyBackend, type OntologyBackendService } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import {
    defineModule,
    provide,
    replicated,
    requirements,
    schema as s,
    type OntologyReference,
} from "@party-stack/ontology-spec";
import { createOntology } from "@party-stack/ontology-spec/program";
import { sub, selectField, field } from "@party-stack/ontology-spec/query/ir";
import { build, decodeGraph, encodeGraph } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { makeHost, moduleBindings, type Provider } from "./index.js";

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
const cached = provide(replicated(document), { upstream: defineModule({ ontology: document }) });
const editing = defineModule({
    ontology: editor,
    imports: { upstream: document },
    provider: { name: "editing", version: "1" },
});
const app = defineModule({
    ontology: workspace,
    key: ["tenant"],
    references: [provide(editing, { upstream: cached })],
});
const lines = (backend: OntologyBackendService) =>
    backend.query(objectSubset("Line")).pipe(Effect.map(({ rows }) => rows.map((row) => row.value.text)));
const provider: Provider = {
    version: "1",
    open: ({ partition, bindings }) =>
        Effect.gen(function* () {
            expect(yield* Effect.isFailure(moduleBindings({ imports: { sibling: document } }))).toBe(true);
            expect(Object.keys(yield* moduleBindings(editing))).toEqual(["upstream"]);
            // A caller cannot pass another selector, even without the TS types.
            expect(yield* Effect.isFailure(bindings.upstream!.get({ id: "other" }))).toBe(true);
            const upstream = Effect.flatMap(moduleBindings(editing), ({ upstream }) => upstream.get());
            return makeOntologyBackend({
                ir: editor,
                name: "editor",
                sourceId: partition.namespace,
                networks: [],
                supportsIdempotency: true,
                scan: () => Effect.succeed({ rows: [], complete: true }),
                applyAction: (request) =>
                    Effect.scoped(Effect.flatMap(upstream, (u) => u.backend.applyAction(request))),
                executeFunction: () => Effect.scoped(Effect.flatMap(upstream, (u) => lines(u.backend))),
            });
        }),
};

it("checks instance binding contracts and dependency closure at build time", () => {
    const partial = defineModule({
        ...app,
        references: [provide(editing, { upstream: replicated(document) })],
    });
    expect(requirements(partial)).toEqual([["editor", "upstream", "upstream"]]);
    expect(requirements(app)).toEqual([]);
    const named = defineModule({ ontology: document, params: { name: s.string() } });
    expect(() => build(provide(editing, { upstream: named }))).toThrow(/Incompatible/);
    expect(() =>
        build(provide(editing, { upstream: defineModule({ ontology: s.ontology({ id: "other" }) }) }))
    ).toThrow(/Incompatible/);
});

it.live(
    "a referenced editor can use a private replicated upstream without any instance selectors",
    () =>
        Effect.gen(function* () {
            const acquired: unknown[] = [];
            const host = yield* makeHost({
                authorize: (request) =>
                    Effect.sync(() => {
                        if (request.ontology.id === "document") acquired.push(request.reference?.id);
                        return true;
                    }),
                providers: { editing: provider },
            });
            yield* host.deploy("office", decodeGraph(encodeGraph(build(app))));
            const home = yield* (yield* host.bind("office", workspace)).get({ tenant: "one" });
            for (const id of ["a", "b"])
                yield* home.backend.applyAction({ id, name: "add", parameters: { id } });
            const { rows } = yield* home.backend.query({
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
            const a = yield* home.ontologies.open(ref("a"));
            const b = yield* home.ontologies.open(ref("b"));
            expect(acquired).toEqual([]);
            yield* a.backend.applyAction({
                name: "append",
                id: "write",
                parameters: { id: "1", text: "hello" },
            });
            expect(yield* a.backend.executeFunction("preview", {})).toEqual(["hello"]);
            expect(new Set(acquired)).toEqual(new Set([ref("a").id]));
            expect(yield* b.backend.executeFunction("preview", {})).toEqual([]);
            expect(new Set(acquired)).toEqual(new Set([ref("a").id, ref("b").id]));
        }).pipe(
            Effect.scoped,
            Effect.provide(Runtimes.layer(MemoryRuntime.layer)),
            Effect.timeout("10 seconds")
        ),
    15000
);
