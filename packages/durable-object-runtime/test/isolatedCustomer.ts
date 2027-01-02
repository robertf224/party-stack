import { objectExecutor, makeOntologyBackend } from "@party-stack/ontology-backend";
import { schema as s } from "@party-stack/ontology-spec";
import { adapter } from "@party-stack/ontology/module";
import { Effect } from "effect";

export default adapter("directory", {
    imports: { api: s.egressReference(), version: s.string() },
    run: ({ env, egress, definition: ontology }) =>
        Effect.gen(function* () {
            if (Object.keys(env).sort().join(",") !== "api,version")
                return yield* Effect.die("Unexpected guest import.");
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
                    execute: objectExecutor(() =>
                        Effect.gen(function* () {
                            const id = "guest-1:" + (yield* text("/items"));
                            return { complete: true, rows: [{ key: id, value: { id } }] };
                        })
                    ),
                }),
            };
        }),
});
