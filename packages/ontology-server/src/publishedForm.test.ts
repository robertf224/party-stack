import { queryData } from "@party-stack/ontology-backend";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { adapterProvider } from "@party-stack/ontology-host";
import { makeHost } from "@party-stack/ontology-host";
import {
    adapter,
    implementOntology,
    exportedOntology,
    provide,
    cachedProxy,
    schema as s,
    type OntologyReference,
} from "@party-stack/ontology-spec";
import { createOntology, updateObject } from "@party-stack/ontology-spec/program";
import { context, eq, or, literal, field, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { expect, test } from "vite-plus/test";
import { makeOntologyServer } from "./routing.js";
import { makeOntologyHttpClient, makeOntologyHttpHandler } from "./rpcHttp.js";

const fields = { id: s.string(), title: s.string(), owner: s.string(), notes: s.string() };
const catalog = s.ontology({
    id: "catalog",
    context: { type: s.struct({ tenant: s.string(), reader: s.string() }) },
    objectTypes: { Listing: s.objectType({ primaryKey: "id", properties: fields }) },
    policy: {
        objects: {
            select: [
                sub("mine", {
                    from: { source: { objectType: "Listing" }, binding: "l" },
                    where: eq(field("l", "owner"), context("reader")),
                    select: Object.keys(fields).map((p) => selectField(p, field("l", p))),
                }),
            ],
        },
    },
});
const published = { objectTypes: { Listing: ["id", "title"] } } as const;
const view = exportedOntology(catalog, published);
const remote = adapter(
    implementOntology(catalog, {
        exports: published,
    }),
    "catalog"
);
const form = provide(cachedProxy(view), { upstream: remote });
const authorOnly = eq(context("reader"), literal("author"));
const forms = s.ontology({
    id: "forms",
    context: { type: s.struct({ tenant: s.string(), reader: s.string() }) },
    objectTypes: {
        Form: s.objectType({
            primaryKey: "id",
            properties: {
                id: s.string(),
                published: s.boolean(),
                data: s.ontologyReference(view),
            },
        }),
    },
    actionTypes: ({ createObject, objectReference }) => ({
        publish: s.actionType({
            parameters: { id: s.string() },
            program: ({ id }) => [createObject("Form", { id, published: true, data: createOntology(view) })],
        }),
        withdraw: s.actionType({
            parameters: { form: objectReference("Form") },
            program: ({ form }) => [updateObject(form, { published: false })],
        }),
    }),
    policy: {
        objects: {
            select: [
                sub("available", {
                    from: { source: { objectType: "Form" }, binding: "f" },
                    where: or(authorOnly, eq(field("f", "published"), literal(true))),
                    select: ["id", "data"].map((name) => selectField(name, field("f", name))),
                }),
            ],
        },
        actions: ["publish", "withdraw"].map((actionType) => ({ actionType, check: authorOnly })),
    },
});
const app = provide(implementOntology(forms), { catalog: form });
const query = {
    select: [
        sub("data", {
            from: { source: { objectType: "Listing" }, binding: "l" },
            select: [selectField("title", field("l", "title"))],
        }),
    ],
};

test("one published form binding follows the verified preview identity and revocation on a cache hit", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const source = yield* ownedFixture({
                    namespace: "listings",
                    tables: yield* Memory.make(),
                    ir: catalog,
                    mutators: {},
                });
                yield* source.storage.transaction((tx) =>
                    Effect.gen(function* () {
                        yield* tx.put("Listing", {
                            id: "1",
                            title: "public",
                            owner: "gateway",
                            notes: "private",
                        });
                        yield* tx.put("Listing", {
                            id: "2",
                            title: "draft",
                            owner: "author",
                            notes: "secret",
                        });
                    })
                );
                let opens = 0;
                const host = yield* makeHost({
                    providers: [
                        adapterProvider("catalog", {
                            version: "1",
                            open: () =>
                                Effect.sync(() => {
                                    opens++;
                                    return source;
                                }),
                        }),
                    ],
                });
                const graph = build(app);
                yield* host.deploy("published", graph);
                const binding = yield* host.bind("published", forms);
                const gateway = { tenant: "one", reader: "gateway" };
                const admin = yield* binding.get({ ...gateway, reader: "author" });
                yield* admin.backend.applyAction({ id: "p", name: "publish", parameters: { id: "demo" } });
                const { rows } = yield* queryData(admin.backend, {
                    select: [
                        sub("rows", {
                            from: { source: { objectType: "Form" }, binding: "f" },
                            select: [selectField("data", field("f", "data"))],
                        }),
                    ],
                });
                const ref = (rows as { data: OntologyReference }[])[0]!.data;
                const openPreview = () => Effect.flatMap(binding.get(gateway), (site) => site.open(ref));
                const preview = yield* openPreview();
                const author = yield* admin.open(ref);
                expect(yield* queryData(preview.backend, query)).toEqual({ data: [{ title: "public" }] });
                expect(yield* queryData(author.backend, query)).toEqual({ data: [{ title: "draft" }] });
                // A published URL chooses the verified deployment identity. User-controlled
                // headers and transport addresses have no power to change it.
                const server = yield* makeOntologyServer({ bind: openPreview });
                const handle = yield* makeOntologyHttpHandler(server);
                const client = yield* makeOntologyHttpClient({ url: "https://forms.test/rpc" }).pipe(
                    Effect.provide(FetchHttpClient.layer),
                    Effect.provideService(FetchHttpClient.Fetch, (input, init) => {
                        const request = new Request(input, init);
                        request.headers.set("x-reader", "author");
                        return handle(request);
                    })
                );
                const endpoint = yield* client.ontology();
                expect(JSON.stringify(endpoint.ir)).not.toMatch(/notes|private|secret/);
                expect(yield* queryData(endpoint.backend, query)).toEqual({ data: [{ title: "public" }] });
                expect(opens).toBe(2);
                yield* admin.backend.applyAction({ id: "u", name: "withdraw", parameters: { form: "demo" } });
                expect(yield* Effect.isFailure(queryData(preview.backend, query))).toBe(true);
                expect(yield* Effect.isFailure(openPreview())).toBe(true);
                expect(yield* Effect.isFailure(queryData(endpoint.backend, query))).toBe(true);
                expect(yield* queryData(author.backend, query)).toEqual({ data: [{ title: "draft" }] });
                expect(opens).toBe(2);
            })
        ).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
    );
});
