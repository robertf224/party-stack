import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { implementOntology, schema as s } from "@party-stack/ontology-spec";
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
            const graph = build(implementOntology(s.ontology({ id: "office" })));
            const sessions = new Map([
                ["ticket-a", "alice"],
                ["ticket-b", "bob"],
            ]);
            const authenticate = (credential: string) => Effect.succeed(sessions.get(credential));
            let current = "ticket-b";
            let canPublish = true;
            const hosting = localTarget({
                deployment: "office",
                dataDirectory,
                credential: Effect.sync(() => current),
                host: {
                    publication: {
                        authenticate,
                        authorize: (user, release) =>
                            Effect.succeed(canPublish && user === "alice" && release === graph.id),
                    },
                    installation: {
                        authenticate,
                        authorize: () => Effect.succeed(true),
                    },
                },
            });
            const plan = Effect.scoped(hosting.review(graph));
            expect(yield* Effect.flip(plan)).toMatchObject({ kind: "Forbidden" });
            // Even an installer with valid credentials cannot find the rejected release.
            expect(yield* Effect.flip(Effect.scoped(hosting.deploy(graph, "stale")))).toMatchObject({
                kind: "NotFound",
            });
            current = "revoked";
            expect(yield* Effect.flip(plan)).toMatchObject({ kind: "Unauthenticated" });
            current = "ticket-a";
            const proposal = yield* plan;
            expect(JSON.stringify(proposal)).not.toContain(current);
            expect(proposal.plan).toMatchObject({ release: graph.id, installedBy: "alice" });
            const deploy = Effect.scoped(hosting.deploy(graph, proposal.review));
            canPublish = false;
            current = "ticket-b";
            expect(yield* Effect.flip(deploy)).toMatchObject({ kind: "Conflict" });
            current = "revoked";
            expect(yield* Effect.flip(deploy)).toMatchObject({ kind: "Unauthenticated" });
            current = "ticket-a";
            expect(yield* deploy).toEqual({ id: graph.id, changed: true });
            expect(yield* Effect.flip(deploy)).toMatchObject({ kind: "Conflict" });
            expect(yield* Effect.flip(plan)).toMatchObject({ kind: "Forbidden" });
            canPublish = true;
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
