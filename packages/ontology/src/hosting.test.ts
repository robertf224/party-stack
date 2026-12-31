import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { implementation, schema as s } from "@party-stack/ontology-spec";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, FileSystem } from "effect";
import { localTarget } from "./module-node.js";

it.live(
    "the SDK stages a linked deployment and confirms the same review across fresh authenticated sessions",
    ({ expect }) =>
        Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const dataDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "ontology-hosting-sdk-" });
            const graph = build(implementation(s.ontology({ id: "office" })));
            const sessions = new Map([
                ["ticket-a", "alice"],
                ["ticket-b", "bob"],
            ]);
            let current = "ticket-a";
            const hosting = localTarget({
                deployment: "office",
                dataDirectory,
                credential: Effect.sync(() => current),
                host: {
                    installation: {
                        authenticate: (credential: string) => Effect.succeed(sessions.get(credential)),
                        authorize: () => Effect.succeed(true),
                    },
                },
            });
            const plan = Effect.scoped(hosting.review(graph));
            const proposal = yield* plan;
            expect(JSON.stringify(proposal)).not.toContain(current);
            expect(proposal.plan).toMatchObject({ release: graph.id, installedBy: "alice" });
            const deploy = Effect.scoped(hosting.deploy(graph, proposal.review));
            current = "ticket-b";
            expect(yield* Effect.flip(deploy)).toMatchObject({ kind: "Conflict" });
            current = "revoked";
            expect(yield* Effect.flip(deploy)).toMatchObject({ kind: "Unauthenticated" });
            current = "ticket-a";
            expect(yield* deploy).toEqual({ id: graph.id, changed: true });
            expect(yield* Effect.flip(deploy)).toMatchObject({ kind: "Conflict" });
            const next = yield* plan;
            expect(next.review).not.toBe(proposal.review);
            expect(yield* Effect.scoped(hosting.deploy(graph, next.review))).toEqual({
                id: graph.id,
                changed: false,
            });
        }).pipe(
            Effect.scoped,
            Effect.provide(NodeFileSystem.layer),
            Effect.provide(Platform.layer(MemoryRuntime.layer))
        ),
    15_000
);
