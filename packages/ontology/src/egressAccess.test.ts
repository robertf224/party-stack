import { it } from "@effect/vitest";
import { queryData } from "@party-stack/ontology-backend";
import { makeHost, type BoundOntology } from "@party-stack/ontology-host";
import { compose, getObject, implementOntology, egress, schema as s } from "@party-stack/ontology-spec";
import { SourcedEgressReference } from "@party-stack/ontology-spec/effect";
import { compileQuery, queryBuilder } from "@party-stack/ontology-spec/query";
import {
    decodeGraph,
    encodeGraph,
    checkModuleInputs,
    guestAction,
} from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Schema } from "effect";
import { build, egressAuthority, egressAccessModule, generateMigration, provide } from "./module.js";

const origin = "https://reports.example";
const destination = egressAuthority(origin + "/reports");
const { access } = provide(egressAccessModule, { reviewers: ["reviewer"], destination });
const requests = compileQuery(
    queryBuilder<typeof access.ontology.Type>()
        .from({ row: "EgressRequest" })
        .select(({ row }) => ({ recipient: row.recipient, approved: row.approved, access: row.access })),
    { ir: access.ontology }
);
const decode = Schema.decodeUnknownSync(
    Schema.Array(
        Schema.Struct({
            recipient: Schema.String,
            approved: Schema.Boolean,
            access: Schema.optional(SourcedEgressReference),
        })
    )
);
const read = Effect.fnUntraced(function* (view: BoundOntology) {
    return decode(requests.unwrap(yield* queryData(view.backend, requests.document)));
});

const request = { name: "request", id: "request", parameters: {} };
const approve = { name: "approve", id: "approve", parameters: { recipient: "alice" } };

it.effect("a new reviewer cannot approve a request filed before their promotion", ({ expect }) =>
    Effect.gen(function* () {
        const host = yield* makeHost();
        yield* host.deploy("team", build(access));
        const before = yield* host.bind("team", access.ontology);
        const applicant = yield* before.get({ user: "alice" });
        yield* applicant.backend.applyAction(request);
        const promoted = provide(egressAccessModule, { reviewers: ["alice", "reviewer"], destination });
        const migrations = [generateMigration(access.ontology, promoted.access.ontology)];
        yield* host.deploy("team", build({ ...promoted.access, migrations }));
        const after = yield* host.bind("team", promoted.access.ontology);
        const reviewer = yield* after.get({ user: "alice" });
        expect(yield* read(reviewer)).toEqual([{ recipient: "alice", approved: false }]);
        expect((yield* Effect.flip(reviewer.backend.applyAction(approve))).kind).toBe("NotFound");
    }).pipe(
        Effect.scoped,
        Effect.provide(Platform.layer(MemoryRuntime.layer, { egress: { allow: [destination] } }))
    )
);

it.effect(
    "only the recipient can use a tenant grant and revocation invalidates open handles",
    ({ expect }) => {
        const sent: string[] = [];
        const platform = Platform.layer(MemoryRuntime.layer, {
            egress: {
                version: "1",
                allow: [destination],
                fetch: (request) =>
                    Effect.sync(() => {
                        sent.push(request.url);
                        return new Response();
                    }),
            },
        });
        return Effect.gen(function* () {
            const host = yield* makeHost();
            const graph = build(access);
            const install = Effect.fnUntraced(function* (tenant: string) {
                yield* host.deploy(tenant, graph);
                const binding = yield* host.bind(tenant, access.ontology);
                const recipient = yield* binding.get({ user: "alice" });
                const reviewer = yield* binding.get({ user: "reviewer" });
                const other = yield* binding.get({ user: "bob" });
                return { recipient, reviewer, other };
            });
            const { recipient, reviewer, other } = yield* install("one");
            const revoke = { ...approve, name: "revoke", id: "revoke" };
            // Extra parameters cannot request for someone else or skip review.
            const forged = { ...request, parameters: { recipient: "bob", approved: true } };
            yield* recipient.backend.applyAction(forged);
            expect(yield* read(reviewer)).toEqual([{ recipient: "alice", approved: false }]);
            expect(yield* read(recipient)).toEqual([{ recipient: "alice", approved: false }]);
            const denied = { ...request, id: "reviewer-request" };
            expect((yield* Effect.flip(reviewer.backend.applyAction(denied))).kind).toBe("NotFound");
            expect((yield* Effect.flip(recipient.backend.applyAction(approve))).kind).toBe("NotFound");
            expect((yield* Effect.flip(other.backend.applyAction(approve))).kind).toBe("NotFound");
            yield* reviewer.backend.applyAction(approve);
            expect(yield* read(reviewer)).toEqual([{ recipient: "alice", approved: true }]);
            expect(yield* read(other)).toEqual([]);
            const handle = (yield* read(recipient))[0]!.access!;
            expect((yield* Effect.flip(other.egress!.open(handle))).kind).toBe("NotFound");
            expect((yield* Effect.flip(reviewer.egress!.open(handle))).kind).toBe("NotFound");
            const second = yield* install("two");
            yield* second.recipient.backend.applyAction(request);
            yield* second.reviewer.backend.applyAction(approve);
            expect((yield* Effect.flip(second.recipient.egress!.open(handle))).kind).toBe("NotFound");
            const api = yield* recipient.egress!.open(handle);
            expect((yield* Effect.flip(api.fetch("/private"))).kind).toBe("InvalidRequest");
            expect((yield* Effect.flip(other.backend.applyAction(revoke))).kind).toBe("NotFound");
            yield* api.fetch("/reports/list");
            yield* reviewer.backend.applyAction(revoke);
            expect(yield* read(recipient)).toEqual([]);
            expect((yield* Effect.flip(api.fetch("/reports/list"))).kind).toBe("NotFound");
            expect((yield* Effect.flip(recipient.egress!.open(handle))).kind).toBe("NotFound");
            const independent = (yield* read(second.recipient))[0]!.access!;
            const secondApi = yield* second.recipient.egress!.open(independent);
            yield* secondApi.fetch("/reports/list");
            expect(sent).toEqual([origin + "/reports/list", origin + "/reports/list"]);
        }).pipe(Effect.scoped, Effect.provide(platform));
    }
);

it.effect("the issuer input and the platform must independently authorize delegation", ({ expect }) =>
    Effect.gen(function* () {
        expect(egressAccessModule.signature.imports).toContainEqual(
            expect.objectContaining({ name: "destination", type: { kind: "egressAuthorityReference" } })
        );
        const use = egress(origin + "/reports");
        expect(() =>
            checkModuleInputs(egressAccessModule.signature, { reviewers: ["alice"], destination: use })
        ).toThrow(/authority/);
        // @ts-expect-error a use-only dependency cannot be supplied as an issuer
        expect(() => provide(egressAccessModule, { reviewers: ["alice"], destination: use })).toThrow(
            /authority/
        );
        const smaller = egressAuthority(destination, { pathPrefix: "/reports/monthly" });
        expect(() => egressAuthority(smaller, { pathPrefix: "/reports" })).toThrow(/parent/);
        expect(() => egressAuthority(smaller, { methods: ["POST"] })).toThrow(/parent/);
        expect(() => egressAuthority(smaller, { webSocket: true })).toThrow(/parent/);
        const host = yield* makeHost();
        expect(yield* Effect.isFailure(host.plan("team", build(access)))).toBe(true);
    }).pipe(
        Effect.scoped,
        Effect.provide(Platform.layer(MemoryRuntime.layer, { egress: { allow: [egress(origin)] } }))
    )
);

it.live(
    "a property import shares the directory and follows grants without shipping the credential or the directory",
    ({ expect }) =>
        Effect.gen(function* () {
            const reports = s.ontology({
                id: "reports",
                user: s.string(),
                functions: {
                    download: s.functionSignature({ parameters: {}, returnType: s.string() }),
                    offline: s.functionSignature({ parameters: {}, returnType: s.string() }),
                },
                actionTypes: { deliver: s.actionType({ parameters: {}, returnType: s.string() }) },
            });
            const selected = {
                objectType: "EgressRequest",
                primaryKey: "alice",
                path: ["access"],
            } as const;
            const handler = implementOntology(reports, {
                functions: {
                    download: { imports: { reports: s.egressReference() }, run: { javascript: "download" } },
                    offline: { javascript: "offline" },
                },
                actionTypes: {
                    deliver: {
                        mode: "effect",
                        javascript: "deliver",
                        imports: { reports: s.egressReference() },
                    },
                },
            });
            const selection = getObject(access, "EgressRequest", "alice");
            // @ts-expect-error A boolean is not a network grant.
            expect(() => build(provide(handler, { reports: selection.approved }))).toThrow(/property/);
            // @ts-expect-error The key of EgressRequest is a string.
            const wrongKey = getObject(access, "EgressRequest", 4).access;
            expect(() => build(provide(handler, { reports: wrongKey }))).toThrow(/property/);
            const consumer = provide(handler, { reports: selection.access });
            const assembly = compose({ id: "workspace", imports: { access, consumer } });
            const graph = decodeGraph(encodeGraph(build(assembly)));
            const directory = graph.nodes[graph.root]!.imports.access!.target;
            const client = graph.nodes[graph.root]!.imports.consumer!.target;
            expect(graph.nodes[client]!.imports.reports).toMatchObject({
                target: directory,
                source: selected,
            });
            expect(Object.keys(graph.nodes)).toHaveLength(3);
            const handlers = implementOntology(reports, {
                functions: {
                    offline: (_, { env }) => Object.keys(env).join(","),
                    download: {
                        imports: { reports: s.egressReference() },
                        run: async (_, { env, egress }) => {
                            expect(Object.keys(env)).toEqual(["reports"]);
                            const api = await egress.open(env.reports);
                            return (await api.fetch("/reports/list")).text();
                        },
                    },
                },
            });
            const host = yield* makeHost({
                loadJavaScript: () =>
                    Effect.succeed({
                        download: handlers.functions.download.run,
                        offline: handlers.functions.offline,
                        deliver: guestAction(async (_, ctx) => {
                            const grant = await ctx.egress.open(ctx.env.reports!);
                            return (await grant.fetch("/reports/list")).text();
                        }),
                    }),
            });
            const plan = yield* host.plan("workspace", graph);
            const consumerPlan = plan.nodes.find((n) => n.id === client)!;
            expect(consumerPlan.imports.reports).toMatchObject({ node: directory, source: selected });
            expect(consumerPlan.functions?.download?.imports).toEqual({
                reports: expect.objectContaining({ kind: "egressReference" }),
            });
            expect(consumerPlan.functions?.offline?.imports).toBeUndefined();
            expect(consumerPlan.actionTypes?.deliver).toMatchObject({
                imports: { reports: { kind: "egressReference" } },
            });
            yield* host.deploy(plan);
            const binding = yield* host.bind("workspace", assembly.ontology);
            const alice = (yield* binding.get({ user: "alice" })).backend;
            const aliceRead = alice.executeFunction("download", {});
            const deliver = (id: string) => alice.applyAction({ id, name: "deliver", parameters: {} });
            expect(yield* alice.executeFunction("offline", {})).toBe("");
            const reviewer = (yield* binding.get({ user: "reviewer" })).backend;
            yield* alice.applyAction(request);
            expect(yield* Effect.isFailure(aliceRead)).toBe(true);
            yield* reviewer.applyAction(approve);
            expect(yield* aliceRead).toBe("ok");
            expect((yield* deliver("approved")).result).toBe("ok");
            expect(yield* Effect.isFailure(reviewer.executeFunction("download", {}))).toBe(true);
            yield* reviewer.applyAction({ ...approve, id: "revoke", name: "revoke" });
            expect(yield* Effect.isFailure(aliceRead)).toBe(true);
            expect(yield* Effect.isFailure(deliver("revoked"))).toBe(true);
            expect(yield* alice.executeFunction("offline", {})).toBe("");
            yield* alice.applyAction({ ...request, id: "request2" });
            yield* reviewer.applyAction({ ...approve, id: "approve2" });
            expect(yield* aliceRead).toBe("ok");
        }).pipe(
            Effect.scoped,
            Effect.provide(
                Platform.layer(MemoryRuntime.layer, {
                    egress: {
                        allow: [destination],
                        version: "1",
                        fetch: () => Effect.succeed(new Response("ok")),
                    },
                })
            )
        )
);
