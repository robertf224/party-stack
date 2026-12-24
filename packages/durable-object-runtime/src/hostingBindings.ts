import { BackendError } from "@party-stack/ontology-backend";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { makeOntologyHttpClient, makeOntologyHttpHandler } from "@party-stack/ontology-server/rpc/http";
import { Context, Effect } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import type { ModuleBindings, OntologyView, OpenOntology, ProviderRequest } from "@party-stack/ontology-host";
import type { OntologyEndpoint } from "@party-stack/ontology-server/rpc";

// Cloudflare passes functions as request-scoped RPC capabilities. Only the
// selector crosses back to the host. The caller and grants stay in the closure.
type Selector = Readonly<Record<string, string | number | boolean>>;
type Dispatch = (request: Request, params?: Selector) => Promise<Response>;
export type Imports<F = Dispatch> = Readonly<
    Record<
        string,
        {
            readonly contractId: string;
            readonly dispatch: F;
        }
    >
>;
export type RemoteImports = Imports<Rpc.Stub<Dispatch>>;

export const openRpc = Effect.fnUntraced(function* (send: (request: Request) => Promise<Response>) {
    // Pin all calls, including streams and uploads, to this RPC stub.
    const request: typeof globalThis.fetch = (input, init) => send(new Request(input, init));
    const client = yield* Effect.provide(HttpClient.HttpClient, FetchHttpClient.layer);
    const http = HttpClient.transformResponse(client, (response) =>
        Effect.provideService(response, FetchHttpClient.Fetch, request)
    );
    const transport = yield* makeOntologyHttpClient({ url: "https://object.invalid/rpc" }).pipe(
        Effect.provideService(HttpClient.HttpClient, http)
    );
    return yield* transport.ontology();
});

const selected = Context.Reference<OpenOntology | undefined>(
    "@party-stack/durable-object-runtime/SelectedImport",
    { defaultValue: () => undefined }
);
const missing = () =>
    new BackendError({
        operation: "object.import",
        kind: "InvalidConfiguration",
        retryable: false,
        message: "Missing ontology import.",
    });

/** A separate RPC capability per slot. Opening the object does not touch any imports. */
export const serveImports = Effect.fnUntraced(function* (bindings: ProviderRequest["bindings"]) {
    if (!Object.keys(bindings).length) return undefined;
    const server = yield* makeOntologyServer({
        bind: () => Effect.flatMap(selected, (open) => open ?? Effect.fail(missing())),
    });
    const handle = yield* makeOntologyHttpHandler(server);
    return Object.fromEntries(
        Object.entries(bindings).map(([slot, binding]) => {
            const dispatch: Dispatch = (request, params) =>
                handle(
                    request,
                    Context.make(selected, params === undefined ? binding.get() : binding.get(params))
                );
            return [slot, { contractId: binding.contractId, dispatch }];
        })
    ) satisfies Imports;
});

function importedView(endpoint: OntologyEndpoint): Effect.Effect<OntologyView, BackendError> {
    if (!endpoint.ir) return Effect.fail(missing());
    return Effect.succeed({
        ir: endpoint.ir,
        backend: endpoint.backend,
        context: endpoint.context ?? {},
        ontologies: {
            open: (reference) => Effect.flatMap(endpoint.ontologies.open(reference), importedView),
        },
    });
}

export const receiveImports = Effect.fnUntraced(function* (imports: RemoteImports) {
    const entries = yield* Effect.forEach(Object.entries(imports), ([slot, binding]) =>
        Effect.gen(function* () {
            // RPC automatically disposes argument stubs as soon as the method
            // returns. The response body can still be streaming at that point.
            const send = yield* Effect.acquireRelease(
                Effect.sync(() => binding.dispatch.dup()),
                (stub) => Effect.sync(() => stub[Symbol.dispose]())
            );
            const get = (params?: Selector) =>
                Effect.flatMap(
                    openRpc((request) => send(request, params)),
                    importedView
                );
            return [slot, Object.freeze({ contractId: binding.contractId, get })] as const;
        })
    );
    return Object.freeze(Object.fromEntries(entries)) satisfies ModuleBindings;
});
