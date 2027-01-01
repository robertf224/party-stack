import { it } from "@effect/vitest";
import { readObjects } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeHost } from "@party-stack/ontology-host";
import { serve } from "@party-stack/ontology-server/http";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import {
    build,
    ingress,
    ingressAccessModule,
    ingressAuthority,
    provide,
    publishedIngress,
} from "./module.js";

const root = ingressAuthority("https://forms.example", {
    countries: ["US", "CA"],
    methods: ["GET", "POST"],
    webSocket: true,
});
const tenant = ingressAuthority(root, {
    pathPrefix: "/blue",
    countries: ["US"],
    methods: ["GET"],
    webSocket: false,
});
const { access, site } = provide(ingressAccessModule, { listener: tenant, reviewers: ["ops"] });
const graph = build(access);
const apply = (name: string, parameters: Record<string, unknown>) => ({
    name,
    parameters,
    id: crypto.randomUUID(),
});

it.effect(
    "a reviewer publishes exactly the requested release, audience and publisher until revocation",
    ({ expect }) =>
        Effect.gen(function* () {
            const host = yield* makeHost();
            yield* host.deploy("publications", graph);
            const directory = yield* host.bind("publications", access.ontology);
            const alice = directory.get({ user: "alice" });
            const reviewer = directory.get({ user: "ops" });
            const other = directory.get({ user: "other" });
            const author = (yield* alice).backend;
            const admin = (yield* reviewer).backend;
            const release = graph.id;
            const request = () => apply("request", { release });
            expect(
                (yield* Effect.flip(
                    author.applyAction(apply("request", { release, publisher: "other", approved: true }))
                )).kind
            ).toBe("ValidationFailed");
            expect((yield* Effect.flip(admin.applyAction(request()))).kind).toBe("NotFound");
            yield* author.applyAction(request());
            const rows = objectSubset("Publication");
            expect((yield* readObjects((yield* other).backend, rows)).rows).toHaveLength(0);
            const current = yield* readObjects(admin, rows);
            const id = String(current.rows[0]!.key);
            expect(current.rows).toHaveLength(1);
            const decision = { request: id };
            expect((yield* Effect.flip(author.applyAction(apply("approve", decision)))).kind).toBe(
                "NotFound"
            );
            const input = { site, request: id, release };
            const publication = publishedIngress(alice, input);
            let opens = 0;
            const fetch = () => {
                opens++;
                return new Response("hello");
            };
            const http = yield* serve(root, {
                "/blue/:id": { fetch, publication },
                "/green/:id": { fetch, publication },
            });
            const get = (color = "blue", country = "US") =>
                http(new Request(root.origin + "/" + color + "/form"), { country });
            expect((yield* get()).status).toBe(403);
            yield* admin.applyAction(apply("approve", decision));
            expect(yield* publishedIngress(other, input)).toBeUndefined();
            expect(yield* publishedIngress(reviewer, input)).toBeUndefined();
            expect(yield* publishedIngress(alice, { ...input, release: "different" })).toBeUndefined();
            expect(yield* publishedIngress(alice, { ...input, site: ingress(root) })).toBeUndefined();
            expect((yield* get("green")).status).toBe(403);
            expect((yield* get("blue", "CA")).status).toBe(403);
            const allowed = yield* get();
            expect(allowed.status).toBe(200);
            expect(yield* Effect.promise(() => allowed.text())).toBe("hello");
            const pending = yield* get();
            yield* admin.applyAction(apply("revoke", decision));
            expect((yield* get()).status).toBe(403);
            expect(yield* Effect.promise(() => pending.text().catch(() => ""))).toBe("");
            yield* author.applyAction(request());
            const replacement = String((yield* readObjects(admin, rows)).rows[0]!.key);
            expect(replacement).not.toBe(id);
            yield* admin.applyAction(apply("approve", { request: replacement }));
            expect((yield* get()).status).toBe(403);
            expect(opens).toBe(2);
        }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
);
