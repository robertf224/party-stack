import { it } from "@effect/vitest";
import { readObjects, queryData } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { compileQuery, queryBuilder, contains, eq as same, and } from "@party-stack/ontology-spec/query";
import { eq, field, inArray } from "@party-stack/ontology-storage";
import { Effect } from "effect";
import { foundryConnectivityOntology, foundrySources, makeFoundryConnectivityBackend } from "./index.js";
import type { ConnectionEgress } from "@party-stack/connect";

const baseUrl = "https://foundry.example";
const source = { rid: "ri.magritte..source.weather", origin: "https://weather.example" };
const other = { rid: "ri.magritte.main.source.second", origin: source.origin };
const a = "ri.network..policy.first";
const b = "ri.network..policy.second";
const path = "/api/v2/connectivity/connections/" + source.rid;
const coordinator = "/magritte-coordinator/api";
const restrictions = coordinator + "/code-resource-source-import/sources";
const policyPath = coordinator + "/source-store/v2/sources/" + source.rid;
const definition = (policies: string[] = []) => ({
    rid: source.rid,
    worker: { type: "foundryWorker", networkEgressPolicyRids: policies },
    exportSettings: { exportsEnabled: false, exportEnabledWithoutMarkingsValidation: false },
    configuration: {
        type: "rest",
        domains: [{ scheme: "HTTPS", host: "weather.example", port: 443, auth: { secret: "private" } }],
    },
    unrelated: "private",
});
const permissions = (on: boolean) => ({
    results: {
        [source.rid]: {
            enabled: [
                { type: "computeModule" },
                ...(on ? [{ type: "stemmaRepository", stemmaRepository: {} }] : []),
            ],
        },
    },
});
const update = (expected: string[], policies: string[]) => ({
    id: "change",
    name: "setSourceEgressPolicies",
    parameters: { source: source.rid, expected, policies },
});
const toggle = (name: string, enabled: boolean) => ({
    id: "change",
    name,
    parameters: { source: source.rid, enabled },
});

function fake(...responses: unknown[]) {
    const calls: Request[] = [];
    const egress: ConnectionEgress = {
        fetch: (input) =>
            Effect.sync(() => {
                const req = new Request(input);
                if (req.redirect !== "error" || new URL(req.url).origin !== baseUrl)
                    throw new Error("Unexpected target");
                calls.push(req);
                if (!responses.length) throw new Error("Unexpected network request");
                const next = responses.shift();
                if (next instanceof Error) throw next;
                return next instanceof Response ? next : Response.json(next);
            }),
        createWebSocket: () => Effect.die("Unexpected socket"),
    };
    return { calls, options: { baseUrl, egress, sources: [source] } };
}
const all = objectSubset("Source");
const body = (request: Request) => Effect.promise<unknown>(() => request.json());

it.effect(
    "administer the release's exact source directory without disclosing grants, credentials or unrelated sources",
    ({ expect }) =>
        Effect.gen(function* () {
            const { options, calls } = fake(definition([b, a]), permissions(true));
            expect(foundrySources.ontology).toEqual(foundryConnectivityOntology);
            const backend = yield* makeFoundryConnectivityBackend({ ...options, sources: [source, other] });
            const result = yield* readObjects(
                backend,
                objectSubset("Source", {
                    where: inArray(field("rid"), [source.rid, source.rid, "ri.magritte..source.foreign"]),
                })
            );
            expect(result.rows).toEqual([
                {
                    key: source.rid,
                    value: {
                        ...source,
                        policyRids: [a, b],
                        exportsEnabled: false,
                        repositoryImportsEnabled: true,
                    },
                },
            ]);
            expect(calls.map((c) => [c.method, c.url])).toEqual([
                ["GET", baseUrl + path],
                ["PUT", baseUrl + restrictions + "/usage-restrictions/bulk"],
            ]);
            expect(yield* body(calls[1]!)).toEqual({ sourceRids: [source.rid] });
            expect(
                (yield* readObjects(backend, objectSubset("Source", { where: eq(field("rid"), "missing") })))
                    .rows
            ).toEqual([]);
            expect(calls).toHaveLength(2);
        })
);

it.effect(
    "write the reviewed policy set and re-read it without sending secret values, exports or import settings",
    ({ expect }) =>
        Effect.gen(function* () {
            const { options, calls } = fake(
                definition([a]),
                { updatedSource: { secret: "private" } },
                definition([b, a]),
                definition([b, a]),
                definition([a, b]),
                {},
                definition()
            );
            const backend = yield* makeFoundryConnectivityBackend(options);
            expect(backend.supportsIdempotency).toBe(false);
            const input = update([a], [b, a]);
            expect(yield* backend.applyAction(input)).toEqual({
                operationId: "change",
                outcome: "committed",
                affected: [{ objectType: "Source", keys: [source.rid] }],
            });
            expect(input.parameters.policies).toEqual([b, a]);
            yield* backend.applyAction(update([a, b], [b, a]));
            yield* backend.applyAction(update([b, a], []));
            expect(calls.map((c) => c.method)).toEqual(["GET", "PUT", "GET", "GET", "GET", "PUT", "GET"]);
            expect(calls[1]!.url).toBe(baseUrl + policyPath);
            const patch = (updatedNetworkEgresses: string[]) => ({
                patchRuntimePlatformRequest: {
                    type: "patchCloudRuntimePlatform",
                    patchCloudRuntimePlatform: {
                        updatedNetworkEgresses,
                        secretsToUpdate: {},
                        removedSecrets: [],
                    },
                },
            });
            expect(yield* body(calls[1]!)).toEqual(patch([a, b]));
            expect(yield* body(calls[5]!)).toEqual(patch([]));
        })
);

it.effect(
    "a competing review in the same backend cannot overwrite a change from an older view",
    ({ expect }) =>
        Effect.gen(function* () {
            const { options, calls } = fake(definition(), {}, definition([a]), definition([a]));
            const backend = yield* makeFoundryConnectivityBackend(options);
            const outcomes = yield* Effect.all(
                [backend.applyAction(update([], [a])), Effect.flip(backend.applyAction(update([], [b])))],
                { concurrency: "unbounded" }
            );
            expect(outcomes[0]).toMatchObject({ outcome: "committed" });
            expect(outcomes[1]).toMatchObject({ kind: "Conflict", actionOutcome: "not-committed" });
            expect(calls.map((c) => c.method)).toEqual(["GET", "PUT", "GET", "GET"]);
        })
);

it.effect("only the selected permission changes, without turning off markings validation", ({ expect }) =>
    Effect.gen(function* () {
        for (const enabled of [true, false]) {
            const prior = definition([a]);
            prior.exportSettings.exportsEnabled = !enabled;
            const updated = definition([a]);
            updated.exportSettings.exportsEnabled = enabled;
            const { options, calls } = fake(
                prior,
                permissions(!enabled),
                {},
                permissions(enabled),
                prior,
                new Response(null, { status: 204 }),
                updated
            );
            const backend = yield* makeFoundryConnectivityBackend(options);
            yield* backend.applyAction(toggle("setSourceRepositoryImports", enabled));
            const repo = [{ type: "stemmaRepository", stemmaRepository: {} }];
            expect(calls[2]!.url).toBe(baseUrl + restrictions + "/" + source.rid + "/usage-restrictions");
            expect(calls[2]!.method).toBe("PUT");
            expect(yield* body(calls[2]!)).toEqual({
                toEnable: enabled ? repo : [],
                toRestrict: enabled ? [] : repo,
            });
            yield* backend.applyAction(toggle("setSourceExports", enabled));
            expect(calls[5]!.url).toBe(baseUrl + path + "/updateExportSettings");
            expect(calls[5]!.method).toBe("POST");
            expect(yield* body(calls[5]!)).toEqual({
                exportSettings: { exportsEnabled: enabled, exportEnabledWithoutMarkingsValidation: false },
            });
            expect(calls).toHaveLength(7);
        }
    })
);

it.effect(
    "an invalid request, an unreviewed source or a changed domain cannot initiate a write",
    ({ expect }) =>
        Effect.gen(function* () {
            const changed = definition([a]);
            changed.configuration.domains[0]!.host = "another.example";
            const expanded = definition();
            expanded.configuration.domains.push({ ...changed.configuration.domains[0]! });
            const unsafe = definition();
            unsafe.exportSettings.exportEnabledWithoutMarkingsValidation = true;
            const { options, calls } = fake(changed, expanded, { ...definition(), rid: other.rid }, unsafe);
            const backend = yield* makeFoundryConnectivityBackend(options);
            for (const parameters of [
                { source: other.rid, expected: [], policies: [a] },
                { source: source.rid + "/../other", expected: [], policies: [a] },
                { source: source.rid, expected: [], policies: [a], token: "unexpected" },
                { source: source.rid, policies: [a] },
                { source: source.rid, expected: [b, b], policies: [a] },
                { source: source.rid, expected: [], policies: [a, a] },
                { source: source.rid, expected: [], policies: [" "] },
            ]) {
                expect(
                    yield* Effect.flip(backend.applyAction({ ...update([], []), parameters }))
                ).toMatchObject({ actionOutcome: "not-committed" });
            }
            expect(calls).toHaveLength(0);
            for (const change of [
                update([a], []),
                toggle("setSourceRepositoryImports", true),
                toggle("setSourceExports", true),
            ]) {
                expect(yield* Effect.flip(backend.applyAction(change))).toMatchObject({
                    kind: "InvalidResponse",
                    actionOutcome: "not-committed",
                });
            }
            expect(yield* Effect.flip(backend.applyAction(toggle("setSourceExports", true)))).toMatchObject({
                kind: "NotImplemented",
                actionOutcome: "not-committed",
            });
            expect(calls.map((c) => c.method)).toEqual(["GET", "GET", "GET", "GET"]);
        })
);
it.effect("keep write rejection separate from ambiguous delivery and hide server diagnostics", ({ expect }) =>
    Effect.gen(function* () {
        const denied = () => Response.json({ errorName: "sensitive", message: "private" }, { status: 403 });
        const { options, calls } = fake(
            denied(),
            definition(),
            denied(),
            definition(),
            new Error("private"),
            definition(),
            new Response("private", { status: 503 }),
            definition(),
            {},
            denied(),
            definition(),
            {},
            definition(),
            definition(),
            {},
            definition([a])
        );
        const backend = yield* makeFoundryConnectivityBackend(options);
        for (const outcome of [
            "not-committed",
            "not-committed",
            "unknown",
            "unknown",
            "unknown",
            "unknown",
        ]) {
            const e = yield* Effect.flip(backend.applyAction(update([], [a])));
            expect(e).toMatchObject({ actionOutcome: outcome, retryable: false });
            expect(JSON.stringify(e)).not.toMatch(/private|sensitive/);
        }
        expect(yield* backend.applyAction(update([], [a]))).toMatchObject({ outcome: "committed" });
        expect(calls.filter((c) => c.method === "PUT")).toHaveLength(6);
    })
);
it.effect(
    "reject ambiguous installations and never materialize missing settings as an empty directory",
    ({ expect }) =>
        Effect.gen(function* () {
            const { options, calls } = fake(definition(), { results: {} }, definition([a, a]));
            for (const invalid of [
                { ...options, baseUrl: "http://foundry.example" },
                { ...options, sources: [source, source] },
                { ...options, sources: [{ ...source, rid: "../fake" }] },
                { ...options, sources: [{ ...source, origin: source.origin + "/api" }] },
                { ...options, sources: [{ ...source, origin: "https://user@weather.example" }] },
            ]) {
                expect(yield* Effect.flip(makeFoundryConnectivityBackend(invalid))).toMatchObject({
                    kind: "InvalidConfiguration",
                });
            }
            const limited = yield* makeFoundryConnectivityBackend({
                ...options,
                sources: [source, other],
                maxUnboundedRows: 1,
            });
            expect(yield* Effect.flip(readObjects(limited, all))).toMatchObject({ kind: "NotImplemented" });
            expect(calls).toHaveLength(0);
            const backend = yield* makeFoundryConnectivityBackend(options);
            expect(yield* Effect.flip(readObjects(backend, all))).toMatchObject({ kind: "InvalidResponse" });
            expect(yield* Effect.flip(readObjects(backend, all))).toMatchObject({ kind: "InvalidResponse" });
            expect(calls).toHaveLength(3);
        })
);
it.effect(
    "bound permissions reads to one hundred sources and preserve each source's own decision",
    ({ expect }) =>
        Effect.gen(function* () {
            const sources = Array.from({ length: 101 }, (_, i) => ({ ...source, rid: source.rid + i }));
            const group = (start: number, end: number, allowed: boolean) => ({
                results: Object.fromEntries(
                    sources
                        .slice(start, end)
                        .map(({ rid }) => [rid, permissions(allowed).results[source.rid]])
                ),
            });
            const { options, calls } = fake(
                ...sources.map(({ rid }) => ({ ...definition(), rid })),
                group(0, 100, false),
                group(100, 101, true)
            );
            const backend = yield* makeFoundryConnectivityBackend({ ...options, sources });
            const result = yield* readObjects(backend, all);
            expect(result.rows.map((r) => r.value.repositoryImportsEnabled)).toEqual([
                ...Array.from({ length: 100 }, () => false),
                true,
            ]);
            expect(calls).toHaveLength(103);
            expect(yield* body(calls[101]!)).toEqual({ sourceRids: sources.slice(0, 100).map((s) => s.rid) });
            expect(yield* body(calls[102]!)).toEqual({ sourceRids: [sources[100]!.rid] });
        })
);

it.effect(
    "ordinary queries find sources using a policy, preserving residual filters after a keyed read",
    ({ expect }) =>
        Effect.gen(function* () {
            const { options, calls } = fake(
                definition([a]),
                { ...definition([b]), rid: other.rid },
                { results: { ...permissions(true).results, [other.rid]: { enabled: [] } } },
                definition([a]),
                permissions(false)
            );
            const backend = yield* makeFoundryConnectivityBackend({ ...options, sources: [source, other] });
            const q = queryBuilder<typeof foundryConnectivityOntology.Type>();
            const affected = compileQuery(
                {
                    sources: q
                        .from({ s: "Source" })
                        .where(({ s }) => contains(s.policyRids, b))
                        .select(({ s }) => ({ rid: s.rid, origin: s.origin })),
                },
                { ir: foundryConnectivityOntology }
            ).document;
            expect(yield* queryData(backend, affected)).toEqual({ sources: [other] });
            const enabled = compileQuery(
                {
                    sources: q
                        .from({ s: "Source" })
                        .where(({ s }) =>
                            and(same(s.rid, source.rid), same(s.repositoryImportsEnabled, true))
                        )
                        .select(({ s }) => ({ rid: s.rid })),
                },
                { ir: foundryConnectivityOntology }
            ).document;
            expect(yield* queryData(backend, enabled)).toEqual({ sources: [] });
            expect(calls).toHaveLength(5);
        })
);
