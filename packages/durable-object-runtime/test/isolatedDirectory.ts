import { makeOntologyBackend } from "@party-stack/ontology-backend";
import { schema as s } from "@party-stack/ontology-spec";
import { adapter, egress, provide } from "@party-stack/ontology/module";
import { Effect, Stream } from "effect";

const contract = s.ontology({
    id: "external",
    context: { type: s.struct({ user: s.string() }) },
    objectTypes: { Profile: s.objectType({ primaryKey: "id", properties: { id: s.string() } }) },
    functions: { events: s.functionSignature({ parameters: {}, returnType: s.stream(s.string()) }) },
});
export default provide(
    adapter(
        contract,
        ({ ontology, egress, env, context }) =>
            Effect.succeed(
                makeOntologyBackend({
                    ir: ontology,
                    sourceId: "external",
                    name: "external",
                    action: () => undefined,
                    scan: () => Effect.succeed({ complete: true, rows: [] }),
                    executeFunction: () => Effect.void,
                    streamFunction: () => Stream.make(String(context.user), "tail"),
                    watch: () =>
                        Effect.gen(function* () {
                            const api = yield* egress.open(env.api);
                            const registration = yield* api.fetch("/watch/start");
                            yield* Effect.promise(() => registration.text());
                            return Stream.concat(
                                // The registration invalidates on headers. The invocation
                                // must also dispose of a response the adapter never reads.
                                Stream.fromEffect(Effect.asVoid(api.fetch("/watch/event"))),
                                Stream.never
                            );
                        }),
                })
            ),
        { egress: ["api"] }
    ),
    { api: egress("api", { pathPrefix: "/watch" }) }
);
