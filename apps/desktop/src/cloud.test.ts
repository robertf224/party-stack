import { makeOntologyReplica } from "@party-stack/ontology";
import { httpClient } from "@party-stack/ontology/http";
import { localClient } from "@party-stack/ontology/local";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Layer } from "effect";
import { expect, test } from "vite-plus/test";
import { verify } from "./artifact";
import { makeCloud } from "./cloud";
import { apps, releases, documents, messages, type Catalog, type Workspace } from "./model";

const memory = () => Platform.layer(MemoryRuntime.layer);
test(
    "published artifacts are readable over HTTP, publishing actions are private, and document discussions stay separate",
    () =>
        Effect.gen(function* () {
            const cloud = yield* makeCloud();
            const clientPlatform = yield* Layer.build(memory());
            const store = yield* makeOntologyReplica<Catalog>({
                client: httpClient("https://example.test/catalog", {
                    fetch: async (input, init) => cloud.api.fetch(new Request(input, init)),
                }),
                live: false,
            }).pipe(Effect.provideContext(clientPlatform));
            expect((yield* store.query(apps)).map((a) => a.id).sort()).toEqual([
                "documents",
                "guide",
                "issues",
                "music",
            ]);
            expect(store.view.ir.actionTypes).toHaveLength(0);
            const revisions = yield* store.query(releases);
            expect(revisions).toHaveLength(8);
            for (const revision of revisions) {
                const parsed = yield* Effect.promise(async () =>
                    verify(revision, await store.view.attachments.blob(revision.artifact))
                );
                expect(parsed.version).toEqual(revision.version);
            }
            const team = yield* makeOntologyReplica<Workspace>({
                client: localClient(cloud.team),
            }).pipe(Effect.provideContext(clientPlatform));
            expect(team.view.ir.actionTypes.map((a) => a.name).sort()).toEqual([
                "edit",
                "newDocument",
                "newIssue",
                "setDone",
            ]);
            expect(team.view.ir.actionTypes.find((a) => a.name === "edit")?.prediction?.edits).toHaveLength(
                1
            );
            const [first, second] = yield* team.query(documents, { readFrom: "replica" });
            const a = yield* team.open(first!.discussion);
            const b = yield* team.open(second!.discussion);
            yield* a.actions.post({ id: "greeting", text: "hello", time: 1 });
            expect(yield* a.query(messages)).toHaveLength(1);
            expect(yield* b.query(messages)).toEqual([]);
        }).pipe(Effect.provide(memory()), Effect.scoped, Effect.runPromise),
    15000
);
