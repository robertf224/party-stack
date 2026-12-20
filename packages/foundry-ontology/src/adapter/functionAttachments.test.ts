import { createOntologyReplica } from "@party-stack/ontology";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { defineOntology, o, type Infer } from "@party-stack/ontology-spec";
import { localClient } from "@party-stack/ontology/local";
import { Deferred, Effect, Fiber } from "effect";
import { expect, test } from "vite-plus/test";
import { makeFoundryBackend } from "../index.js";
import type { ConnectionEgress } from "@party-stack/connect";

const ir = defineOntology({
    types: [],
    actionTypes: [],
    objectTypes: [],
    linkTypes: [],
    functions: [
        {
            name: "readPages",
            displayName: "Read pages",
            parameters: [
                { name: "pages", displayName: "Pages", type: o.list({ elementType: o.attachment({}) }) },
                { name: "request", displayName: "Request", type: o.string({}) },
            ],
            returnType: o.string({}),
        },
    ],
});
const backend = (fetch: ConnectionEgress["fetch"]) =>
    makeFoundryBackend({
        ir,
        context: {},
        baseUrl: "https://foundry.example",
        ontologyId: "ontology",
        watch: false,
        egress: { fetch, createWebSocket: () => Effect.die("Unexpected socket") },
    });

const proxy = (fetch: ConnectionEgress["fetch"]) =>
    localClient(
        Effect.flatMap(backend(fetch), (backend) =>
            makeOntologyServer({
                kind: "proxy",
                ir,
                backend,
                dangerouslyAllowInternalAccess: true,
                enableRealtime: true,
            })
        )
    );

test.each(["in process", "through a direct proxy"])(
    "an ontology query receives Foundry's attachment IDs in parameter order %s",
    async (route) => {
        const rid = (page: string) => `ri.attachments.main.attachment.${page}`;
        const requests: Request[] = [];
        const fetch: ConnectionEgress["fetch"] = (input, init) => {
            const request = new Request(input, init);
            requests.push(request);
            if (new URL(request.url).pathname === "/api/v2/ontologies/attachments/upload") {
                return Effect.promise(async () => Response.json({ rid: rid(await request.text()) }));
            }
            return Effect.succeed(Response.json({ value: "done" }));
        };
        const live = await createOntologyReplica<Infer<typeof ir>>(
            route === "in process" ? { ir, backend: backend(fetch) } : { client: proxy(fetch) }
        );
        try {
            const { attachment } = await live.attachments.create(new Blob(["second"]), {
                target: { kind: "functionParameter", function: "readPages", parameter: "pages" },
            });
            const pages = [new File(["first"], "first.txt"), attachment, new Blob(["third"]), attachment];
            expect(await live.functions.readPages({ pages, request: "Read all pages" })).toBe("done");
            expect(requests).toHaveLength(4);
            const query = requests[3]!;
            expect(query.url).toBe(
                "https://foundry.example/api/v2/ontologies/ontology/queries/readPages/execute"
            );
            expect(await query.json()).toEqual({
                parameters: {
                    pages: [rid("first"), rid("second"), rid("third"), rid("second")],
                    request: "Read all pages",
                },
            });
        } finally {
            await live.cleanup();
        }
    }
);

test("interrupting a function cancels the Foundry query", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const started = yield* Deferred.make<AbortSignal>();
                const stopped = yield* Deferred.make<void>();
                const source = yield* backend((request) =>
                    Deferred.succeed(started, new Request(request).signal).pipe(
                        Effect.andThen(Effect.never),
                        Effect.ensuring(Deferred.succeed(stopped, undefined))
                    )
                );
                const run = yield* source
                    .executeFunction("readPages", {
                        pages: [{ id: "ri.attachments.main.attachment.remote" }],
                        request: "Read all pages",
                    })
                    .pipe(Effect.forkScoped);
                const signal = yield* Deferred.await(started);
                expect(signal.aborted).toBe(false);
                yield* Fiber.interrupt(run);
                yield* Deferred.await(stopped);
                expect(signal.aborted).toBe(true);
            })
        )
    );
});
