import { connectModule } from "@party-stack/connect/server";
import { readObjects, BackendError } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { functionProvider, makeHost } from "@party-stack/ontology-host";
import { loadTrustedJavaScript } from "@party-stack/ontology-host/node";
import {
    adapter,
    implementOntology,
    provide,
    router,
    ingressAuthority,
    ingress,
    schema as s,
} from "@party-stack/ontology-spec";
import { eq, literal, user } from "@party-stack/ontology-spec/query/ir";
import { build, moduleSignature } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Deferred, Effect, Fiber, Stream } from "effect";
import { expect, test } from "vite-plus/test";
import { mount, serve, installations } from "./http.js";

const origin = "https://app.example";
const access = ingressAuthority(origin, { methods: ["GET", "POST", "PATCH"] });
const credentials = () => {
    const sessions = new Map<string, string>();
    const login = (user: string) => {
        const id = "Bearer " + crypto.randomUUID();
        sessions.set(id, user);
        return id;
    };
    const authenticate = (request: Request) =>
        Effect.sync(() => sessions.get(request.headers.get("authorization") ?? ""));
    const identify = (request: Request) =>
        Effect.flatMap(authenticate(request), (user) =>
            user
                ? Effect.succeed(user)
                : Effect.fail(
                      new BackendError({
                          operation: "authenticate",
                          kind: "Unauthenticated",
                          retryable: false,
                          message: "private login failure",
                      })
                  )
        );
    return {
        login,
        identify,
        logout: (id: string) => sessions.delete(id),
        installation: {
            authenticate,
            authorize: (user: unknown) => Effect.succeed(user === "admin" || user === "other"),
        },
    };
};
const post = (path: string, body: unknown, authorization = "", headers: Record<string, string> = {}) =>
    new Request(origin + path, {
        method: "POST",
        headers: { authorization, "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
    });
const inspect = (response: Response) =>
    Effect.promise(() => response.json() as Promise<Record<string, unknown>>);
const run = <A, E>(effect: Effect.Effect<A, E, import("effect").Scope.Scope | Platform>) =>
    Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer))));
const fields = { id: s.string(), text: s.string() };
const events = s.ontology({
    id: "events",
    user: s.string(),
    objectTypes: { Event: s.objectType({ primaryKey: "id", properties: fields }) },
    actionTypes: ({ createObject }) => ({
        record: s.actionType({ parameters: fields, program: (p) => [createObject("Event", p)] }),
    }),
});
const graph = build(implementOntology(events));
test("HTTP review and activation each authenticate, reject caller identities, and pin the reviewer and generation", () =>
    run(
        Effect.gen(function* () {
            const { login, logout, installation } = credentials();
            const host = yield* makeHost({ installation });
            const release = yield* host.publish(graph);
            const http = yield* serve(access, { "/control": installations(host) });
            const target = { name: "example", release };
            const plan = (credential: string) => http(post("/control/plan", target, credential));
            const user = login("admin");
            const other = login("other");
            expect((yield* plan("")).status).toBe(401);
            expect((yield* plan("Bearer admin")).status).toBe(401);
            expect((yield* plan(login("reader"))).status).toBe(403);
            expect((yield* http(post("/control/plan", { ...target, user: "admin" }, user))).status).toBe(400);
            const res = yield* plan(user);
            expect(res.status).toBe(200);
            const body = yield* inspect(res);
            expect(body.plan).toMatchObject({ installedBy: "admin", expected: null, release });
            expect(JSON.stringify(body)).not.toContain(user);
            const deploy = (auth: string, review = body.review) =>
                http(post("/control/deploy", { ...target, review }, auth));
            expect((yield* deploy(other)).status).toBe(409);
            expect((yield* deploy(user, "tampered")).status).toBe(409);
            logout(user);
            expect((yield* deploy(user)).status).toBe(401);
            const fresh = login("admin");
            const result = yield* deploy(fresh);
            expect(result.status).toBe(200);
            expect(yield* inspect(result)).toMatchObject({ installedBy: "admin", generation: 1 });
            expect((yield* deploy(fresh)).status).toBe(409);
            const local = yield* makeHost<Request>();
            const closed = yield* serve(access, { "/": installations(local) });
            expect((yield* closed(post("/plan", target, fresh))).status).toBe(401);
        })
    ));
test("a remote install pins the reviewed consumer and slot, and never accepts a caller-supplied approval", () =>
    run(
        Effect.gen(function* () {
            const { login, installation } = credentials();
            const host = yield* makeHost({ installation }).pipe(
                Effect.updateService(Platform, (p) => ({
                    ...p,
                    executor: {
                        inspect: () => Effect.succeed(["default"]),
                        invoke: () => Effect.die("unexpected guest invocation"),
                        stream: () => Stream.die("unexpected stream"),
                    },
                }))
            );
            const provider = s.ontology({
                id: "directory",
                objectTypes: { Person: s.objectType({ primaryKey: "id", properties: { id: s.string() } }) },
            });
            const app = s.ontology({
                id: "app",
                objectTypes: {
                    Source: s.objectType({
                        primaryKey: "id",
                        properties: { id: s.string(), data: s.ontologyReference(provider) },
                    }),
                },
            });
            const parent = build(
                provide(implementOntology(app), {
                    directory: moduleSignature({ exports: { ontology: provider } }),
                })
            );
            const token = login("admin");
            for (const name of ["first", "second"])
                yield* host.deploy(name, parent, { credential: post("/", {}, token) });
            const release = yield* host.publish(
                build(adapter(provider, { javascript: "export default () => {}" }))
            );
            const target = { name: "guest", release, for: { deployment: "first" } };
            const http = yield* serve(access, { "/": installations(host) });
            const request = (path: string, input: unknown) => http(post(path, input, token));
            expect(
                (yield* request("/plan", { ...target, for: { ...target.for, node: "extra" } })).status
            ).toBe(400);
            const planned = yield* request("/plan", target);
            expect(planned.status).toBe(200);
            const { review, plan } = yield* inspect(planned);
            expect(plan).toMatchObject({ for: { ...target.for, generation: 1 } });
            expect(
                (yield* request("/deploy", {
                    ...target,
                    review,
                    for: { ...target.for, deployment: "second" },
                })).status
            ).toBe(409);
            expect((yield* request("/deploy", { ...target, review })).status).toBe(200);
            expect((yield* host.current("guest")).for).toMatchObject(target.for);
        })
    ));
test("a nested webhook keeps the original bytes for verification and invokes only its declared action", () =>
    run(
        Effect.gen(function* () {
            const { login, identify } = credentials();
            const token = login("source");
            const host = yield* makeHost();
            yield* host.deploy("events", graph);
            const binding = yield* host.bind("events", events);
            const hooks = router(events, { "/new": { actionType: "record" } });
            let verified = "";
            const inbox = mount(hooks, ({ request, body }) =>
                Effect.gen(function* () {
                    const user = yield* identify(request);
                    verified = new TextDecoder().decode(body);
                    return yield* binding.get({ user });
                })
            );
            const http = yield* serve(access, { "/api": { "/hooks": inbox } });
            const path = "/api/hooks/new";
            const data = { id: "id-1", text: "Delivery" };
            const headers = { "idempotency-key": "delivery-id" };
            const send = (value: unknown) => http(post(path, value, token, headers));
            const failed = yield* http(post(path, data, "bad", headers));
            expect(failed.status).toBe(401);
            expect(yield* Effect.promise(() => failed.text())).toBe("");
            expect((yield* http(post(path, data, token))).status).toBe(400);
            expect(
                (yield* http(post(path, data, token, { ...headers, origin: "https://untrusted.example" })))
                    .status
            ).toBe(403);
            expect((yield* send({ ...data, action: "somethingElse" })).status).toBe(400);
            expect((yield* send(data)).status).toBe(204);
            expect(verified).toBe(JSON.stringify(data));
            expect((yield* send(data)).status).toBe(204);
            expect((yield* send({ ...data, text: "changed" })).status).not.toBe(204);
            expect((yield* send({ ...data, text: "A".repeat(1024 * 1024) })).status).toBe(413);
            expect((yield* http(new Request(origin + path))).status).toBe(405);
            expect((yield* http(post("/other" + path, data, token, headers))).status).toBe(404);
            expect(
                (yield* readObjects(
                    (yield* binding.get({ user: "source" })).backend,
                    objectSubset("Event")
                )).rows.map((r) => r.value)
            ).toEqual([data]);
            expect(() => serve(access, { "/api": { "/hooks": inbox }, "/api/hooks": inbox })).toThrow(
                /Duplicate/
            );
        })
    ));
test("routers map query, headers, nested JSON and delivery keys to ordinary typed parameters", () =>
    run(
        Effect.gen(function* () {
            const host = yield* makeHost();
            yield* host.deploy("events", graph);
            const binding = yield* host.bind("events", events);
            const routes = router(events, {
                "/hook": {
                    actionType: "record",
                    method: "PATCH",
                    parameters: { id: { header: "x-event-id" }, text: { body: ["details", "message"] } },
                    idempotencyKey: { body: ["delivery"] },
                },
                "/send": {
                    actionType: "record",
                    method: "GET",
                    parameters: { id: { query: "key" }, text: { query: "message" } },
                    idempotencyKey: { query: "key" },
                },
            });
            const open = () => binding.get({ user: "source" });
            const http = yield* serve(access, { "/": mount(routes, open) });
            const hook = (body: unknown) =>
                http(
                    new Request(origin + "/hook", {
                        method: "PATCH",
                        headers: { "content-type": "application/json", "x-event-id": "event" },
                        body: JSON.stringify(body),
                    })
                );
            const payload = {
                delivery: "abc",
                details: { message: "event text" },
                actionType: "not-trusted",
            };
            expect((yield* hook(payload)).status).toBe(204);
            expect((yield* hook(payload)).status).toBe(204);
            expect((yield* hook({ details: payload.details })).status).toBe(400);
            expect((yield* hook({ ...payload, details: { message: 10 } })).status).toBe(400);
            const get = (query: string) => http(new Request(origin + "/send?key=q&" + query));
            expect((yield* get("message=hello+world")).status).toBe(204);
            expect((yield* get("message=a&message=b")).status).toBe(400);
            expect((yield* get("another=field")).status).toBe(400);
            expect(
                (yield* readObjects((yield* open()).backend, objectSubset("Event"))).rows.map((r) => r.value)
            ).toEqual([
                { id: "event", text: "event text" },
                { id: "q", text: "hello world" },
            ]);
            expect(() =>
                router(events, { "/": { method: "GET", actionType: "record", parameters: {} } })
            ).toThrow(/idempotency/);
            expect(() =>
                router(events, {
                    "/": {
                        method: "GET",
                        actionType: "record",
                        parameters: { text: { body: ["field"] } },
                        idempotencyKey: "url",
                    },
                })
            ).toThrow(/HTTP input/);
        })
    ));
test("a mounted OAuth callback uses the signed-in owner's ordinary Connect action exactly once", () =>
    run(
        Effect.gen(function* () {
            const { login, identify, installation } = credentials();
            const redirectUrl = origin + "/tools/account/callback";
            const app = provide(connectModule, {
                manage: eq(user(), literal("admin")),
                use: literal(true),
                serviceUser: "admin",
                instances: [
                    {
                        id: "crm",
                        title: "Example",
                        service: "test",
                        instanceUrl: "https://crm.example",
                        oauth: { token: "/token", authorize: "/authorize", identity: { path: "/me" } },
                    },
                ],
                applications: [
                    {
                        id: "personal",
                        title: "User",
                        serviceInstance: "crm",
                        clientId: "public",
                        flow: "authorization-code",
                        redirectUrl,
                    },
                ],
            });
            let exchanges = 0;
            const host = yield* makeHost({
                installation,
                loadJavaScript: loadTrustedJavaScript,
            }).pipe(
                Effect.updateService(Platform, (p) => ({
                    ...p,
                    egress: {
                        allow: ["https://crm.example"],
                        version: "1",
                        fetch: (request: Request) =>
                            Effect.gen(function* () {
                                if (request.url === "https://crm.example/me") {
                                    expect(request.headers.get("authorization")).toBe(
                                        "Bearer provider-secret"
                                    );
                                    return Response.json({ sub: "customer" });
                                }
                                expect(request.url).toBe("https://crm.example/token");
                                const body = new URLSearchParams(yield* Effect.promise(() => request.text()));
                                expect(body.get("code")).toBe("opaque-example");
                                expect(body.get("code_verifier")).toBeTruthy();
                                exchanges++;
                                return Response.json({
                                    token_type: "Bearer",
                                    access_token: "provider-secret",
                                });
                            }),
                    },
                }))
            );
            yield* host.deploy("account", build(app.connections), {
                credential: post("/", {}, login("admin")),
            });
            const binding = yield* host.bind("account", app.connections.ontology);
            const http = yield* serve(access, {
                "/tools": {
                    "/account": mount(app.callbackRouter, ({ request }) =>
                        Effect.flatMap(identify(request), (user) => binding.get({ user }))
                    ),
                },
            });
            const alice = login("alice");
            const view = yield* binding.get({ user: "alice" });
            const receipt = yield* view.backend.applyAction({
                id: "open",
                name: "beginAuthorization",
                parameters: { applicationId: "personal", redirectUrl },
            });
            const state = (receipt.result as { id: string }).id;
            const url = redirectUrl + "?state=" + state + "&code=opaque-example";
            const callback = (authorization: string, path = url) =>
                http(new Request(path, { headers: { authorization } }));
            expect((yield* callback("")).status).toBe(401);
            expect((yield* callback(alice, url + "&state=" + state)).status).toBe(400);
            expect((yield* callback(alice, url.replace("app.example", "other.example"))).status).toBe(400);
            expect((yield* callback(login("bob"))).status).toBeGreaterThanOrEqual(400);
            expect(exchanges).toBe(0);
            const response = yield* callback(alice);
            expect(response.status).toBe(200);
            expect(response.headers.get("cache-control")).toBe("no-store");
            const data = yield* inspect(response);
            expect(Object.keys(data)).toEqual(["connectionId"]);
            expect(JSON.stringify(data)).not.toMatch(/opaque-example|provider-secret/);
            expect(yield* inspect(yield* callback(alice))).toEqual(data);
            expect(exchanges).toBe(1);
        })
    ));

test("function routes validate against the current bound projection and encode a single result", () =>
    run(
        Effect.gen(function* () {
            const { login, identify } = credentials();
            const token = login("caller");
            const functions = s.ontology({
                id: "pricing",
                user: s.string(),
                functions: {
                    price: s.functionSignature({
                        parameters: { amount: s.integer() },
                        returnType: s.integer(),
                    }),
                },
            });
            const routes = router(functions, { "/price": { function: "price" } });
            let calls = 0;
            const host = yield* makeHost({
                providers: [
                    functionProvider("double", {
                        version: "1",
                        run: (_, { amount }) =>
                            Effect.sync(() => {
                                calls++;
                                return Number(amount) * 2;
                            }),
                    }),
                ],
            });
            yield* host.deploy(
                "pricing",
                build(
                    implementOntology(functions, {
                        functions: { price: { external: "double", version: "1" } },
                    })
                )
            );
            const binding = yield* host.bind("pricing", functions);
            const api = yield* serve(access, {
                "/": mount(routes, ({ request }) =>
                    Effect.flatMap(identify(request), (user) => binding.get({ user }))
                ),
            });
            expect((yield* api(post("/price", { amount: "5" }, token))).status).toBe(400);
            expect(yield* inspect(yield* api(post("/price", { amount: 5 }, token)))).toBe(10);
            expect(calls).toBe(1);
            const more = s.ontology({
                id: "stream",
                functions: {
                    watch: s.functionSignature({ parameters: {}, returnType: s.stream(s.string()) }),
                },
            });
            expect(() => router(more, { "/": { function: "watch" } })).toThrow(/single-result/);
            expect(() =>
                router(functions, {
                    // @ts-expect-error Only functions in the supplied contract can be selected.
                    "/": { function: "somethingElse" },
                })
            ).toThrow(/single-result/);
            expect(() =>
                router(events, { "/": { actionType: "record", parameters: { unknown: "url" } } })
            ).toThrow(/parameter/);
        })
    ));

test("published route parameters, trusted location, and the invoking user are independent", () =>
    run(
        Effect.gen(function* () {
            const root = ingressAuthority(origin + "/tenant", { methods: ["POST"], countries: ["US", "CA"] });
            const child = ingress(root, { countries: ["US"], pathPrefix: "/tenant/events" });
            const host = yield* makeHost();
            const declaration = router(events, {
                "/:key": {
                    actionType: "record",
                    parameters: { id: { path: "key" }, text: { body: ["message"] } },
                    idempotencyKey: { path: "key" },
                },
            });
            const release = build({ ...implementOntology(events), router: declaration });
            yield* host.deploy("test", release);
            const app = yield* host.bind("test", events);
            let published = true;
            let opens = 0;
            const inbox = mount(
                declaration,
                ({ params }) => {
                    expect(params.key).toBe("new");
                    opens++;
                    return app.get({ user: "writer" });
                },
                Effect.sync(() => (published ? child : undefined))
            );
            const http = yield* serve(root, { "/events": inbox });
            const request = (id: string) =>
                post("/tenant/events/" + id, { message: "delivered", id: "wrong" }, "", {
                    "cf-ipcountry": "US",
                });
            expect((yield* http(request("new"))).status).toBe(403);
            expect((yield* http(request("new"), { country: "CA" })).status).toBe(403);
            for (const key of ["a%2Fb", "a%5Cb", "a%00b", "a%252fb", "%zz"]) {
                expect((yield* http(request(key), { country: "US" })).status).toBe(404);
            }
            expect(opens).toBe(0);
            expect((yield* http(request("new"), { country: "US" })).status).toBe(204);
            const result = yield* readObjects(
                (yield* app.get({ user: "writer" })).backend,
                objectSubset("Event")
            );
            expect(result.rows.map((row) => row.key)).toEqual(["new"]);
            published = false;
            expect((yield* http(request("new"), { country: "US" })).status).toBe(403);
            expect(opens).toBe(1);
            expect(() =>
                router(events, { "/:id": { actionType: "record", idempotencyKey: { path: "unknown" } } })
            ).toThrow(/input/);
            expect(() =>
                router(events, { "/:id": { actionType: "record" }, "/:name": { actionType: "record" } })
            ).toThrow(/Duplicate/);
            expect(() =>
                serve(root, {
                    "/:a": { fetch: () => new Response() },
                    "/:b": { fetch: () => new Response() },
                })
            ).toThrow(/Duplicate/);
            expect(() => serve(root, { "/": { publication: access, fetch: () => new Response() } })).toThrow(
                /exceeds/
            );
        })
    ));

test("a stream projection holds the caller's view until the last frame, cancellation or revocation", () =>
    run(
        Effect.gen(function* () {
            const definition = s.ontology({
                id: "events.chat",
                user: s.string(),
                functions: {
                    messages: s.functionSignature({
                        parameters: { room: s.string() },
                        returnType: s.stream(s.string()),
                    }),
                },
            });
            const routes = router(definition, {
                "/history/:id": {
                    function: "messages",
                    method: "GET",
                    parameters: { room: { path: "id" } },
                    stream: "ndjson",
                },
                "/listen/:id": {
                    function: "messages",
                    method: "GET",
                    parameters: { room: { path: "id" } },
                    stream: "webSocket",
                },
            });
            const host = yield* makeHost({
                providers: [
                    functionProvider("messages", {
                        version: "1",
                        run: (_, { room }) => Stream.fromIterable([room, "second"]),
                    }),
                ],
            });
            yield* host.deploy(
                "chat",
                build({
                    ...implementOntology(definition, {
                        functions: { messages: { external: "messages", version: "1" } },
                    }),
                    router: routes,
                })
            );
            const chat = yield* host.bind("chat", definition);
            const listener = ingressAuthority(origin, { webSocket: true });
            let published = true;
            let closed = 0;
            const http = yield* serve(listener, {
                "/": mount(
                    routes,
                    () =>
                        Effect.gen(function* () {
                            yield* Effect.addFinalizer(() =>
                                Effect.sync(() => {
                                    closed++;
                                })
                            );
                            return yield* chat.get({ user: "alice" });
                        }),
                    Effect.sync(() => (published ? ingress(listener) : undefined))
                ),
            });
            const request = () => http(new Request(origin + "/history/room"));
            expect((yield* http(new Request(origin + "/listen/room"))).status).toBe(426);
            const all = yield* request();
            expect(all.headers.get("content-type")).toBe("application/x-ndjson");
            expect(yield* Effect.promise(() => all.text())).toBe('"room"\n"second"\n');
            expect(closed).toBe(1);
            const cancelled = yield* request();
            yield* Effect.promise(() => cancelled.body!.cancel());
            expect(closed).toBe(2);
            const reader = (yield* request()).body!.getReader();
            const first = yield* Effect.promise(() => reader.read());
            expect(new TextDecoder().decode(first.value)).toBe('"room"\n');
            expect(closed).toBe(2);
            published = false;
            const next = yield* Effect.promise(() => reader.read().catch(() => undefined));
            expect(next?.value).toBeUndefined();
            expect(closed).toBe(3);
        })
    ));

test("leaving during publication review releases the lookup and never starts the handler", () =>
    run(
        Effect.gen(function* () {
            const started = yield* Deferred.make<void>();
            const cancelled = new AbortController();
            let finalized = 0;
            let handled = 0;
            const publication = Effect.gen(function* () {
                yield* Effect.addFinalizer(() =>
                    Effect.sync(() => {
                        finalized++;
                    })
                );
                yield* Deferred.succeed(started, undefined);
                return yield* Effect.never;
            });
            const http = yield* serve(access, {
                "/download": {
                    publication,
                    fetch() {
                        handled++;
                        return new Response("unexpected");
                    },
                },
            });
            const response = yield* Effect.forkScoped(
                http(new Request(origin + "/download", { signal: cancelled.signal }))
            );
            yield* Deferred.await(started);
            cancelled.abort();
            expect((yield* Fiber.join(response).pipe(Effect.timeout(1500))).status).toBe(503);
            expect(finalized).toBe(1);
            expect(handled).toBe(0);
        })
    ));
