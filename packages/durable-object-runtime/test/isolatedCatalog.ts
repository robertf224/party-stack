import { makeOntologyBackend } from "@party-stack/ontology-backend";
import { schema as s } from "@party-stack/ontology-spec";
import { instantiate, lookup, deleteObject } from "@party-stack/ontology-spec/program";
import { adapter, egress, implementation, provide } from "@party-stack/ontology/module";
import { Effect } from "effect";

// The deployment approves executable code, without a built-in provider or
// any information about which tenant-specific collections it will serve.
const directory = adapter(
    "directory",
    ({ env, egress, ontology }) =>
        Effect.gen(function* () {
            const api = yield* egress.open(env.api);
            if (!(yield* Effect.isFailure(api.fetch("/admin")))) return yield* Effect.die("widened grant");
            const prefix = "/data/" + env.version;
            const text = (path: string) =>
                api.fetch(prefix + path).pipe(Effect.flatMap((r) => Effect.promise(() => r.text())));
            const ir = ontology.objectTypes.length
                ? ontology
                : s.ontology({
                      id: "directory",
                      objectTypes: {
                          [yield* text("/type")]: s.objectType({
                              primaryKey: "id",
                              properties: { id: s.string() },
                          }),
                      },
                  });
            return {
                definition: { kind: "static" as const, ir },
                backend: makeOntologyBackend({
                    ir,
                    sourceId: "api",
                    name: "api",
                    action: () => undefined,
                    executeFunction: () => Effect.void,
                    scan: () =>
                        Effect.gen(function* () {
                            const id = yield* text("/items");
                            return { complete: true, rows: [{ key: id, value: { id } }] };
                        }),
                }),
            };
        }),
    { imports: { api: egress({ methods: ["GET"], pathPrefix: "/data" }), version: s.string() } }
);
const key = { id: s.string(), api: s.egressReference("network") };
const app = s.ontology({
    id: "catalog",
    user: s.string(),
    objectTypes: {
        Account: s.objectType({ primaryKey: "id", properties: key }),
        Source: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), data: s.ontologyReference("directory") },
        }),
    },
    actionTypes: ({ createObject, objectReference }) => ({
        enroll: s.actionType({ parameters: key, program: (p) => [createObject("Account", p)] }),
        revoke: s.actionType({
            parameters: { account: objectReference("Account") },
            program: ({ account }) => [deleteObject(account)],
        }),
        attach: s.actionType({
            parameters: { account: objectReference("Account"), version: s.string() },
            program: ({ account, version }) => [
                createObject("Source", {
                    id: version,
                    data: instantiate(directory, { api: lookup(account).api, version }),
                }),
            ],
        }),
    }),
});
export default provide(implementation(app), { directory, network: egress("https://remote.example") });
