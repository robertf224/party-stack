import { TypeDef as Type } from "../ir/generated/builders.js";
import { resolveType } from "./types.js";
import type { OntologyIR, TypeDef, ObjectTypeDef } from "../ir/generated/types.js";

/** Internal shape of a bound invocation. Only the account survives the session. */
export function callerType(ir: OntologyIR): TypeDef | undefined {
    const session = ir.context?.type;
    if (!ir.user) return session;
    const type = session && resolveType(ir, session);
    if (type && type.kind !== "struct") throw new TypeError("Expected a record of request inputs.");
    return Type.struct({
        fields: [{ name: "user", displayName: "User", type: ir.user }, ...(type?.value.fields ?? [])],
    });
}

export function userObjectName(ir: Pick<OntologyIR, "user" | "types">): string | undefined {
    if (!ir.user) return;
    const type = resolveType(ir, ir.user);
    const ref = type.kind === "optional" ? resolveType(ir, type.value.type) : type;
    return ref.kind === "objectReference" ? ref.value.objectType : undefined;
}

/** Resolve against the owning schema, before filtering the public directory. */
export function userObject(ir: OntologyIR): ObjectTypeDef | undefined {
    const name = userObjectName(ir);
    if (name === undefined) return;
    const object = ir.objectTypes.find((o) => o.name === name);
    if (!object) throw new TypeError("Unknown user object type.");
    return object;
}

/** An exported contract can hide the directory and still expose its scalar account ID. */
export function publicUserType(ir: OntologyIR, objects: readonly ObjectTypeDef[]): TypeDef | undefined {
    const object = userObject(ir);
    if (!object || objects.some((o) => o.name === object.name)) return ir.user;
    const key = object.properties.find((p) => p.name === object.primaryKey);
    if (!key) throw new TypeError("User object has no primary key.");
    return resolveType(ir, ir.user!).kind === "optional" ? Type.optional(key.type) : key.type;
}

/** A private action must not be discoverable through a public lifecycle. */
export function projectLifecycle<T extends ObjectTypeDef>(object: T, visible: ReadonlySet<string>): T {
    if (!object.lifecycle) return object;
    const entries = Object.entries(object.lifecycle).filter(([, name]) => visible.has(name));
    return { ...object, lifecycle: Object.fromEntries(entries) };
}

/** Stable identity within the host's authentication domain. A person and a
 * service account use the same identifier. No claims or tokens belong here. */
export type UserId = string | number;

/** Split an already projected caller. The host's unprojected principal never
 * crosses the handler boundary. A missing session is normal for durable work. */
export function handlerIdentity(context: Readonly<Record<string, unknown>>) {
    const { user, ...session } = context;
    return { user: user === undefined ? undefined : userId(user), session: Object.freeze(session) };
}
export function userId(value: unknown): UserId {
    if (typeof value === "string" && value.trim()) return value;
    if (typeof value === "number" && Number.isSafeInteger(value)) return value;
    throw new TypeError("Expected a nonempty string or integer ID for context.user.");
}

/** Device caches and pending actions belong to one account. Claims such as roles
 * may change without changing that account. Hosted instances supply their own
 * opaque key when the projected ontology cannot disclose the caller's identity. */
export function replicaOwner(context: Readonly<Record<string, unknown>>): string {
    if (!Object.hasOwn(context, "user") || context.user === undefined) return "anonymous";
    const user = userId(context.user);
    // Keep existing string owners addressable. Escape reserved encodings (including
    // legacy compound owners) so that no account can alias a different store.
    if (typeof user === "string")
        return user === "anonymous" || /^(?:account|context|hosted):/.test(user)
            ? "account:" + JSON.stringify(user)
            : user;
    return "account:" + user;
}
