import { BackendError } from "@party-stack/ontology-backend";
import { policyView } from "@party-stack/ontology-backend/policy";
import { bindingReader } from "@party-stack/ontology-host";
import {
    CurrentInvocation,
    isBoundOntology,
    type InvocationImport,
    type ReferenceSnapshot,
} from "@party-stack/ontology-host/projection";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { makeOntologyHttpClient, makeOntologyHttpHandler } from "@party-stack/ontology-server/rpc/http";
import { Table } from "@party-stack/ontology-storage/tables";
import { Context, Effect } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import type { OntologyView, OpenOntology } from "@party-stack/ontology-host";
import type { OntologyEndpoint } from "@party-stack/ontology-server/rpc";
import type { OntologyReference } from "@party-stack/ontology-spec";

// Each private dependency is already bound to the caller and target. Only a
// reference read from a row needs the host to verify the source and choose a target.
type Dispatch = (request: Request) => Promise<Response>;
type Read = (encoded: string) => Promise<string>;
const requestCodec = Table.make<Parameters<ReferenceSnapshot>[0]>({ name: "object-snapshot-request" });
const resultCodec = Table.make<Effect.Success<ReturnType<ReferenceSnapshot>>>({
    name: "object-snapshot-result",
});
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
export const serveImports = Effect.fnUntraced(function* () {
    const invocation = yield* CurrentInvocation;
    if (!invocation || !Object.keys(invocation.imports).length) return {};
    const server = yield* makeOntologyServer({
        bind: () => Effect.flatMap(selected, (open) => open ?? Effect.fail(missing())),
    });
    const handle = yield* makeOntologyHttpHandler(server);
    const dispatch = (resolve: ReturnType<OntologyView["ontologies"]["open"]>, request: Request) =>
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
                          const run = yield* retain(read);
                          // All uses of this exact reference in this request see the
                          // same source row in the handler's read transaction.
                          let row: Promise<string> | undefined;
                          return yield* open(ref, (policy) =>
                              Effect.tryPromise({
                                  try: async () =>
                                      resultCodec.decode(await (row ??= run(requestCodec.encode(policy)))),
                                  catch: missing,
                              })
                          );
                      }),
                      request
                  )
            : undefined;
    return { imports, follow };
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

// RPC disposes argument stubs when the method returns. The response can
// still be streaming then, so retain the copies in the request scope.
const retain = <A extends Disposable>(stub: { dup(): A }) =>
    Effect.acquireRelease(
        Effect.sync(() => stub.dup()),
        (copy) => Effect.sync(() => copy[Symbol.dispose]())
    );
export const receiveImports = Effect.fnUntraced(function* (
    imports: RemoteImports,
    view: () => OntologyView,
    follow?: Rpc.Stub<Follow>
) {
    const entries = yield* Effect.forEach(Object.entries(imports), ([slot, binding]) =>
        Effect.gen(function* () {
            const { fixed, ...contract } = binding;
            if (!fixed) return [slot, Object.freeze(contract)] as const;
            const send = yield* retain(fixed.resolve);
            const resolve = Effect.flatMap(
                openRpc((request) => send(request)),
                importedView
            );
            const reference = Object.freeze(fixed.reference);
            return [
                slot,
                Object.freeze({ ...contract, fixed: Object.freeze({ reference, resolve }) }),
            ] as const;
        })
    );
    const remote = follow && (yield* retain(follow));
    const open: OntologyView["ontologies"]["open"] | undefined =
        remote &&
        ((ref) =>
            Effect.gen(function* () {
                // Calling the object again would block on its current read transaction.
                // Evaluate the entire host policy against this caller's local view, even
                // when it needs several related objects. Return only the opening row.
                if (!ref.source) return yield* missing();
                // Capture the same locator for the remote check and every local read.
                const source = { ...ref.source };
                const reference = { ontology: ref.ontology, id: ref.id, source };
                const run = Effect.runPromiseWith(yield* Effect.context<never>());
                const read: Read = async (policy) => {
                    const local = view();
                    const reader = { ...bindingReader(local), ir: requestCodec.decode(policy) };
                    const check = Effect.flatMap(policyView(reader, local.context), (access) =>
                        access.tx.get(source.objectType, source.primaryKey)
                    );
                    return resultCodec.encode(await run(check));
                };
                return yield* Effect.flatMap(
                    openRpc((request) => remote(reference, request, read)),
                    importedView
                );
            }));
    return {
        imports: Object.freeze(Object.fromEntries(entries)) satisfies Readonly<
            Record<string, InvocationImport>
        >,
        open,
    };
});
