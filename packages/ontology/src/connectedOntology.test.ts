import { connectSchema } from "@party-stack/connect/spec";
import { makeOntologyBackend } from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { makeHost, type Provider } from "@party-stack/ontology-host";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { schema as s } from "@party-stack/ontology-spec";
import { queryBuilder, related } from "@party-stack/ontology-spec/query";
import { and, context, eq, field, literal, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
import { Effect, Layer } from "effect";
import { expect, test } from "vite-plus/test";
import { createOntologyReplica } from "./live/OntologyReplica.js";
import { localClient } from "./local.js";
import { build, compose, defineModule, provide } from "./module.js";

const crm = s.ontology({
    id: "crm",
    objectTypes: {
        Account: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), name: s.string() },
        }),
    },
});
// The workspace owns forms and its Connect inventory. Only the connected
// ontology is opened separately. No session material is part of the handle.
const workspace = s.ontology({
    id: "workspace",
    context: { type: s.struct({ tenant: s.string(), user: s.string() }) },
    objectTypes: {
        ...connectSchema.objectTypes,
        ExternalSessionConnection: s.objectType({
            primaryKey: "id",
            properties: {
                ...connectSchema.objectTypes.ExternalSessionConnection.fields,
                target: s.ontologyReference(crm),
            },
        }),
        Form: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), connectionId: s.objectReference("ExternalSessionConnection") },
        }),
    },
    linkTypes: [
        {
            source: { objectType: "Form", name: "forms", displayName: "Forms" },
            target: {
                objectType: "ExternalSessionConnection",
                name: "connection",
                displayName: "Connection",
            },
            foreignKey: "connectionId",
            cardinality: "many",
        },
    ],
    policy: {
        objects: {
            select: [
                sub("forms", {
                    from: { source: { objectType: "Form" }, binding: "form" },
                    select: ["id", "connectionId"].map((p) => selectField(p, field("form", p))),
                }),
                sub("connections", {
                    from: { source: { objectType: "ExternalSessionConnection" }, binding: "c" },
                    where: and(
                        eq(field("c", "userId"), context("user")),
                        eq(field("c", "status"), literal("active"))
                    ),
                    select: ["id", "title", "target"].map((p) => selectField(p, field("c", p))),
                }),
            ],
        },
    },
});
const accounts = defineModule({ ontology: crm, provider: { name: "crm", version: "1" } });
const application = defineModule({
    ontology: workspace,
    key: ["tenant"],
    references: [accounts],
    provider: { name: "workspace", version: "1" },
});

const query = queryBuilder<typeof workspace.Type>();
const forms = query.from({ form: "Form" }).select(({ form }) => ({
    id: form.id,
    connection: query
        .from({ c: related(form, "connection") })
        .select(({ c }) => ({
            title: c.title,
            target: c.target,
        }))
        .first(),
}));
const customers = queryBuilder<typeof crm.Type>().from({ customer: "Account" });

// A module above the workspace can re-export its connection property. It
// gets the same caller-filtered row, and delegates opening to the owner.
const composed = provide(compose({ ontology: { ...workspace, policy: undefined }, imports: { workspace } }), {
    workspace: application,
});

test.each([
    ["workspace", application],
    ["composition", composed],
] as const)(
    "a %s selects a form's target and opens the remote ontology only on demand",
    async (_, module) => {
        const connection = {
            id: "session-1",
            serviceInstance: "service",
            userId: "alice",
            title: "Contacts",
            sessionId: "private-session",
            status: "active",
            target: { ontology: "crm", id: "session-1" },
        };
        const rows: Record<string, { id: string; [field: string]: unknown }[]> = {
            Form: [{ id: "form", connectionId: connection.id }],
            ExternalSessionConnection: [connection],
            Account: [{ id: "account", name: "Alpine" }],
        };
        const opened: unknown[] = [];
        const provider: Provider = {
            version: "1",
            open: ({ ontology, partition, principal, reference }) =>
                Effect.sync(() => {
                    if (ontology.id === "crm") opened.push([principal.tenant, principal.user, reference?.id]);
                    return makeOntologyBackend({
                        ir: ontology,
                        name: ontology.id!,
                        sourceId: partition.namespace,
                        networks: [],
                        supportsIdempotency: false,
                        scan: (request) =>
                            compileObjectSubset(ontology, request).pipe(
                                Effect.map(({ objectType, query }) => ({
                                    rows: evaluateQuery(
                                        (rows[objectType] ?? []).map((value) => ({ key: value.id, value })),
                                        query ?? {}
                                    ),
                                    complete: true,
                                }))
                            ),
                        applyAction: () => Effect.die("read only"),
                        executeFunction: () => Effect.die("unexpected function"),
                    });
                }),
        };
        const client = localClient(
            Effect.gen(function* () {
                const platform = yield* Layer.build(Runtimes.layer(MemoryRuntime.layer));
                const host = yield* makeHost({
                    authorize: () => Effect.succeed(true),
                    providers: { workspace: provider, crm: provider },
                }).pipe(Effect.provideContext(platform));
                yield* host.deploy("app", build(module));
                const app = yield* host.bind("app", workspace);
                return yield* makeOntologyServer({ bind: () => app.get({ tenant: "one", user: "alice" }) });
            })
        );
        const app = await createOntologyReplica<typeof workspace.Type>({ client, live: false });
        try {
            const result = await app.query(forms);
            expect(result).toEqual([
                {
                    id: "form",
                    connection: {
                        title: "Contacts",
                        target: {
                            ...connection.target,
                            source: {
                                objectType: "ExternalSessionConnection",
                                primaryKey: connection.id,
                                property: "target",
                            },
                        },
                    },
                },
            ]);
            expect(JSON.stringify(app.ir)).not.toContain("sessionId");
            expect(opened).toEqual([]);
            const ref = result[0]!.connection!.target;
            const remote = await app.ontologies.open(ref, crm);
            expect(await remote.query(customers)).toEqual(rows.Account);
            expect(opened.length).toBeGreaterThan(0);
            for (const call of opened) expect(call).toEqual(["one", "alice", connection.id]);
            connection.status = "inactive";
            const count = opened.length;
            await expect(remote.query(customers)).rejects.toBeDefined();
            await expect(app.ontologies.open(ref)).rejects.toBeDefined();
            expect(opened).toHaveLength(count);
        } finally {
            await app.cleanup();
        }
    },
    10000
);
