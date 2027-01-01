import { readObjects } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { test, expect } from "vite-plus/test";
import { openFoundryTracker } from "./foundry";

test("the composited tracker reads renamed profile fields only from Admin and retains the native action surface", () =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const seen: string[] = [];
                const backend = yield* openFoundryTracker({
                    baseUrl: "https://foundry.example",
                    ontologyId: "ontology",
                    context: { user: "alex" },
                    watch: false,
                    egress: {
                        createWebSocket: () => Effect.die("Unexpected websocket"),
                        fetch: (input: RequestInfo | URL) =>
                            Effect.sync(() => {
                                const url = new Request(input).url;
                                seen.push(url);
                                return Response.json({
                                    data: [
                                        {
                                            id: "alex",
                                            username: "hidden",
                                            givenName: "Alex",
                                            attributes: { secret: "private" },
                                        },
                                    ],
                                });
                            }),
                    },
                });
                const request = objectSubset("User");
                const result = yield* readObjects(backend, request);
                expect(result.rows).toEqual([
                    {
                        key: "alex",
                        value: {
                            id: "alex",
                            givenName: "Alex",
                            avatar: { id: expect.stringContaining("foundry-user-profile:") },
                        },
                    },
                ]);
                expect(seen.map((url) => new URL(url).pathname)).toEqual(["/api/v2/admin/users"]);
                expect(backend.refresh?.(request)?.pollIntervalMs).toBe(60_000);
                expect(backend.refresh?.(objectSubset("Issue"))).toBeUndefined();
                expect(backend.actionCapabilities?.map((a) => a.name)).toContain("createIssue");
            })
        ).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
    ));
