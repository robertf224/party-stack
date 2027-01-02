import { it } from "@effect/vitest";
import { supportsActionRetry } from "@party-stack/ontology-backend";
import { implementOntology, schema as s } from "@party-stack/ontology-spec";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Result, Schema } from "effect";
import { hostingOntology, makeHost, openHosting } from "./index.js";

const graph = build(implementOntology(s.ontology({ id: "notes" })));
const reviewOf = Schema.decodeUnknownSync(Schema.Struct({ review: Schema.String }));

it.effect("the hosting action registers exactly the reviewed release under a live credential", ({ expect }) =>
    Effect.gen(function* () {
        const sessions = new Map([
            ["first-ticket", "alice"],
            ["renewed-ticket", "alice"],
            ["second-ticket", "bob"],
        ]);
        let authorized = true;
        const host = yield* makeHost({
            installation: {
                authenticate: (credential: string) => Effect.sync(() => sessions.get(credential)),
                authorize: (_, _plan, operation) => Effect.succeed(operation === "plan" || authorized),
            },
        });
        const target = { name: "workspace", release: yield* host.publish(graph) };
        const view = yield* openHosting(host, "first-ticket");
        expect(view.ir).toBe(hostingOntology);
        expect(view.context).toEqual({});
        expect(supportsActionRetry(view.backend, "deploy")).toBe(false);
        const proposal = yield* view.backend.executeFunction("plan", target);
        expect(JSON.stringify(proposal)).not.toContain("first-ticket");
        expect(proposal).toMatchObject({ plan: { ...target, installedBy: "alice", expected: null } });
        const { review } = reviewOf(proposal);
        const deploy = (caller: typeof view, changes = {}) =>
            caller.backend.applyAction({
                name: "deploy",
                id: "confirm",
                parameters: { ...target, review, ...changes },
            });
        for (const invalid of [
            { release: graph },
            { for: null },
            { user: "other" },
            { credential: "first-ticket" },
            { plan: proposal },
        ])
            expect((yield* Effect.flip(deploy(view, invalid))).kind).toBe("InvalidRequest");
        const other = yield* openHosting(host, "second-ticket");
        expect((yield* Effect.flip(deploy(other))).kind).toBe("Conflict");
        expect((yield* Effect.flip(deploy(view, { name: "another" }))).kind).toBe("Conflict");
        authorized = false;
        expect((yield* Effect.flip(deploy(view))).kind).toBe("Forbidden");
        authorized = true;
        sessions.delete("first-ticket");
        expect((yield* Effect.flip(deploy(view))).kind).toBe("Unauthenticated");
        expect((yield* Effect.flip(host.current("workspace"))).kind).toBe("NotFound");
        const renewed = yield* openHosting(host, "renewed-ticket");
        const results = yield* Effect.all([Effect.result(deploy(renewed)), Effect.result(deploy(renewed))], {
            concurrency: 2,
        });
        const registered = yield* host.current("workspace");
        expect(registered).toMatchObject({ ...target, installedBy: "alice", generation: 1 });
        expect(results.filter(Result.isSuccess).map((r) => r.success)).toEqual([
            { operationId: "confirm", outcome: "committed", result: { ...registered, changed: true } },
        ]);
        expect(results.filter(Result.isFailure).map((r) => r.failure.kind)).toEqual(["Conflict"]);
        expect((yield* Effect.flip(deploy(renewed))).kind).toBe("Conflict");
    }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
);
