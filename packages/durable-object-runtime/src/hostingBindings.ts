import { BackendError } from "@party-stack/ontology-backend";
import {
    CurrentInvocation,
    isBoundOntology,
    type InvocationImport,
    type ReferenceSnapshot,
} from "@party-stack/ontology-host/projection";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { makeOntologyHttpClient, makeOntologyHttpHandler } from "@party-stack/ontology-server/rpc/http";
import { Context, Effect } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { serveNetworks, receiveNetworks, type RemoteNetworks, type ImportedPath } from "./hostingNetworks.js";
import { remoteSnapshot, retain, snapshotReader, type Read } from "./hostingSnapshot.js";
import type { OntologyView, OpenOntology } from "@party-stack/ontology-host";
import type { OntologyEndpoint } from "@party-stack/ontology-server/rpc";
import type { OntologyReference } from "@party-stack/ontology-spec";

// Each private dependency is already bound to the caller and target. Only a
// reference read from a row needs the host to verify the source and choose a target.
type Dispatch = (request: Request) => Promise<Response>;
export type Follow = (
    reference: OntologyReference,
    request: Request,
    read: Rpc.Stub<Read>
) => Promise<Response>;
export type Imports<F = Dispatch> = Readonly<Record<string, InvocationImport<F>>>;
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

/** Forward onto the existing, policy-checked host view. Nothing is opened
 * until a handler reads an import or follows a sourced reference. */
export const serveImports = Effect.fnUntraced(function* (hasNetworkProperties: boolean) {
    const invocation = yield* CurrentInvocation;
    if (!invocation) return {};
    const hasImports = Object.keys(invocation.imports).length > 0;
    const network =
        hasImports || hasNetworkProperties || Object.keys(invocation.networks ?? {}).length
            ? yield* serveNetworks(invocation)
            : undefined;
    if (!hasImports) return { network };
    const server = yield* makeOntologyServer({
        bind: () => Effect.flatMap(selected, (open) => open ?? Effect.fail(missing())),
    });
    const handle = yield* makeOntologyHttpHandler(server);
    const dispatch = (resolve: ReturnType<OntologyView["open"]>, request: Request) =>
        handle(
            request,
            Context.make(
                selected,
                Effect.flatMap(resolve, (view) =>
                    isBoundOntology(view) ? Effect.succeed(view) : Effect.fail(missing())
                )
            )
        );
    const imports = Object.fromEntries(
        Object.entries(invocation.imports).map(([slot, { fixed, ...contract }]) => {
            if (!fixed) return [slot, contract] as const;
            const resolve: Dispatch = (request) => dispatch(fixed.resolve, request);
            return [slot, { ...contract, fixed: { reference: fixed.reference, resolve } }] as const;
        })
    ) satisfies Imports;
    const hasReferences = Object.values(invocation.imports).some((entry) => !entry.fixed);
    const open = invocation.open;
    const follow: Follow | undefined =
        hasReferences && open
            ? (ref, request, read) =>
                  dispatch(
                      Effect.gen(function* () {
                          return yield* open(ref, yield* remoteSnapshot(read));
                      }),
                      request
                  )
            : undefined;
    return { imports, follow, network };
});

type Access = Effect.Success<ReturnType<typeof receiveNetworks>>["forView"];
function importedView(
    endpoint: OntologyEndpoint,
    via: ImportedPath,
    access: Access
): Effect.Effect<OntologyView, BackendError> {
    if (!endpoint.ir) return Effect.fail(missing());
    return Effect.succeed({
        ir: endpoint.ir,
        backend: endpoint.backend,
        context: endpoint.context ?? {},
        networks: access(via),
        open: (reference) =>
            Effect.flatMap(endpoint.open(reference), (child) =>
                importedView(child, { first: via.first, rest: [...via.rest, reference] }, access)
            ),
    });
}

export const receiveImports = Effect.fnUntraced(function* (
    imports: RemoteImports,
    view: () => OntologyView,
    follow?: Rpc.Stub<Follow>,
    network?: RemoteNetworks
) {
    const { forView, ...access } = yield* receiveNetworks(view, network);
    const entries = yield* Effect.forEach(Object.entries(imports), ([slot, binding]) =>
        Effect.gen(function* () {
            const { fixed, ...contract } = binding;
            if (!fixed) return [slot, Object.freeze(contract)] as const;
            const send = yield* retain(fixed.resolve);
            const resolve = Effect.flatMap(
                openRpc((request) => send(request)),
                (value) => importedView(value, { first: slot, rest: [] }, forView)
            );
            const reference = Object.freeze(fixed.reference);
            return [
                slot,
                Object.freeze({ ...contract, fixed: Object.freeze({ reference, resolve }) }),
            ] as const;
        })
    );
    const remote = follow && (yield* retain(follow));
    const open =
        remote &&
        ((ref: OntologyReference, borrowed?: ReferenceSnapshot) =>
            Effect.gen(function* () {
                // This first locator is also the root of any nested network grants.
                if (!ref.source) return yield* missing();
                const reference = { ontology: ref.ontology, id: ref.id, source: { ...ref.source } };
                const read = yield* snapshotReader(view, reference.source, borrowed);
                return yield* Effect.flatMap(
                    openRpc((request) => remote(reference, request, read)),
                    (value) =>
                        importedView(value, { first: reference, rest: [] }, (via) => forView(via, borrowed))
                );
            }));
    return {
        ...access,
        imports: Object.freeze(Object.fromEntries(entries)) satisfies Readonly<
            Record<string, InvocationImport>
        >,
        open,
    };
});
