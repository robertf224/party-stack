/// <reference types="node" />
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeOntologyReplica } from "@party-stack/ontology";
import { httpClient } from "@party-stack/ontology/http";
import { Platform, MemoryRuntime } from "@party-stack/runtime";
import { Effect, Layer } from "effect";
import { verify } from "../src/artifact";
import { makeCloud } from "../src/cloud";
import { type Catalog, type Workspace, documentById, releaseById } from "../src/model";
import { renderView, plainText } from "../src/surface";

// Bundle a real public release and its authorized query result for the
// simulator. The native shell has no privileged binding to this server.
const out = process.argv[2];
if (!out) throw new Error("Expected an output directory");
const memory = () => Platform.layer(MemoryRuntime.layer);
await Effect.runPromise(
    Effect.scoped(
        Effect.gen(function* () {
            const server = yield* makeCloud();
            const device = yield* Layer.build(memory());
            const connect = (api: string) =>
                httpClient("https://daybreak.local/" + api, {
                    fetch: async (input, init) => server.api.fetch(new Request(input, init)),
                });
            const catalog = yield* makeOntologyReplica<Catalog>({
                client: connect("catalog"),
                live: false,
            }).pipe(Effect.provideContext(device));
            const team = yield* makeOntologyReplica<Workspace>({
                client: connect("workspace"),
                live: false,
            }).pipe(Effect.provideContext(device));
            const [doc] = yield* team.query(documentById, { inputs: { id: "morning" } });
            const [release] = yield* catalog.query(releaseById, { inputs: { id: "documents@2" } });
            if (!release || !doc) throw new Error("Missing published document or app");
            yield* Effect.promise(async () => {
                const blob = await catalog.view.attachments.blob(release.artifact);
                const app = await verify(release, blob);
                const article = app.views.reader;
                if (!article) throw new Error("Missing portable rendering");
                await writeFile(join(out, "Documents.json"), new Uint8Array(await blob.arrayBuffer()));
                await writeFile(
                    join(out, "Document.json"),
                    JSON.stringify({
                        ...doc,
                        sha256: release.sha256,
                        version: release.version,
                        expected: renderView(article, doc, plainText),
                    })
                );
            });
        }).pipe(Effect.provide(memory()))
    )
);
