import {
    makeOntologyReplica,
    type OntologyEndpoint,
    type OntologyEndpointOptions,
} from "@party-stack/ontology";
import { OntologyDescriptionCodec } from "@party-stack/ontology-backend/description";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { makeReplicaHost } from "@party-stack/ontology-host";
import { OntologyIRSchema } from "@party-stack/ontology-spec/effect";
import { Table } from "@party-stack/ontology-storage/tables";
import { Runtime, Platform, MemoryRuntime } from "@party-stack/runtime";
import { Effect, Layer, Schema, type Scope } from "effect";
import { appId, grants, type AppId } from "./artifact";
import { journal } from "./journal";
import { device, type Catalog, type Device, type Installation, type Workspace } from "./model";
import type { BackendError } from "@party-stack/ontology-backend";

export type Connect = (
    name: "catalog" | "workspace" | "journal",
    options?: OntologyEndpointOptions
) => Effect.Effect<OntologyEndpoint, BackendError, Scope.Scope>;
export type Profile = { site: string; user: string };

// Group membership comes from the host AND each local installation.
// A downloaded package cannot nominate itself into a different app's store.
export const group = "writers";
export const eligible = (id: AppId) => grants[id].groups.some((g) => g === group);
export function partition(profile: Profile, row: Pick<Installation, "id" | "group">) {
    const app = appId(row.id);
    if (row.group && (row.group !== group || !eligible(app))) throw new Error("Unapproved app group.");
    return JSON.stringify([
        "desktop",
        profile.site,
        profile.user,
        ...(row.group ? ["group", row.group] : ["app", app]),
    ]);
}

// Persist the server's accepted public binding alongside local choices.
// The RPC client fences requests with that binding even on a cold reopen.
const contract = Schema.Struct({
    description: Schema.toType(OntologyDescriptionCodec),
    ir: OntologyIRSchema,
});
const contracts = Table.make<unknown>({ name: "desktop.contracts" });
export const makeConnections = Effect.fn("Desktop.connections")(function* (
    profile: Profile,
    connect: Connect,
    hydrate?: string
) {
    const platform = yield* Platform;
    const key = JSON.stringify(["desktop", profile.site, profile.user]);
    const runtime = yield* platform.acquire({ owner: profile.user, namespace: key });
    const backend = yield* makeOwnedBackend({ ir: device }).pipe(Effect.provideService(Runtime, runtime));
    const memory = yield* Layer.build(Platform.layer(MemoryRuntime.layer));
    const local = yield* makeOntologyReplica<Device>({ ir: device, backend }).pipe(
        Effect.provideContext(memory)
    );

    const open = Effect.fn("Desktop.connect")(function* (name: "catalog" | "workspace") {
        const stored = yield* runtime.tables.get(contracts, name);
        const retained =
            stored === undefined ? undefined : yield* Schema.decodeUnknownEffect(contract)(stored);
        const client = yield* connect(name, retained);
        if (!retained && client.ir)
            yield* runtime.tables.put(contracts, name, { description: client.description, ir: client.ir });
        return client;
    });
    const store = yield* makeOntologyReplica<Catalog>({
        id: key + "-store",
        hydrate,
        client: Effect.succeed(yield* open("catalog")),
    });
    const workspace = Effect.fn("Desktop.openWorkspace")(function* (namespace: string) {
        const endpoint = yield* open("workspace");
        return yield* makeOntologyReplica<Workspace>({
            id: namespace,
            client: Effect.succeed(endpoint),
            writes: { defaultVisibility: "optimistic" },
        }).pipe(Effect.provideService(Platform, platform));
    });
    const guests = yield* makeReplicaHost({
        scope: partition(profile, { id: "guide", group: "" }),
        idleRetentionMs: 0,
        resolve: {
            journal: {
                ir: journal,
                context: { user: profile.user },
                upstream: { client: { ontology: (_, options) => connect("journal", options) } },
            },
        },
    });
    return { store, local, workspace, runtime, backend, guests };
});
