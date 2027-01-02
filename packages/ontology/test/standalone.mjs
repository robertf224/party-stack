import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// A new host process with no linked application libraries. Fail even on
// transitive imports, including lazy ones made only when the alarm goes off.
import { registerHooks } from "node:module";

registerHooks({
    resolve(specifier, context, next) {
        if (/^@party-stack\/(?:workflows|connect)(?:\/|$)/.test(specifier))
            throw new Error("Application library unavailable on this host.");
        return next(specifier, context);
    },
});
const { loadTrustedJavaScript } = await import("@party-stack/ontology-host/node");
const { egressAuthority } = await import("@party-stack/ontology-spec");
const { makeHost } = await import("@party-stack/ontology-host");
const { objectSubset } = await import("@party-stack/ontology-backend/subset");
const { objectDocument, readObjects, queryData } = await import("@party-stack/ontology-backend/query");
const { decodeGraph, nodeContract } = await import("@party-stack/ontology-storage/module");
const { MemoryRuntime, Platform } = await import("@party-stack/runtime");
const { Effect, Schedule } = await import("effect");
const { graph, contract, activity, connections } = JSON.parse(readFileSync(0, "utf8"));
const run = Effect.gen(function* () {
    const host = yield* makeHost();
    yield* host.deploy("app", decodeGraph(graph));
    const binding = yield* host.bind("app", contract);
    const alice = yield* binding.get({ user: "alice" });
    const bob = yield* binding.get({ user: "bob" });
    for (const id of ["a", "hold", "z"]) {
        yield* alice.backend.applyAction({ id, name: "add", parameters: { id } });
    }
    const submit = { id: "request", name: "schedule", parameters: { skip: "hold" } };
    const receipt = yield* alice.backend.applyAction(submit);
    assert.deepEqual(yield* alice.backend.applyAction(submit), receipt);
    const jobs = (yield* alice.openExport(activity)).backend;
    const other = (yield* bob.openExport(activity)).backend;
    const read = readObjects(jobs, objectSubset("WorkflowRun"));
    const done = yield* read.pipe(
        Effect.repeat({
            while: (res) => res.rows[0]?.value.status !== "completed",
            times: 200,
            schedule: Schedule.spaced(10),
        })
    );
    assert.equal(done.rows.length, 1);
    assert.equal(done.rows[0].value.status, "completed");
    assert.equal(done.rows[0].value.id, receipt.result.runId);
    assert.deepEqual((yield* readObjects(other, objectSubset("WorkflowRun"))).rows, []);
    assert.deepEqual(
        (yield* readObjects(alice.backend, objectSubset("Reminder"))).rows.map((r) => r.value.id).sort(),
        ["a", "z"]
    );
    const service = decodeGraph(connections);
    const network = [];
    const authorizations = [];
    const otherHost = yield* makeHost({
        installation: {
            authenticate: (credential) =>
                Effect.succeed(credential === "one-time-test" ? "issuer" : undefined),
            authorize: () => Effect.succeed(true),
        },
        loadJavaScript: loadTrustedJavaScript,
    }).pipe(
        Effect.updateService(Platform, (p) => ({
            ...p,
            egress: {
                version: "1",
                allow: [egressAuthority("https://service.test", { methods: ["GET", "POST"] })],
                fetch: (request) =>
                    Effect.sync(() => {
                        network.push(request.url);
                        authorizations.push(request.headers.get("authorization"));
                        if (request.url.endsWith("/token")) {
                            return Response.json({ token_type: "Bearer", access_token: "secret-token" });
                        }
                        return new Response("OK");
                    }),
            },
        }))
    );
    yield* otherHost.deploy("services", service, { credential: "one-time-test" });
    const sessions = yield* otherHost.bind("services", nodeContract(service).ontology);
    const operator = (yield* sessions.get({ user: "alice" })).backend;
    yield* operator.applyAction({
        id: "provision",
        name: "configureOAuthSecret",
        parameters: {
            applicationId: "service",
            clientSecret: yield* operator.encrypted.encrypt({
                actionType: "configureOAuthSecret",
                parameter: "clientSecret",
                value: "test-secret",
            }),
        },
    });
    const login = yield* operator.applyAction({
        id: "sign-in",
        name: "connectClientCredentials",
        parameters: { applicationId: "service" },
    });
    const id = login.result.connectionId;
    yield* operator.applyAction({
        id: "approve",
        name: "setOAuthAccess",
        parameters: { connection: id, allow: ["data"] },
    });
    const allowed = yield* sessions.get({ user: "bob" });
    const { rows } = yield* queryData(
        allowed.backend,
        objectDocument(objectSubset("OAuthConnection"), ["access"])
    );
    const handle = rows[0].access.data;
    assert.equal(handle.source.primaryKey, id);
    const api = yield* allowed.egress.open(handle);
    const response = yield* api.fetch("/records");
    assert.equal(response.status, 200);
    assert.deepEqual(authorizations, ["Basic " + btoa("test%2Dclient:test%2Dsecret"), "Bearer secret-token"]);
    assert.deepEqual(network, ["https://service.test/token", "https://service.test/records"]);
});
await Effect.runPromise(run.pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer))));
