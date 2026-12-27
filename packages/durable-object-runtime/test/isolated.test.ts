import { makeHost } from "@party-stack/ontology-host";
import { nodeContract, decodeGraph } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { env } from "cloudflare:workers";
import { Effect } from "effect";
import { expect, it } from "vite-plus/test";
import { workerExecutor } from "../src/executor.js";
import source from "../temp/isolated.graph?raw";

it("a packaged function can query a packaged adapter with a separate worker for each principal", async () => {
    const seen: string[] = [];
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const graph = decodeGraph(source);
                const host = yield* makeHost({
                    egress: {
                        directory: {
                            origin: "https://directory.example",
                            version: "1",
                            fetch: (request, grant) =>
                                Effect.sync(() => {
                                    expect(request.url).toBe("https://directory.example/api/me");
                                    const name = String(grant.principal.user);
                                    seen.push(name);
                                    return new Response("profile-" + name);
                                }),
                        },
                    },
                });
                yield* host.deploy("team", graph);
                const binding = yield* host.bind("team", nodeContract(graph).ontology);
                for (const user of ["alice", "ben", "alice"]) {
                    const view = yield* binding.get({ user });
                    expect(yield* view.backend.executeFunction("lookup", {})).toBe(
                        user + " saw profile-" + user
                    );
                }
                expect(seen).toEqual(["alice", "ben", "alice"]);
            })
        ).pipe(
            Effect.provide(
                Platform.layer(MemoryRuntime.layer, {
                    executor: workerExecutor({ loader: env.LOADER, compatibilityDate: "2026-08-27" }),
                })
            )
        )
    );
}, 20000);
