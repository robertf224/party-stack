import { objectExecutor, makeOntologyBackend } from "@party-stack/ontology-backend";
import { schema as s } from "@party-stack/ontology-spec";
import { provide, adapter, egress } from "@party-stack/ontology/module";
import { Effect, Stream, RcRef } from "effect";

const contract = s.ontology({
    id: "external",
    user: s.string(),
    objectTypes: {
        Team: s.objectType({ primaryKey: "id", properties: { id: s.string() } }),
        Profile: s.objectType({ primaryKey: "id", properties: { id: s.string() } }),
    },
    functions: { events: s.functionSignature({ parameters: {}, returnType: s.stream(s.string()) }) },
});
export default provide(
    adapter(contract, {
        imports: { api: s.egressReference() },
        run: ({ definition: ontology, egress, env, user }) =>
            Effect.gen(function* () {
                const group = yield* RcRef.make({
                    acquire: Effect.gen(function* () {
                        const api = yield* egress.open(env.api);
                        const registration = yield* api.fetch("/watch/start");
                        yield* Effect.promise(() => registration.text());
                        // Registration and the stream share one grant and scoped channel.
                        if (!(yield* Effect.isFailure(api.webSocket("/forbidden"))))
                            return yield* Effect.die("path");
                        const peer = yield* api.webSocket("/watch/stream");
                        if (Object.hasOwn(peer, "url") || Object.hasOwn(peer, "protocol"))
                            return yield* Effect.die("leaked handshake");
                        yield* peer.send("listen");
                        if ((yield* peer.receive()) !== "listen") return yield* Effect.die("registration");
                        return { api, peer };
                    }),
                });
                return makeOntologyBackend({
                    ir: ontology,
                    sourceId: "external",
                    name: "external",
                    action: () => undefined,
                    execute: objectExecutor(() => Effect.succeed({ complete: true, rows: [] })),
                    executeFunction: () => Effect.void,
                    streamFunction: () => Stream.make(String(user), "tail"),
                    watch: () =>
                        Effect.gen(function* () {
                            const { api, peer } = yield* RcRef.get(group);
                            let n = 0;
                            return Stream.concat(
                                // The registration invalidates on headers. The invocation
                                // must also dispose of a response the adapter never reads.
                                Stream.fromEffect(Effect.asVoid(api.fetch("/watch/event"))),
                                Stream.fromEffectRepeat(
                                    Effect.gen(function* () {
                                        const i = ++n;
                                        yield* peer.send(new Uint8Array([i, 0, 255]));
                                        const frame = yield* peer.receive();
                                        if (
                                            !(frame instanceof Uint8Array) ||
                                            frame.length !== 3 ||
                                            frame[0] !== i ||
                                            frame[2] !== 255
                                        )
                                            return yield* Effect.die("binary");
                                    })
                                )
                            );
                        }),
                });
            }),
    }),
    { api: egress("https://external.example", { pathPrefix: "/watch", webSocket: true }) }
);
