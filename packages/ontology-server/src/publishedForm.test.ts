import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { makeHost } from "@party-stack/ontology-host";
import { defineModule, exportedOntology, provide, replicated, schema as s } from "@party-stack/ontology-spec";
import { context, eq, field, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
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
const remote = defineModule({
    ontology: catalog,
    provider: { name: "connection", version: "1" },
    exports: published,
});
const form = provide({ ...replicated(view), key: ["tenant"] }, { upstream: remote });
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
                let revoked = false;
                let opens = 0;
                const host = yield* makeHost({
                    authorize: ({ node, principal }) =>
                        Effect.succeed(node === graph.root || !revoked || principal.reader !== "gateway"),
                    providers: {
                        connection: {
                            version: "1",
                            open: () =>
                                Effect.sync(() => {
                                    opens++;
                                    return source;
                                }),
                        },
                    },
                });
                const graph = build(form);
                yield* host.deploy("published", graph);
                const binding = yield* host.bind("published", view);
                const gateway = { tenant: "one", reader: "gateway" };
                const preview = yield* binding.get(gateway);
                const author = yield* binding.get({ ...gateway, reader: "author" });
                expect(yield* preview.backend.query(query)).toEqual({ data: [{ title: "public" }] });
                expect(yield* author.backend.query(query)).toEqual({ data: [{ title: "draft" }] });
                // A published URL chooses the verified deployment identity. User-controlled
                // headers and transport addresses have no power to change it.
                const server = yield* makeOntologyServer({ bind: () => binding.get(gateway) });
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
                expect(yield* endpoint.backend.query(query)).toEqual({ data: [{ title: "public" }] });
                expect(opens).toBe(2);
                revoked = true;
                expect(yield* Effect.isFailure(preview.backend.query(query))).toBe(true);
                expect(yield* Effect.isFailure(binding.get(gateway))).toBe(true);
                expect(yield* Effect.isFailure(endpoint.backend.query(query))).toBe(true);
                expect(yield* author.backend.query(query)).toEqual({ data: [{ title: "draft" }] });
                expect(opens).toBe(2);
            })
        ).pipe(Effect.provide(Runtimes.layer(MemoryRuntime.layer)))
    );
});
