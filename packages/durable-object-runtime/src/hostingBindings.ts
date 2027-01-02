import { BackendError } from "@party-stack/ontology-backend";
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
import { serveEgress, receiveEgress, type RemoteEgress, type ImportedPath } from "./hostingEgress.js";
import { remoteSnapshot, retain, snapshotReader, type Read } from "./hostingSnapshot.js";
import type { OntologyView, OpenOntology } from "@party-stack/ontology-host";
import type { OntologyEndpoint } from "@party-stack/ontology-server/rpc";
import type { OntologyReference } from "@party-stack/ontology-spec";

// Each private dependency is already bound to the caller and target. Only a
// reference read from a row needs the host to verify the source and choose a target.
const valueCodec = Table.make<unknown>({ name: "object-import" });
export type ReadValue = (action?: string) => Promise<string | undefined>;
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
export const serveImports = Effect.fnUntraced(function* (hasEgressProperties: boolean) {
    const invocation = yield* CurrentInvocation;
    if (!invocation) return {};
    const hasImports = Object.keys(invocation.imports).length > 0;
    const egress =
        hasImports || hasEgressProperties || Object.keys(invocation.egress ?? {}).length
            ? yield* serveEgress(invocation)
            : undefined;
    const run = Effect.runPromiseWith(yield* Effect.context<never>());
    const readers: Record<string, ReadValue> = Object.create(null);
    for (const [name, read] of Object.entries(invocation.values ?? {}))
        readers[name] = (action) =>
            run(
                Effect.scoped(read(action)).pipe(
                    Effect.map((value) => valueCodec.encode(value)),
                    Effect.catch(() => Effect.succeed(undefined))
                )
            );
    // Workers RPC accepts only plain records of callable stubs.
    const values = Object.keys(readers).length ? { ...readers } : undefined;
    if (!hasImports) return { egress, values };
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
    return { imports, follow, egress, values };
});

type Access = Effect.Success<ReturnType<typeof receiveEgress>>["forView"];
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
        egress: access(via),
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
    egress?: RemoteEgress,
    supplied?: Readonly<Record<string, Rpc.Stub<ReadValue>>>
) {
    const values: Record<string, (action?: string) => Effect.Effect<unknown, BackendError>> =
        Object.create(null);
    for (const [slot, read] of Object.entries(supplied ?? {})) {
        const resolve = yield* retain(read);
        values[slot] = (action) =>
            Effect.tryPromise({ try: async () => await resolve(action), catch: missing }).pipe(
                Effect.flatMap((value) =>
                    value === undefined
                        ? Effect.fail(missing())
                        : Effect.try({ try: () => valueCodec.decode(value), catch: missing })
                )
            );
    }
    const { forView, ...access } = yield* receiveEgress(view, egress);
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
                // This first locator is also the root of any nested egress grants.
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
        values: Object.freeze(values),
        imports: Object.freeze(Object.fromEntries(entries)) satisfies Readonly<
            Record<string, InvocationImport>
        >,
        open,
    };
});
