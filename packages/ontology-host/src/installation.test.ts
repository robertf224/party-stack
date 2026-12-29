import { it } from "@effect/vitest";
import { implementation, schema as s } from "@party-stack/ontology-spec";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { makeHost } from "./index.js";

const app = s.ontology({
    id: "service",
    functions: { status: s.functionSignature({ parameters: {}, returnType: s.string() }) },
});
const graph = build(
    implementation({
        ontology: app,
        functions: { status: { javascript: "export const status = () => 'ready'" } },
    })
);
const platform = Platform.layer(MemoryRuntime.layer);
const credential = (key: string) => ({
    credential: new Request("https://host.example/install", { headers: { authorization: "Bearer " + key } }),
});
it.effect("only a current authenticated installer can activate the reviewed release", ({ expect }) =>
    Effect.gen(function* () {
        const sessions = new Map([
            ["Bearer ticket-a", "alice"],
            ["Bearer ticket-b", "bob"],
        ]);
        let allowed = true;
        let loads = 0;
        let duringLoad: () => void = () => {};
        const host = yield* makeHost({
            installation: {
                authenticate: (request: Request) =>
                    Effect.succeed(sessions.get(request.headers.get("authorization") ?? "")),
                authorize: (user, plan, operation) =>
                    Effect.sync(() => {
                        expect(plan.installedBy).toBe(user);
                        expect(Object.isFrozen(plan)).toBe(true);
                        return allowed && plan.name === "notes" && (operation === "plan" || user === "alice");
                    }),
            },
            loadJavaScript: () =>
                Effect.sync(() => {
                    loads++;
                    duringLoad();
                    return { status: () => "ready" };
                }),
        });
        const alice = credential("ticket-a");
        const bob = credential("ticket-b");
        const forged = { user: "alice" } as never;
        for (const invalid of [undefined, credential("made-up"), forged]) {
            expect((yield* Effect.flip(host.plan("notes", graph, invalid))).kind).toBe("Unauthenticated");
            expect((yield* Effect.flip(host.deploy("notes", graph, invalid))).kind).toBe("Unauthenticated");
        }
        expect((yield* Effect.flip(host.deploy("elsewhere", graph, alice))).kind).toBe("Forbidden");
        const plan = yield* host.plan("notes", graph, alice);
        expect(JSON.stringify(plan)).not.toContain("ticket");
        expect((yield* Effect.flip(host.deploy({ ...plan }, alice))).kind).toBe("InvalidConfiguration");
        expect((yield* Effect.flip(host.deploy(plan, bob))).kind).toBe("Forbidden");
        expect((yield* Effect.flip(host.deploy("notes", graph, bob))).kind).toBe("Forbidden");
        allowed = false;
        expect((yield* Effect.flip(host.deploy(plan, alice))).kind).toBe("Forbidden");
        expect(loads).toBe(0);
        allowed = true;
        duringLoad = () => {
            allowed = false;
        };
        expect((yield* Effect.flip(host.deploy(plan, alice))).kind).toBe("Forbidden");
        allowed = true;
        duringLoad = () => {
            sessions.delete("Bearer ticket-a");
        };
        expect((yield* Effect.flip(host.deploy(plan, alice))).kind).toBe("Unauthenticated");
        expect(yield* Effect.isFailure(host.current("notes"))).toBe(true);
        duringLoad = () => {};
        sessions.set("Bearer renewed", "alice");
        const installed = yield* host.deploy(plan, credential("renewed"));
        expect(installed).toMatchObject({ installedBy: "alice", release: plan.release, changed: true });
        expect(JSON.stringify(installed)).not.toContain("renewed");
    }).pipe(Effect.scoped, Effect.provide(platform))
);
it.effect("bootstrap cannot impersonate an installer through an untyped caller", ({ expect }) =>
    Effect.gen(function* () {
        const host = yield* makeHost();
        expect((yield* Effect.flip(host.deploy("notes", graph, { user: "alice" } as never))).kind).toBe(
            "Unauthenticated"
        );
    }).pipe(Effect.scoped, Effect.provide(platform))
);
