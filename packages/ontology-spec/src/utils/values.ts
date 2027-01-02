import type { OntologyDefinition } from "../model.js";
import type { Temporal } from "temporal-polyfill";

declare const nominal: unique symbol;
/** Compile-time identity only. Decode untrusted input before accepting it. */
export type Nominal<T, Origin extends string, Name extends string> = T & {
    readonly [nominal]: { readonly [O in Origin]: { readonly [N in Name]: true } };
};

export type integer = number;

export type float = number;

export type double = number;

export type geopoint = { lat: double; lon: double };

export type date = Temporal.PlainDate;

export type timestamp = Temporal.Instant;

export type Union<T extends Record<string, unknown>> = {
    [K in keyof T]: { kind: K; value: T[K] };
}[keyof T];

export type Result<T, E> = Union<{ ok: T; err: E }>;

declare const encryptedValueType: unique symbol;

/** Opaque encrypted data. Reading a record never implicitly decrypts it. */
export interface Encrypted<T = unknown> {
    readonly ciphertext: string;
    readonly source?: {
        readonly objectType: string;
        readonly primaryKey: string | number;
        readonly property: string;
    };
    readonly [encryptedValueType]?: T;
}

export type attachment<Type extends string = string> = {
    id: string;
    type?: Type;
    source?: {
        objectType: string;
        primaryKey: string | number;
        property: string;
    };
};

declare const referenceModel: unique symbol;

/** A reference identifies one instance in the enclosing deployment. Its source
 * is a locator for a fresh policy check, never a bearer credential. */
export interface OntologyReference<
    Ontology extends string = string,
    Model extends OntologyDefinition = OntologyDefinition,
> {
    /** Type-only witness. The wire value carries only identity and the source locator. */
    readonly [referenceModel]?: Model;
    readonly ontology: Ontology;
    readonly id: string;
    readonly source?: {
        readonly objectType: string;
        readonly primaryKey: string | number;
        readonly property: string;
    };
}

/** A read-only identity. Only the action writing its owning property controls its lifetime. */
export interface Subscription {
    readonly subscriptionId: string;
}

/** An egress property identifies the binding, never a URL, credential or
 * user-selected connection ID. The owning record determines the connection. */
export interface EgressReference<Egress extends string = string> {
    readonly egress: Egress;
    /** Opaque approval issued by the host. Fixed imports have no grant. */
    readonly grant?: string;
    readonly source?: OntologyReference["source"];
}
