import { connectModule } from "@party-stack/connect/server";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { egressProvider, makeHost } from "@party-stack/ontology-host";
import { loadTrustedJavaScript } from "@party-stack/ontology-host/node";
import { Type, type EgressReference, type OntologyIR } from "@party-stack/ontology-spec";
import { eq, literal, user, sub, selectField, field } from "@party-stack/ontology-spec/query/ir";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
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
            logic: [],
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
const { connections } = connectModule({
    serviceUser,
    manage: eq(user(), literal("owner")),
    useShared: eq(user(), literal("forms")),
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
        { id: "intake", title: "Lead intake", flow: "client-credentials", serviceInstance: "org", clientId },
    ],
    egress: {
        submit: {
            objectType: "OAuthConnection",
            serviceInstance: "org",
            pathPrefix: data,
            methods: ["GET", "POST"],
        },
    },
});

test("a shared external client app signs actual Salesforce adapter queries and submissions without exposing its token", async () => {
    const requests: { path: string; auth: string | null; body: string }[] = [];
    const grants: URLSearchParams[] = [];
    const secret = "synthetic-secret";
    let expireRead = true,
        expireWrite = false;
    const network = egressProvider("org", {
        origin: instanceUrl,
        version: "test",
        fetch: (request) =>
            Effect.promise(async () => {
                const { pathname: path } = new URL(request.url);
                const body = new TextDecoder().decode(await request.arrayBuffer());
                if (path === tokenPath) {
                    const fields = new URLSearchParams(body);
                    grants.push(fields);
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
    });
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const host = yield* makeHost({
                    providers: [network],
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
                        id: "allow-" + allow.join(),
                        parameters: { connection, allow },
                    });
                yield* consent(["submit"]);
                const service = yield* binding.get({ user: "forms" });
                const { rows } = yield* service.backend.query({
                    select: [
                        sub("rows", {
                            from: { source: { objectType: "OAuthConnection" }, binding: "account" },
                            where: eq(field("account", "id"), literal(connection)),
                            select: [selectField("access", field("account", "access"))],
                        }),
                    ],
                });
                expect(rows).toHaveLength(1);
                expect(JSON.stringify(rows)).not.toMatch(/token-1|synthetic-secret|ciphertext/);
                const handle = (rows as [{ access: { submit: EgressReference } }])[0].access.submit;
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
                expect((yield* backend.query(objectSubset("Lead"))).rows).toEqual([]);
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
                for (const grant of grants)
                    expect(Object.fromEntries(grant)).toEqual({
                        client_id: clientId,
                        client_secret: secret,
                        grant_type: "client_credentials",
                    });
                yield* consent([]);
                expect(yield* Effect.isFailure(backend.applyAction({ ...form, id: "submit-3" }))).toBe(true);
                expect(requests).toHaveLength(4);
                expect(grants).toHaveLength(3);
            })
        ).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
    );
}, 15_000);
