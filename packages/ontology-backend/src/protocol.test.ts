import { Table } from "@party-stack/ontology-storage/tables";
import { Schema } from "effect";
import { expect, test } from "vitest";
import { DeliveryFrameCodec } from "./delivery.js";
import { OntologyDescriptionCodec } from "./description.js";
import { ClientStateCodec, ClientViewCodec, PendingActionSchema, protocolValueCodec } from "./protocol.js";
import type { DeliveryFrame } from "./delivery.js";
import type { ClientState } from "./protocol.js";

test("offline bindings normalize old capabilities and keep them across another save", () => {
    const decode = Schema.decodeUnknownSync(OntologyDescriptionCodec);
    const saved = decode({
        version: 2,
        sourceId: "cached",
        supportsIdempotency: true,
        replication: "speculative",
        stateDelivery: true,
        delivery: true,
        changes: true,
        changeTypes: ["Task"],
        watchChanges: true,
        queries: true,
        actionParameterResolution: true,
    });
    expect(saved).toMatchObject({
        delivery: true,
        speculative: { delivery: true, updateView: true },
        changes: { mode: "journal", objectTypes: ["Task"], watch: true },
        resolveActionParameters: true,
    });
    expect(saved).not.toHaveProperty("replication");
    expect(saved).not.toHaveProperty("query");
    expect(decode(JSON.parse(JSON.stringify(Schema.encodeSync(OntologyDescriptionCodec)(saved))))).toEqual(
        saved
    );
});

test("protocol codecs preserve storage values through an actual JSON round trip", () => {
    const value = {
        id: "one",
        nested: {
            bigint: 9007199254740993n,
            date: new Date("2026-10-20T12:00:00Z"),
            map: new Map([["one", new Set([1, 2])]]),
        },
    };
    const state: ClientState = {
        state: {
            sourceId: "source",
            revision: 1,
            definition: "{}",
            objects: [{ objectType: "Item", base: [{ key: "one", value }], overrides: [] }],
            pending: [],
            completed: [],
        },
        client: {
            client: { sourceId: "source", clientId: "client", resumeKey: "key" },
            connectionId: "connection",
            expiresAt: 100,
            acceptedThrough: 0,
            acknowledgedThrough: 0,
            deliveredThrough: 0,
            deliveredRevision: 1,
            appliedRevision: 0,
        },
    };
    const encoded = Schema.encodeSync(ClientStateCodec)(state);
    const decoded = Schema.decodeUnknownSync(ClientStateCodec)(JSON.parse(JSON.stringify(encoded)));
    const restored = decoded.state.objects[0]!.base[0]!.value;
    expect(restored).toEqual(value);
});

test("a pending action from an older peer decodes without its removed touchedTypes field", () => {
    const codec = protocolValueCodec(PendingActionSchema);
    const action = {
        invocation: { id: "a1", name: "write", parameters: {} },
        requestIdentity: "a1",
        createdAt: 1,
        sequence: 1,
        state: "queued" as const,
        optimistic: true,
        attempts: 0,
    };
    const older = Table.make({ name: "wire" }).encode({ ...action, touchedTypes: ["Item"] });
    expect(Schema.decodeUnknownSync(codec)(older)).toEqual(action);
});

test("protocol decoding rejects invalid counters and unsupported query operators", () => {
    const encode = (input: unknown) => Table.make({ name: "wire" }).encode(input);
    const view = {
        generation: 1,
        query: { select: [{ kind: "rawSql", text: "DROP TABLE items" }] },
    };
    expect(() => Schema.decodeUnknownSync(ClientViewCodec)(encode(view))).toThrow();
    expect(() => Schema.decodeUnknownSync(ClientViewCodec)(encode({ ...view, generation: -1 }))).toThrow(/./);
    expect(() => Schema.decodeUnknownSync(ClientViewCodec)("not an encoded value")).toThrow(
        /Invalid ontology protocol encoding/
    );
});

test.each(["HTTP JSON", "worker structured clone"] as const)(
    "%s preserves cached availability independently of complete coverage in both state protocols",
    (transport) => {
        const wire = (encoded: string): unknown =>
            transport === "HTTP JSON" ? JSON.parse(JSON.stringify(encoded)) : structuredClone(encoded);
        for (const proof of [
            { complete: false, cached: true },
            { complete: false, cached: false },
            { complete: false },
            { complete: true },
        ]) {
            const coverage = [{ subset: { objectType: "Item" }, ...proof }];
            const state: ClientState = {
                coverage,
                state: {
                    sourceId: "source",
                    revision: 1,
                    definition: "{}",
                    objects: [],
                    pending: [],
                    completed: [],
                },
                client: {
                    client: { sourceId: "source", clientId: "client", resumeKey: "key" },
                    connectionId: "connection",
                    expiresAt: 100,
                    acceptedThrough: 0,
                    acknowledgedThrough: 0,
                    deliveredThrough: 0,
                    deliveredRevision: 1,
                    appliedRevision: 0,
                },
            };
            const frame: DeliveryFrame = {
                streamId: "stream",
                sequence: 1,
                previous: 0,
                part: 0,
                kind: "snapshot",
                end: true,
                changes: [],
                metadata: {
                    sourceId: "source",
                    schemaHash: "schema",
                    generation: 1,
                    revision: 1,
                    coverage,
                },
            };
            expect(
                Schema.decodeUnknownSync(ClientStateCodec)(wire(Schema.encodeSync(ClientStateCodec)(state)))
                    .coverage
            ).toEqual(coverage);
            expect(
                Schema.decodeUnknownSync(DeliveryFrameCodec)(
                    wire(Schema.encodeSync(DeliveryFrameCodec)(frame))
                ).metadata?.coverage
            ).toEqual(coverage);
        }
    }
);
