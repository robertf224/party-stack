import { queryData, readObjects, BackendError } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeHost, openHosting, openRegistry, type BoundOntology } from "@party-stack/ontology-host";
import { mount, serve } from "@party-stack/ontology-server/http";
import { egressAuthority, ingressAuthority } from "@party-stack/ontology-spec";
import { SourcedEgressReference, SourcedOntologyReference } from "@party-stack/ontology-spec/effect";
import { coalesce, eq, user, literal, field, sub, selectField } from "@party-stack/ontology-spec/query/ir";
import { decodeGraph, nodeContract } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { env } from "cloudflare:workers";
import { Effect, Schema } from "effect";
import { expect, it } from "vite-plus/test";
import { workerExecutor } from "../src/executor.js";

const data = "/services/data/v65.0";
const describe = {
    name: "Lead",
    label: "Lead",
    labelPlural: "Leads",
    queryable: true,
    createable: true,
    updateable: true,
    deletable: true,
    fields: ["Id", "LastName", "Company"].map((name) => ({
        name,
        label: name,
        type: name === "Id" ? "id" : "string",
        createable: name !== "Id",
        updateable: name !== "Id",
        nillable: false,
        defaultedOnCreate: false,
        autoNumber: false,
        calculated: false,
        picklistValues: [],
    })),
};
const formValues = { LastName: "Sample", Company: "Demo" };
const apply = (app: BoundOntology, name: string, parameters: Record<string, unknown>) =>
    app.backend
        .applyAction({ name, parameters, id: crypto.randomUUID() })
        .pipe(Effect.mapError((error) => new Error(name + " failed with " + error.kind)));
const attach = Effect.fnUntraced(function* (operator: BoundOntology, owner: BoundOntology, login: unknown) {
    const { connectionId } = Schema.decodeUnknownSync(Schema.Struct({ connectionId: Schema.String }))(login);
    yield* apply(operator, "setOAuthAccess", { connection: connectionId, allow: ["api"] });
    const result = yield* queryData(owner.backend, {
        select: [
            sub("connections", {
                from: { source: { objectType: "OAuthConnection" }, binding: "a" },
                where: eq(field("a", "id"), literal(connectionId)),
                select: [selectField("access", field("a", "access"))],
            }),
        ],
    });
    const [account] = Schema.decodeUnknownSync(
        Schema.Array(
            Schema.Struct({
                access: Schema.Struct({ api: SourcedEgressReference }),
            })
        )
    )(result.connections);
    yield* apply(owner, "useAccount", { connector: "sales", api: account!.access.api });
    return apply(operator, "setOAuthAccess", { connection: connectionId, allow: [] });
});
it("a separately installed Salesforce adapter uses personal and shared Connect grants", async () => {
    const target = Effect.fnUntraced(function* (app: BoundOntology, name: string) {
        // One persisted definition can be used by any member, including one
        // who has no account yet. Never fall back to a more privileged grant.
        const result = yield* queryData(app.backend, {
            select: [
                sub("forms", {
                    from: { source: { objectType: "Form" }, binding: "f" },
                    where: eq(field("f", "id"), literal(name)),
                    select: [
                        sub("targets", {
                            from: { source: { objectType: "Target" }, binding: "t" },
                            where: eq(field("t", "owner"), coalesce(field("f", "shared"), user())),
                            select: [selectField("data", field("t", "data"))],
                        }),
                    ],
                }),
            ],
        });
        expect(JSON.stringify(result)).not.toMatch(/Bearer|ciphertext|access_token|synthetic-secret|oauth2/);
        const [form] = Schema.decodeUnknownSync(
            Schema.Array(
                Schema.Struct({
                    targets: Schema.Array(Schema.Struct({ data: SourcedOntologyReference })),
                })
            )
        )(result.forms);
        return form?.targets[0]?.data;
    });
    const calls: string[] = [];
    const exchanges: { client: string | null; grant: string | null; secret: boolean; pkce: boolean }[] = [];
    const submissions: { auth: string | null; input: unknown }[] = [];
    const fetch = (request: Request) =>
        Effect.promise(async () => {
            const { pathname: path, origin } = new URL(request.url);
            expect(origin).toBe("https://forms.example.my.salesforce.com");
            calls.push(path);
            const auth = request.headers.get("authorization");
            if (path === "/services/oauth2/token") {
                const body = new URLSearchParams(new TextDecoder().decode(await request.arrayBuffer()));
                const client = body.get("client_id");
                exchanges.push({
                    client,
                    grant: body.get("grant_type"),
                    secret: body.get("client_secret") === "synthetic-secret",
                    pkce: !!body.get("code_verifier"),
                });
                return Response.json({ token_type: "Bearer", access_token: body.get("code") ?? client });
            }
            if (path === "/services/oauth2/userinfo") return Response.json({ sub: auth!.split(" ")[1] });
            if (path === data + "/sobjects/Lead/describe") return Response.json(describe);
            if (path === data + "/query") return Response.json({ done: true, records: [], totalSize: 0 });
            if (path === data + "/sobjects/Lead" && request.method === "POST") {
                submissions.push({ auth, input: await request.json() });
                return Response.json({ success: true, errors: [], id: "00Q000000000001" }, { status: 201 });
            }
            throw new Error("Unexpected Salesforce request: " + path);
        });
    await Effect.runPromise(
        Effect.gen(function* () {
            const bundles = env as unknown as { SALESFORCE_GRAPH: string; SALESFORCE_ADAPTER: string };
            const graph = decodeGraph(bundles.SALESFORCE_GRAPH);
            const approved = decodeGraph(bundles.SALESFORCE_ADAPTER).id;
            const host = yield* makeHost({
                publication: {
                    authenticate: (proof: string) =>
                        Effect.succeed(proof === "publish" ? "author" : undefined),
                    authorize: (user, release) => Effect.succeed(user === "author" && release === approved),
                },
                installation: {
                    authenticate: (proof: string) =>
                        Effect.succeed(proof === "install" ? "issuer" : undefined),
                    authorize: () => Effect.succeed(true),
                },
            });
            const plan = yield* host.plan("intake", graph, { credential: "install" });
            const router = plan.nodes.find((n) => n.id === graph.root)!.router!;
            expect(router.ontology).toBe("office");
            yield* host.deploy(plan, { credential: "install" });
            const installed = yield* host.bind("intake", nodeContract(graph).ontology);
            // The server has the reviewed graph and an authentication boundary.
            // No Connect imports, callback parser or customer adapter code here.
            const sessionA = crypto.randomUUID();
            const sessionB = crypto.randomUUID();
            const sessions = new Map<string, string>([
                [sessionA, "alice"],
                [sessionB, "bob"],
            ]);
            const http = yield* serve(
                ingressAuthority("https://forms.example", { methods: ["POST", "GET"] }),
                {
                    "/": mount(router, ({ request }) => {
                        const user = sessions.get(request.headers.get("authorization") ?? "");
                        return user
                            ? installed.get({ user })
                            : Effect.fail(
                                  new BackendError({
                                      operation: "authenticate",
                                      kind: "Unauthenticated",
                                      retryable: false,
                                      message: "Invalid session.",
                                  })
                              );
                    }),
                }
            );
            const operator = yield* installed.get({ user: "issuer" });
            const alice = yield* installed.get({ user: "alice" });
            const bob = yield* installed.get({ user: "bob" });
            const signIn = Effect.fnUntraced(function* (owner: BoundOntology, code: string, session: string) {
                const redirectUrl = "https://forms.example/callback";
                const start = yield* apply(owner, "beginAuthorization", {
                    applicationId: "personal",
                    redirectUrl,
                });
                const { id } = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(start.result);
                const url = redirectUrl + "?code=" + code + "&state=" + id;
                expect((yield* http(new Request(url))).status).toBe(401);
                const callback = () => http(new Request(url, { headers: { authorization: session } }));
                const finish = yield* callback();
                expect(finish.status).toBe(200);
                const result = yield* Effect.promise(() => finish.json());
                expect(Object.keys(result as object)).toEqual(["connectionId"]);
                // A browser refresh cannot exchange a one-time code twice.
                const retry = yield* callback();
                expect(yield* Effect.promise(() => retry.json())).toEqual(result);
                return yield* attach(operator, owner, result);
            });
            // Publish a real customer bundle after the application is running.
            // A separate installer must approve it for this particular application.
            const registry = yield* openRegistry(host, "publish");
            const attachment = { id: "salesforce-graph" };
            const published = yield* registry.backend.applyAction({
                name: "publish",
                id: crypto.randomUUID(),
                parameters: { release: approved, graph: attachment },
                attachmentUploads: [{ attachment, blob: new Blob([bundles.SALESFORCE_ADAPTER]) }],
            });
            expect(published.result).toBe(approved);
            const installer = yield* openHosting(host, "install");
            const targetRelease = {
                name: "lead-connector",
                release: Schema.decodeUnknownSync(Schema.String)(published.result),
                for: { deployment: "intake" },
            };
            const proposal = yield* installer.backend.executeFunction("plan", targetRelease);
            const { review } = Schema.decodeUnknownSync(Schema.Struct({ review: Schema.String }))(proposal);
            const confirmed = yield* apply(installer, "deploy", { ...targetRelease, review });
            const { name, release, generation } = Schema.decodeUnknownSync(
                Schema.Struct({
                    name: Schema.String,
                    release: Schema.String,
                    generation: Schema.Int,
                })
            )(confirmed.result);
            expect(release).toBe(targetRelease.release);
            const registration = { id: "sales", deployment: { name, release, generation } };
            expect(yield* Effect.isFailure(apply(alice, "register", registration))).toBe(true);
            yield* apply(operator, "register", registration);
            const choices = yield* readObjects(alice.backend, objectSubset("Connector"));
            expect(choices.rows.map((row) => row.value)).toEqual([{ id: "sales" }]);
            for (const applicationId of ["office", "personal"]) {
                const clientSecret = yield* operator.backend.encrypted!.encrypt!({
                    actionType: "configureOAuthSecret",
                    parameter: "clientSecret",
                    value: "synthetic-secret",
                });
                yield* apply(operator, "configureOAuthSecret", { applicationId, clientSecret });
            }
            const login = yield* apply(operator, "connectClientCredentials", { applicationId: "office" });
            const revokeShared = yield* attach(operator, operator, login.result);
            const revokeAlice = yield* signIn(alice, "A", sessionA);
            expect(yield* target(bob, "personal")).toBeUndefined();
            yield* signIn(bob, "B", sessionB);
            const personal = { client: "personal", grant: "authorization_code", secret: true, pkce: true };
            expect(exchanges).toEqual([
                { client: "office", grant: "client_credentials", secret: true, pkce: false },
                personal,
                personal,
            ]);
            const a = yield* target(alice, "personal");
            const b = yield* target(bob, "personal");
            const team = yield* target(alice, "shared");
            expect(team).toEqual(yield* target(bob, "shared"));
            expect(new Set([a!.id, b!.id, team!.id]).size).toBe(3);
            expect(calls.some((p) => p.startsWith(data))).toBe(false);
            expect(yield* Effect.isFailure(bob.open(a!))).toBe(true);
            expect(calls.some((p) => p.startsWith(data))).toBe(false);

            const submit = Effect.fnUntraced(function* (app: BoundOntology, ref: NonNullable<typeof team>) {
                const crm = yield* app.open(ref);
                expect(crm.ir.objectTypes.map((o) => o.name)).toEqual(["Lead"]);
                expect(crm.ir.actionTypes.map((a) => a.name)).toEqual(["createLead"]);
                expect((yield* readObjects(crm.backend, objectSubset("Lead"))).rows).toEqual([]);
                expect((yield* apply(crm, "createLead", formValues)).affected).toEqual([
                    { objectType: "Lead", keys: ["00Q000000000001"] },
                ]);
                return crm;
            });
            const first = yield* submit(alice, a!);
            const reopened = yield* alice.open(a!);
            expect(first.backend.requestBudget?.concurrency).toBe(1);
            expect(reopened.backend.requestBudget).toBe(first.backend.requestBudget);
            const second = yield* submit(bob, b!);
            const shared = yield* submit(alice, team!);
            const other = yield* submit(bob, team!);
            expect(shared.replicaIdentity?.access).not.toEqual(other.replicaIdentity?.access);
            expect(submissions).toEqual(
                ["A", "B", "office", "office"].map((value) => ({
                    auth: "Bearer " + value,
                    input: formValues,
                }))
            );
            yield* revokeAlice;
            yield* revokeShared;
            const before = calls.length;
            for (const crm of [first, shared, other])
                expect(yield* Effect.isFailure(apply(crm, "createLead", formValues))).toBe(true);
            expect(calls).toHaveLength(before);
            yield* apply(second, "createLead", formValues);
            expect(submissions.at(-1)?.auth).toBe("Bearer B");
        }).pipe(
            Effect.scoped,
            Effect.provide(
                Platform.layer(MemoryRuntime.layer, {
                    egress: {
                        version: "1",
                        allow: [
                            egressAuthority("https://forms.example.my.salesforce.com", {
                                methods: ["GET", "POST"],
                            }),
                        ],
                        fetch,
                    },
                    executor: workerExecutor({ loader: env.LOADER, compatibilityDate: "2026-08-27" }),
                })
            )
        )
    );
}, 30000);
