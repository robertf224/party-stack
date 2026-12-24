import { Effect } from "effect";
import { RpcGroup, RpcServer } from "effect/rpc";
import { withReferences } from "./referencePath.js";
import { followReferences, ontologyServerDispatch, selectOntology } from "./routing.js";
import {
    makeTracedRpcClientNoSerialization,
    makeTrustedOntologyProtocolClient,
    OntologyRpcs,
} from "./rpc.js";
import type { OntologyServer } from "./routing.js";
import type { OntologyServerClient, OntologyEndpointOptions } from "./rpc.js";
import type { Scope } from "effect";

/** Connect to a borrowed server in the same JavaScript runtime. The connection
 * owns its RPC requests and subscriptions; closing it never closes the server.
 * Local routes use their trusted context binding, like worker routes.
 */
export const makeOntologyLocalClient = Effect.fn("OntologyServerClient.local")(function* <R>(
    server: OntologyServer<R>,
    options?: { readonly ontology?: string }
): Effect.fn.Return<OntologyServerClient, never, R | Scope.Scope> {
    type Rpcs = RpcGroup.Rpcs<typeof OntologyRpcs>;
    let client!: Effect.Success<ReturnType<typeof makeTracedRpcClientNoSerialization<Rpcs, never>>>;
    const dispatch = yield* RpcServer.makeNoSerialization(OntologyRpcs, {
        onFromServer: (response) => client.write(response),
    }).pipe(Effect.provide(ontologyServerDispatch(server)));
    client = yield* makeTracedRpcClientNoSerialization(OntologyRpcs, {
        supportsAck: true,
        onFromClient: ({ message }) => dispatch.write(0, message),
    });
    const rpc = client.client;
    const context = yield* Effect.context<R>();
    return withReferences(
        Effect.fn("OntologyServerClient.select")(function* (
            selected?: string,
            clientOptions?: OntologyEndpointOptions,
            path?: string
        ) {
            const name = selected ?? options?.ontology;
            return yield* makeTrustedOntologyProtocolClient(selectOntology(rpc, name, path), {
                ...clientOptions,
                // The same process: no network to wait on.
                networks: [],
                // The definition object the server serves this route now, instead of a copy.
                localDefinition: Effect.scoped(
                    server
                        .bind(name ?? server.defaultOntology ?? "")
                        .pipe(Effect.flatMap((root) => followReferences(root, path)))
                ).pipe(
                    Effect.map((bound) => bound.options.ir),
                    Effect.orElseSucceed(() => undefined),
                    Effect.provideContext(context)
                ),
            });
        })
    );
});
