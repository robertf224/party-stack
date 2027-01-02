import { makeOntologyReplica } from "@party-stack/ontology";
import { localClient } from "@party-stack/ontology/local";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Layer, Stream } from "effect";
import { expect, test } from "vite-plus/test";
import { documentById, type Workspace } from "./model";
import { bindReader } from "./reader";
import { sampleCloud } from "./sample";

test("reader props track one document and only its edit intent is accepted", async () => {
    const memory = () => Platform.layer(MemoryRuntime.layer);
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const cloud = yield* sampleCloud();
                const device = yield* Layer.build(memory());
                const team = yield* makeOntologyReplica<Workspace>({
                    client: localClient(cloud.team),
                    writes: { defaultVisibility: "optimistic" },
                }).pipe(Effect.provideContext(device));
                const other = () => team.query(documentById, { inputs: { id: "notes" } });
                const before = yield* other();
                expect(before).toHaveLength(1);
                const reader = bindReader(team, "morning");
                const next = yield* Stream.toPull(reader.frames);
                const [initial] = yield* next;
                expect(Object.keys(initial!).sort()).toEqual(["body", "title"]);
                for (const msg of [
                    { type: "edit", body: "test", id: "notes" },
                    { type: "delete" },
                    { type: "edit", body: 3 },
                ]) {
                    expect((yield* Effect.result(reader.receive(msg)))._tag).toBe("Failure");
                }
                expect(yield* team.replica.outbox.entries).toHaveLength(0);
                const body = "Edited on a different renderer.\n☀️";
                const id = yield* reader.receive({ type: "edit", body });
                expect(yield* next).toEqual([{ ...initial, body }]);
                yield* team.replica.outbox.wait(id);
                expect(yield* other()).toEqual(before);
                const missing = yield* Stream.toPull(bindReader(team, "does-not-exist").frames);
                expect(yield* missing).toEqual([null]);
            }).pipe(Effect.provide(memory()), Effect.timeout(4000))
        )
    );
});
