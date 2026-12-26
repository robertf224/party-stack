import { it } from "@effect/vitest";
import { schema as s } from "@party-stack/ontology-spec";
import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { bindInvocation, CurrentInvocation, functionEgress } from "./invocation.js";

it.effect("the grant and its transaction reader keep one locator even when a handler mutates the input", () =>
    Effect.gen(function* () {
        const policy = s.ontology({ id: "local" });
        const seen: unknown[] = [];
        const invocation: NonNullable<Effect.Success<typeof CurrentInvocation>> = {
            receiptAccess: "view",
            receiptScope: "caller",
            context: {},
            imports: {},
            openEgress: (ref, read) =>
                Effect.succeed({
                    webSocket: () => Effect.die("unexpected socket"),
                    fetch: () =>
                        Effect.gen(function* () {
                            seen.push(ref.source?.objectType, (yield* read!(policy))?.key);
                            return new Response("ok");
                        }),
                }),
        };
        const { egress } = yield* bindInvocation(
            invocation,
            {},
            policy,
            (ref) => () => Effect.sync(() => ({ key: ref.source?.primaryKey }))
        );
        const source = { objectType: "Account", primaryKey: "1", property: "egress" };
        const remote = yield* egress
            .open({ egress: "saved", source })
            .pipe(Effect.provideService(CurrentInvocation, invocation));
        yield* remote.fetch("/first");
        source.primaryKey = "2";
        source.objectType = "Other";
        yield* remote.fetch("/second");
        expect(seen).toEqual(["Account", "1", "Account", "1"]);
    })
);

it.effect("a code grant follows one property even when a new field uses the same egress slot", () =>
    Effect.gen(function* () {
        const ir = s.ontology({
            id: "directory",
            objectTypes: {
                Account: s.objectType({
                    primaryKey: "id",
                    properties: {
                        id: s.string(),
                        api: s.egressReference("saved"),
                        admin: s.egressReference("saved"),
                    },
                }),
            },
        });
        const dispatched: string[] = [];
        const invocation: NonNullable<Effect.Success<typeof CurrentInvocation>> = {
            receiptAccess: "view",
            receiptScope: "caller",
            context: {},
            imports: {},
            openEgress: (ref) =>
                Effect.sync(() => {
                    dispatched.push(ref.source!.property);
                    return {
                        webSocket: () => Effect.die("unexpected socket"),
                        fetch: () => Effect.die("unexpected fetch"),
                    };
                }),
        };
        const restrict = functionEgress(ir, [{ objectType: "Account", property: "api" }]);
        yield* restrict(
            Effect.gen(function* () {
                const current = yield* CurrentInvocation;
                const open = (property: string, egress = "saved") =>
                    current!.openEgress!({
                        egress,
                        source: { objectType: "Account", primaryKey: "1", property },
                    });
                expect(yield* Effect.isFailure(open("admin"))).toBe(true);
                expect(yield* Effect.isFailure(open("api", "other"))).toBe(true);
                yield* open("api");
            }).pipe(Effect.scoped)
        ).pipe(Effect.provideService(CurrentInvocation, invocation));
        expect(dispatched).toEqual(["api"]);
    })
);
