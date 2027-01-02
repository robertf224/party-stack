/// <reference types="node" />
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeOntologyReplica } from "@party-stack/ontology";
import { httpClient } from "@party-stack/ontology/http";
import { Platform, MemoryRuntime } from "@party-stack/runtime";
import { Effect, Layer, Stream } from "effect";
import { verify } from "../src/artifact";
import { type Catalog, type Workspace, documentById, releaseById } from "../src/model";
import { bindReader } from "../src/reader";
import { sampleCloud } from "../src/sample";
import { renderView, plainText } from "../src/surface";

// Bundle a real public release and its authorized query result for the
// simulator. The native shell has no privileged binding to this server.
const out = process.argv[2];
const check = process.argv[3];
if (!out || !check) throw new Error("Expected an output directory");
const memory = () => Platform.layer(MemoryRuntime.layer);
await Effect.runPromise(
    Effect.scoped(
        Effect.gen(function* () {
            const server = yield* sampleCloud();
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
                writes: { defaultVisibility: "optimistic" },
            }).pipe(Effect.provideContext(device));
            const [doc] = yield* team.query(documentById, { inputs: { id: "morning" } });
            const [release] = yield* catalog.query(releaseById, { inputs: { id: "documents@2" } });
            if (!release || !doc) throw new Error("Missing published document or app");
            const article = yield* Effect.promise(async () => {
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
                    })
                );
                return article;
            });
            const binding = bindReader(team, "morning");
            const native = (command: "edit" | "render", frame: unknown) =>
                execFileSync(check, [out, command], {
                    input: JSON.stringify(frame),
                    encoding: "utf8",
                });
            const input = yield* Stream.toPull(binding.frames);
            const initial = (yield* input)[0]!;
            if (!initial) throw new Error("Missing initial document");
            const intent: unknown = JSON.parse(native("edit", initial));
            const id = yield* binding.receive(intent);
            const next = (yield* input)[0]!;
            if (!next || next.body !== initial.body + "\n\nAdded from Swift.")
                throw new Error("Missing live edit");
            if (native("render", next) !== renderView(article, next, plainText))
                throw new Error("Native and web text disagree");
            yield* team.replica.outbox.wait(id);
            const [stored] = yield* team.query(documentById, { inputs: { id: "morning" } });
            if (stored?.body !== next.body) throw new Error("Edit was not committed");
            console.log("Swift rendered a live replica, sent an edit and rendered the committed text.");
        }).pipe(Effect.provide(memory()), Effect.timeout(15_000))
    )
);
