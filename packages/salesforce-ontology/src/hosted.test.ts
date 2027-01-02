import { connectModule } from "@party-stack/connect/server";
import { queryData, readObjects } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeHost } from "@party-stack/ontology-host";
import { loadTrustedJavaScript } from "@party-stack/ontology-host/node";
import { egressAuthority } from "@party-stack/ontology-spec";
import {
    provide,
    Type,
    schema as s,
    type EgressReference,
    type OntologyIR,
} from "@party-stack/ontology-spec";
import { eq, literal, user, sub, selectField, field } from "@party-stack/ontology-spec/query/ir";
import { build, module } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Fiber } from "effect";
import { expect, test } from "vite-plus/test";
import { makeSalesforceBackend } from "./connect.js";

const text = (name: string) => ({ name, displayName: name, type: Type.string({}) });
const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Lead",
            displayName: "Lead",
            pluralDisplayName: "Leads",
            primaryKey: "Id",
            properties: [text("Id"), text("LastName"), text("Company")],
        },
    ],
    actionTypes: [
        {
            name: "createLead",
            displayName: "Create lead",
            meta: { salesforce: { kind: "crud", objectType: "Lead", operation: "create" } },
            parameters: [text("LastName"), text("Company")],
        },
    ],
};

const instanceUrl = "https://forms.example.my.salesforce.com";
const clientId = "consumer-key";
const serviceUser = "connect";
const tokenPath = "/services/oauth2/token";
const data = "/services/data/v65.0";
const credential = Symbol();
const lead = { LastName: "Example", Company: "Demo" };
const form = { name: "createLead", id: "submit-1", parameters: lead };
// The installer chooses public settings and principals. A secret is never
// an input to the graph. The publisher fixes the endpoints and grant.
const intake = module({
    imports: {
        serviceUser: s.string(),
        admin: s.objectReference("User"),
        instanceUrl: s.string(),
        clientId: s.string(),
    },
    exports: { connections: s.ontologyReference() },
    build({ serviceUser, admin, instanceUrl, clientId }) {
        const { connections } = provide(connectModule, {
            manage: eq(user(), literal(admin)),
            useShared: eq(user(), literal("forms")),
            egress: {
                submit: {
                    objectType: "OAuthConnection",
                    serviceInstance: "org",
                    pathPrefix: data,
                    methods: ["GET", "POST"],
                },
            },
            serviceUser,
            instances: [
                {
                    id: "org",
                    service: "salesforce",
                    title: "Salesforce",
                    instanceUrl,
                    oauth: { token: tokenPath, authentication: "client_secret_post" },
                },
            ],
            applications: [
                {
                    id: "intake",
                    title: "Lead intake",
                    flow: "client-credentials",
                    serviceInstance: "org",
                    clientId,
                },
            ],
        });
        return { connections };
    },
});
const { connections } = provide(intake, { serviceUser, admin: "owner", instanceUrl, clientId });

test("a shared external client app signs actual Salesforce adapter queries and submissions without exposing its token", async () => {
    const requests: { path: string; auth: string | null; body: string }[] = [];
    const grants: URLSearchParams[] = [];
    const secret = "synthetic-secret";
    const barrier = (participants = 1) => {
        let open!: () => void;
        const done = new Promise<void>((resolve) => {
            open = resolve;
        });
        return {
            done,
            arrive() {
                if (--participants === 0) open();
                return done;
            },
        };
    };
    const burst = 8;
    let reject: { auth: string; together: ReturnType<typeof barrier> } | undefined;
    const refreshing = barrier();
    const continueRenewal = barrier();
    let expireRead = true,
        expireWrite = false;
    const network = {
        allow: [egressAuthority(instanceUrl, { methods: ["GET", "POST"] })],
        version: "test",
        fetch: (request: Request) =>
            Effect.promise(async () => {
                expect(new URL(request.url).origin).toBe(instanceUrl);
                expect(request.credentials).toBe("omit");
                expect(request.redirect).toBe("manual");
                const { pathname: path } = new URL(request.url);
                const body = new TextDecoder().decode(await request.arrayBuffer());
                if (path === tokenPath) {
                    const fields = new URLSearchParams(body);
                    grants.push(fields);
                    if (grants.length === 5) {
                        await refreshing.arrive();
                        await continueRenewal.done;
                    }
                    if (fields.has("scope"))
                        return Response.json({ error: "invalid_scope" }, { status: 400 });
                    // No refresh token or expires_in in a typical response.
                    return Response.json({
                        access_token: "token-" + grants.length,
                        token_type: "Bearer",
                        scope: "api",
                        instance_url: instanceUrl,
                        issued_at: "1700000000000",
                    });
                }
                requests.push({ path, auth: request.headers.get("Authorization"), body });
                if (
                    path === data + "/query" &&
                    reject &&
                    request.headers.get("Authorization") === reject.auth
                ) {
                    await reject.together.arrive();
                    return Response.json([{ message: "expired", errorCode: "INVALID_SESSION_ID" }], {
                        status: 401,
                    });
                }
                if (path === data + "/query" && !expireRead)
                    return Response.json({ done: true, records: [], totalSize: 0 });
                if (path === data + "/sobjects/Lead" && !expireWrite)
                    return Response.json(
                        { success: true, errors: [], id: "00Q000000000001" },
                        { status: 201 }
                    );
                expireRead = false;
                return Response.json([{ message: "expired", errorCode: "INVALID_SESSION_ID" }], {
                    status: 401,
                });
            }),
    };
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const host = yield* makeHost({
                    loadJavaScript: loadTrustedJavaScript,
                    installation: {
                        authenticate: (s: symbol) =>
                            Effect.succeed(s === credential ? serviceUser : undefined),
                        authorize: () => Effect.succeed(true),
                    },
                });
                yield* host.deploy("intake", build(connections), { credential });
                const binding = yield* host.bind("intake", connections.ontology);
                const admin = (yield* binding.get({ user: "owner" })).backend;
                const clientSecret = yield* admin.encrypted!.encrypt!({
                    actionType: "configureOAuthSecret",
                    parameter: "clientSecret",
                    value: secret,
                });
                yield* admin.applyAction({
                    name: "configureOAuthSecret",
                    id: "key",
                    parameters: { applicationId: "intake", clientSecret },
                });
                const result = yield* Effect.result(
                    admin.applyAction({
                        name: "connectClientCredentials",
                        id: "login",
                        parameters: { applicationId: "intake" },
                    })
                );
                expect(grants[0]?.has("scope")).toBe(false);
                if (result._tag === "Failure") return yield* result.failure;
                const connection = (result.success.result as { connectionId: string }).connectionId;
                const consent = (allow: string[]) =>
                    admin.applyAction({
                        name: "setOAuthAccess",
                        id: crypto.randomUUID(),
                        parameters: { connection, allow },
                    });
                yield* consent(["submit"]);
                const service = yield* binding.get({ user: "forms" });
                const account = queryData(service.backend, {
                    select: [
                        sub("rows", {
                            from: { source: { objectType: "OAuthConnection" }, binding: "account" },
                            where: eq(field("account", "id"), literal(connection)),
                            select: [selectField("access", field("account", "access"))],
                        }),
                    ],
                });
                const read = Effect.gen(function* () {
                    const { rows } = yield* account;
                    expect(rows).toHaveLength(1);
                    expect(JSON.stringify(rows)).not.toMatch(/token-1|synthetic-secret|ciphertext/);
                    return (rows as [{ access: { submit: EgressReference } }])[0].access.submit;
                });
                const handle = yield* read;
                expect(handle.source?.primaryKey).toBe(connection);
                const viewer = yield* binding.get({ user: "applicant" });
                expect(yield* Effect.isFailure(viewer.egress!.open(handle))).toBe(true);
                const egress = yield* service.egress!.open(handle);
                const backend = yield* makeSalesforceBackend({
                    ir,
                    instanceUrl,
                    apiVersion: "65.0",
                    egress,
                    context: {},
                });
                expect((yield* readObjects(backend, objectSubset("Lead"))).rows).toEqual([]);
                expect((yield* backend.applyAction(form)).affected).toEqual([
                    { objectType: "Lead", keys: ["00Q000000000001"] },
                ]);
                expect(requests.map((r) => [r.path, r.auth])).toEqual([
                    [data + "/query", "Bearer token-1"],
                    [data + "/query", "Bearer token-2"],
                    [data + "/sobjects/Lead", "Bearer token-2"],
                ]);
                expect(JSON.parse(requests[2]!.body)).toEqual(lead);
                // Even after renewing a credential, a lost write must not be replayed.
                expireWrite = true;
                expect(yield* Effect.isFailure(backend.applyAction({ ...form, id: "submit-2" }))).toBe(true);
                expect(requests).toHaveLength(4);
                expect(grants).toHaveLength(3);
                // Two separately opened handles for the same shared account
                // see the same expired grant. Only the issuer may renew it.
                const parallel = yield* (yield* binding.get({ user: "forms" })).egress!.open(handle);
                // Hold each expired response until every reader has used
                // that credential. No timing assumptions about the scheduler.
                const together = (n: number) =>
                    Effect.forEach(
                        Array.from({ length: n }, (_, i) => (i % 2 ? parallel : egress)),
                        (access) =>
                            Effect.result(
                                access.fetch(data + "/query").pipe(Effect.map((res) => res.status))
                            ),
                        { concurrency: "unbounded" }
                    );
                reject = { auth: "Bearer token-3", together: barrier(burst) };
                const batch = yield* together(burst);
                expect(batch.map((r) => (r._tag === "Success" ? r.success : r.failure.kind))).toEqual(
                    Array(burst).fill(200)
                );
                expect(grants).toHaveLength(4);
                expect(requests.filter((r) => r.auth === "Bearer token-3")).toHaveLength(burst);
                expect(requests.filter((r) => r.auth === "Bearer token-4")).toHaveLength(burst);
                // Replace the approval while renewal is pending. Neither
                // the exchange owner nor the waiter may use the new grant.
                reject = { auth: "Bearer token-4", together: barrier(2) };
                const pending = yield* Effect.forkScoped(together(2));
                yield* Effect.promise(() => refreshing.done);
                yield* consent([]);
                yield* consent(["submit"]);
                const fresh = yield* read;
                expect(fresh.grant).not.toBe(handle.grant);
                yield* Effect.promise(() => continueRenewal.arrive());
                expect((yield* Fiber.join(pending)).map((r) => r._tag)).toEqual(["Failure", "Failure"]);
                expect(requests.filter((r) => r.auth === "Bearer token-5")).toHaveLength(0);
                for (const grant of grants)
                    expect(Object.fromEntries(grant)).toEqual({
                        client_id: clientId,
                        client_secret: secret,
                        grant_type: "client_credentials",
                    });
                expect(yield* Effect.isFailure(backend.applyAction({ ...form, id: "submit-3" }))).toBe(true);
                expect(requests).toHaveLength(6 + burst * 2);
                expect(grants).toHaveLength(5);
                expect(yield* read).toEqual(fresh);
                const next = yield* service.egress!.open(fresh);
                expect((yield* next.fetch(data + "/query")).status).toBe(200);
                expect(requests.at(-1)?.auth).toBe("Bearer token-5");
            })
        ).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer, { egress: network })))
    );
}, 15_000);
