import { it } from "@effect/vitest";
import { queryData } from "@party-stack/ontology-backend";
import { makeHost, type BoundOntology } from "@party-stack/ontology-host";
import { SourcedEgressReference } from "@party-stack/ontology-spec/effect";
import { compileQuery, queryBuilder } from "@party-stack/ontology-spec/query";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Schema } from "effect";
import { build, egress, egressAccessModule, generateMigration, provide } from "./module.js";

const origin = "https://reports.example";
const destination = egress(origin + "/reports");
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
        Effect.provide(Platform.layer(MemoryRuntime.layer, { egress: { allow: [origin] } }))
    )
);

it.effect(
    "only the recipient can use a tenant grant and revocation invalidates open handles",
    ({ expect }) => {
        const sent: string[] = [];
        const platform = Platform.layer(MemoryRuntime.layer, {
            egress: {
                version: "1",
                allow: [origin],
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
