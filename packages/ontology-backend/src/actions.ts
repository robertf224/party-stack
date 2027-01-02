import { booleanValue, equalValues, evaluateOperator } from "@party-stack/ontology-spec/query/ir";
import {
    getAtPath,
    moduleInput,
    patchAtPath,
    resolveType,
    getActionTargetType,
    unwrapType,
    unwrapValueType,
    resolveRelatedLink,
    isRelatedFromForeignKeySource,
    bindLookupScope,
    resolveLookupReference,
    certain,
} from "@party-stack/ontology-spec/utils";
import { eq, field, withObjectSources } from "@party-stack/ontology-storage";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, Schema } from "effect";
import { Temporal } from "temporal-polyfill";
import { BackendError, schemaValidationIssues } from "./errors.js";
import { CurrentInvocation } from "./invocation.js";
import { executeQuery } from "./query.js";
import { actionGrants, actionReferenceIssues } from "./references.js";
import type { ActionRequest } from "./index.js";
import type { OwnedReadTransaction, OwnedTransaction } from "./owned.js";
import type {
    ActionTypeDef,
    Expression,
    OntologyIR,
    OntologyReference,
    ObjectTypeDef,
    ObjectEdit,
    TypeDef,
    QueryDocument,
} from "@party-stack/ontology-spec";
import type { CompiledEffectSchemas } from "@party-stack/ontology-spec/effect";
import type { LookupScope, Uncertain } from "@party-stack/ontology-spec/utils";
import type { Key } from "@party-stack/ontology-storage";

export type ActionMutator = (
    tx: ActionTransaction,
    request: ActionRequest,
    context: Record<string, unknown>
) => Effect.Effect<unknown, BackendError>;
export interface ActionTransaction extends OwnedTransaction {
    readonly query: (
        document: QueryDocument,
        options?: { readonly inputs?: Record<string, unknown> }
    ) => Effect.Effect<Record<string, unknown>, BackendError>;
}
export type ActionMutatorRegistry = Readonly<Record<string, ActionMutator>>;
export interface ActionExecutionOptions {
    readonly ir: OntologyIR;
    readonly tx: OwnedTransaction;
    readonly request: ActionRequest;
    readonly context?: Record<string, unknown>;
    readonly mutators?: ActionMutatorRegistry;
    readonly resolveOnly?: boolean;
    /** Speculative allocations are stable for replay, but cannot name a committed instance. */
    readonly prediction?: boolean;
}
const failure = (message: string, kind: BackendError["kind"] = "InvalidRequest", cause?: unknown) =>
    new BackendError({ operation: "action.execute", kind, retryable: false, message, cause });
const scalar = <A>(compute: () => A) =>
    Effect.try({
        try: compute,
        catch: (cause) =>
            failure(
                cause instanceof Error ? cause.message : "Invalid expression values.",
                "InvalidRequest",
                cause
            ),
    });
const defect = (cause: unknown) =>
    Effect.fail(
        cause instanceof BackendError ? cause : failure("Action execution failed.", "Internal", cause)
    );
class Reference {
    constructor(
        readonly objectType: string,
        readonly key: unknown,
        readonly optional: boolean
    ) {}
}
class Loaded {
    constructor(
        readonly objectType: string,
        readonly value: Record<string, unknown>
    ) {}
}
// A map introduces a lexical binding and an allocation coordinate. Use the
// item index, not the value, since identical items still get separate instances.
interface Local {
    readonly parent?: Local;
    readonly lookup: LookupScope;
    readonly binding: string;
    readonly source: Expression;
    readonly item: unknown;
    readonly index: number;
}
interface Allocation {
    readonly id: string;
    readonly inputs: Record<string, unknown>;
    readonly provider: unknown;
    readonly items: readonly unknown[];
    readonly exports: Map<string, OntologyReference>;
}
interface InstanceSite {
    readonly signature: unknown;
    readonly allocations: Map<string, Allocation>;
}
const invalidInstance = () => failure("Inconsistent module instance inputs.", "InvalidConfiguration");
/** Internal partial-default evaluation; never part of the backend error contract. */
class UnresolvedInput extends Schema.TaggedError<UnresolvedInput>()("UnresolvedActionInput", {
    parameter: Schema.String,
}) {}
const unwrapped = (value: unknown): unknown => {
    if (value instanceof Reference) return value.key;
    if (value instanceof Loaded) return value.value;
    if (Array.isArray(value)) return value.map(unwrapped);
    if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype)
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unwrapped(v)]));
    return value;
};
const keyOf = (value: unknown) =>
    typeof value === "string" || typeof value === "number"
        ? Effect.succeed(value)
        : Effect.fail(failure("Object reference requires a primary key."));

/** Portable action expressions read only the supplied transaction. No collection, remote demand or runtime lifecycle. */
export const actionExpressions = (options: {
    readonly ir: OntologyIR;
    readonly tx: OwnedReadTransaction & Pick<OwnedTransaction, "subscribe" | "captureOntologyInputs">;
    readonly request: ActionRequest;
    readonly context?: Record<string, unknown>;
    readonly prediction?: boolean;
    readonly resolveParameter?: (name: string) => Effect.Effect<unknown, BackendError>;
}) => {
    const { ir, tx, request } = options;
    const action = ir.actionTypes.find((a) => a.name === request.name);
    const parameters: Record<string, unknown> = { ...request.parameters };
    const resolving = new Set<string>();
    const grants = actionGrants(ir);
    // Action-local only. Neither a replay seed nor another invocation can
    // reopen a committed allocation by reusing the program's ordinal.
    const instances = new Map<number, InstanceSite>();
    const object = (name: string) => {
        const type = ir.objectTypes.find((t) => t.name === name);
        return type
            ? Effect.succeed(type)
            : Effect.fail(failure(`Unknown object type "${name}".`, "InvalidConfiguration"));
    };
    const resolveParameter = Effect.fnUntraced(function* (
        name: string
    ): Effect.fn.Return<unknown, BackendError | UnresolvedInput> {
        if (parameters[name] !== undefined) return parameters[name];
        const parameter = action?.parameters.find((p) => p.name === name);
        if (!parameter?.defaultValue) return undefined;
        if (resolving.has(name))
            return yield* failure(`Circular action parameter default for "${name}".`, "InvalidConfiguration");
        resolving.add(name);
        return yield* raw(parameter.defaultValue, ["parameter", name]).pipe(
            Effect.map(unwrapped),
            Effect.tap((value) =>
                Effect.sync(() => {
                    if (value !== undefined) parameters[name] = value;
                })
            ),
            Effect.ensuring(Effect.sync(() => resolving.delete(name)))
        );
    });
    const issue = Effect.fnUntraced(function* (ontology: string, id: string, inputs: unknown) {
        const ref = { ontology, id };
        if (!options.prediction) {
            if (tx.captureOntologyInputs) yield* tx.captureOntologyInputs(ref, inputs);
            else if (inputs !== undefined)
                return yield* failure("Instance inputs require a hosted action.", "NotImplemented");
        }
        return grants?.create(ref) ?? ref;
    });
    const instantiate = Effect.fnUntraced(function* (
        instance: number,
        ontology: string,
        inputs: Expression | undefined,
        locals?: Local
    ): Effect.fn.Return<OntologyReference, BackendError | UnresolvedInput> {
        if (!Number.isSafeInteger(instance) || instance < 0 || inputs?.kind !== "struct")
            return yield* invalidInstance();
        const pin = moduleInput(ontology);
        const { fields } = inputs.value;
        const names = new Set(fields.map((f) => f.name));
        if (names.size !== fields.length || !names.has(pin)) return yield* invalidInstance();

        // Projections can be in different assignments or different maps.
        // Only the pin's field name may vary. In particular, never substitute
        // a different provider or implicitly zip two unrelated lists.
        const maps = [];
        const position = [];
        const items = [];
        for (let frame = locals; frame; frame = frame.parent) {
            maps.push([frame.binding, frame.source]);
            position.push(frame.index);
            items.push(frame.item);
        }
        const signature = {
            maps,
            fields: fields.map((f) => (f.name === pin ? { name: null, value: f.value } : f)),
        };
        let site = instances.get(instance);
        if (!site) {
            site = { signature, allocations: new Map() };
            instances.set(instance, site);
        } else if (!equalValues(site.signature, signature)) return yield* invalidInstance();
        const key = JSON.stringify(position);
        let allocation = site.allocations.get(key);
        if (!allocation) {
            const path = ["instance", instance, ...position];
            const result = unwrapped(yield* raw(inputs, path, locals)) as Record<string, unknown>;
            const { [pin]: provider, ...values } = result;
            if (provider == null) return yield* invalidInstance();
            allocation = {
                id: options.prediction
                    ? "optimistic:" + JSON.stringify([request.id, path])
                    : crypto.randomUUID(),
                inputs: values,
                provider,
                items,
                exports: new Map(),
            };
            site.allocations.set(key, allocation);
        } else if (!equalValues(allocation.items, items)) return yield* invalidInstance();

        const prior = allocation.exports.get(ontology);
        if (prior) return prior;
        const ref = yield* issue(ontology, allocation.id, {
            ...allocation.inputs,
            [pin]: allocation.provider,
        });
        allocation.exports.set(ontology, ref);
        return ref;
    });
    const raw = Effect.fnUntraced(function* (
        e: Expression,
        location: readonly (string | number)[],
        locals?: Local
    ): Effect.fn.Return<unknown, BackendError | UnresolvedInput> {
        const child = (node: Expression, segment: string) => raw(node, [...location, segment], locals);
        switch (e.kind) {
            case "literal":
                return e.value.value;
            case "inputReference": {
                const value = yield* (
                    options.resolveParameter?.(e.value.name) ?? resolveParameter(e.value.name)
                );
                const parameter = action?.parameters.find((p) => p.name === e.value.name);
                if (!parameter) return yield* failure(`Unknown action parameter "${e.value.name}".`);
                const { type, isOptional } = unwrapType(resolveType(ir, parameter.type));
                if (value === undefined && !isOptional)
                    return yield* new UnresolvedInput({ parameter: parameter.name });
                return type.kind === "objectReference"
                    ? new Reference(type.value.objectType, value, isOptional)
                    : value;
            }
            case "user":
                return options.context?.user;
            case "contextReference":
                return options.context?.[e.value.name];
            case "localReference":
                for (let frame = locals; frame; frame = frame.parent)
                    if (frame.binding === e.value.name) return frame.item;
                return yield* failure(`Unknown expression binding "${e.value.name}".`);
            case "getAt": {
                const source = yield* child(e.value.source, "source");
                if (source instanceof Reference)
                    return yield* failure(
                        "An object reference must be looked up before accessing properties."
                    );
                return getAtPath(source instanceof Loaded ? source.value : source, e.value.path);
            }
            case "lookup": {
                const reference = resolveLookupReference(
                    ir,
                    e.value.reference,
                    action?.parameters,
                    locals?.lookup
                );
                if (!reference)
                    return yield* failure(
                        "Lookup requires an input/context object-reference path or a MAP binding over one."
                    );
                const valueKey = unwrapped(yield* child(e.value.reference, "reference"));
                if (valueKey == null) return undefined;
                const key = yield* keyOf(valueKey);
                const value = yield* tx.get(reference.objectType, key);
                if (!value && !reference.optional)
                    return yield* failure(`Missing loaded "${reference.objectType}" object.`, "NotFound");
                if (!value) return undefined;
                if (!grants) return new Loaded(reference.objectType, value);
                const type = yield* object(reference.objectType);
                grants.read(type.properties, value);
                return new Loaded(
                    reference.objectType,
                    tx.captureOntologyInputs
                        ? withObjectSources({ ir, objectType: type, object: value, key })
                        : value
                );
            }
            case "related": {
                const source = yield* child(e.value.source, "source");
                if (!(source instanceof Loaded))
                    return yield* failure("Related requires an ontology object.");
                const link = resolveRelatedLink(ir, source.objectType, e.value.link);
                if (!link) return yield* failure(`Unknown relationship "${e.value.link}".`);
                const ownFK = isRelatedFromForeignKeySource(link, source.objectType, e.value.link);
                if (!ownFK && link.cardinality === "many")
                    return yield* failure(
                        "To-many related expressions are not supported in action execution yet.",
                        "NotImplemented"
                    );
                const sourceType = yield* object(source.objectType);
                const target = yield* object(ownFK ? link.target.objectType : link.source.objectType);
                const key = ownFK
                    ? getAtPath(source.value, link.foreignKey.split("."))
                    : source.value[sourceType.primaryKey];
                if (key == null) return undefined;
                const rows = yield* tx.loadSubset(target.name, {
                    where: eq(
                        field(...(ownFK ? target.primaryKey : link.foreignKey).split(".")),
                        yield* keyOf(key)
                    ),
                    limit: 2,
                });
                if (rows.length > 1)
                    return yield* failure(
                        "To-one relationship returned multiple objects.",
                        "InvalidResponse"
                    );
                const row = rows[0];
                if (!row) return undefined;
                grants?.read(target.properties, row.value);
                return new Loaded(
                    target.name,
                    grants && tx.captureOntologyInputs
                        ? withObjectSources({ ir, objectType: target, object: row.value, key: row.key })
                        : row.value
                );
            }
            case "struct": {
                const entries = [];
                for (const f of e.value.fields)
                    entries.push([f.name, yield* raw(f.value, [...location, "field", f.name], locals)]);
                return Object.fromEntries(entries);
            }
            case "map": {
                const source = yield* child(e.value.source, "source");
                if (source === undefined) return undefined;
                if (!Array.isArray(source)) return yield* failure("Map source must resolve to a list.");
                const lookupScope = bindLookupScope(ir, e.value, action?.parameters, locals?.lookup);
                return yield* Effect.forEach(source, (item, index) =>
                    raw(e.value.body, [...location, "item", index], {
                        parent: locals,
                        lookup: lookupScope,
                        binding: e.value.binding,
                        source: e.value.source,
                        item,
                        index,
                    })
                );
            }
            case "subscribe": {
                const definition = unwrapped(yield* child(e.value.expression, "definition"));
                if (options.prediction)
                    return { subscriptionId: "optimistic:" + JSON.stringify([request.id, location]) };
                if (!tx.subscribe)
                    return yield* failure("Subscriptions are unavailable in this action.", "NotImplemented");
                return yield* tx.subscribe(definition);
            }
            case "deriveEgress": {
                const slot = e.value.egress;
                const invocation = yield* CurrentInvocation;
                const issuers = invocation?.egressIssuers;
                if (
                    options.prediction ||
                    !grants ||
                    !issuers ||
                    !Object.hasOwn(issuers, slot) ||
                    !issuers[slot] ||
                    (invocation?.egress && Object.hasOwn(invocation.egress, slot))
                )
                    return yield* failure("Egress approval is unavailable.", "Forbidden");
                return grants.deriveEgress(slot, issuers[slot]);
            }
            case "createOntology": {
                const { ontology, inputs, instance } = e.value;
                if (instance !== undefined) return yield* instantiate(instance, ontology, inputs, locals);
                const id = options.prediction
                    ? "optimistic:" + JSON.stringify([request.id, location])
                    : crypto.randomUUID();
                return yield* issue(
                    ontology,
                    id,
                    inputs ? unwrapped(yield* child(inputs, "inputs")) : undefined
                );
            }
            case "uuid": {
                if (!request.replay) return crypto.randomUUID();
                const digest = yield* Effect.tryPromise({
                    try: () =>
                        crypto.subtle.digest(
                            "SHA-256",
                            new TextEncoder().encode(JSON.stringify([request.replay!.seed, location]))
                        ),
                    catch: (cause) => failure("Could not derive replay UUID.", "Internal", cause),
                });
                const bytes = new Uint8Array(digest).slice(0, 16);
                bytes[6] = (bytes[6]! & 0x0f) | 0x80;
                bytes[8] = (bytes[8]! & 0x3f) | 0x80;
                const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
                return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
            }
            case "now":
                return yield* Effect.try({
                    try: () =>
                        request.replay ? Temporal.Instant.from(request.replay.now) : Temporal.Now.instant(),
                    catch: (cause) => failure("Invalid replay time.", "InvalidRequest", cause),
                });
            case "case": {
                for (const [index, branch] of e.value.branches.entries()) {
                    const condition = unwrapped(
                        yield* raw(branch.condition, [...location, "branch", index, "condition"], locals)
                    );
                    if (yield* scalar(() => booleanValue(condition)))
                        return yield* raw(branch.result, [...location, "branch", index, "result"], locals);
                }
                return yield* child(e.value.else, "else");
            }
            case "exists":
                return yield* failure("EXISTS is not supported in action expressions yet.", "NotImplemented");
            case "metadata":
                return yield* failure(
                    "Attachment metadata requires a query or an attachment check.",
                    "NotImplemented"
                );
            case "count":
            case "sum":
            case "avg":
            case "min":
            case "max":
            case "percentile":
            case "timeBucket":
                return yield* failure(
                    "Aggregates and time buckets are not supported in action expressions.",
                    "NotImplemented"
                );
            default: {
                const nodes =
                    "expression" in e.value
                        ? [e.value.expression]
                        : "expressions" in e.value
                          ? e.value.expressions
                          : [e.value.left, e.value.right];
                const values: Uncertain<unknown>[] = [];
                for (const [index, node] of nodes.entries()) {
                    const resolved = yield* raw(node, [...location, "operand", index], locals);
                    const value = unwrapped(resolved);
                    // Preserve reference/entity identity for subsequent traversal.
                    if (e.kind === "coalesce" && value != null) return resolved;
                    values.push(certain(value));
                    if (
                        (e.kind === "and" || e.kind === "or") &&
                        (yield* scalar(() => booleanValue(value))) === (e.kind === "or")
                    )
                        break;
                }
                const result = yield* scalar(() => evaluateOperator(e, values));
                // All action inputs are concrete; uncertainty belongs to draft/query evaluation.
                if (!result.certain) return yield* failure("Action expression depends on unavailable data.");
                return result.value;
            }
        }
    });
    const evaluate = (expression: Expression, location: readonly (string | number)[] = [], locals?: Local) =>
        raw(expression, location, locals).pipe(
            Effect.map(unwrapped),
            Effect.catchTag("UnresolvedActionInput", (error) =>
                Effect.fail(failure(`Missing action parameter "${error.parameter}".`))
            ),
            Effect.catchDefect(defect)
        );
    return {
        evaluate,
        grants,
        resolve: Effect.gen(function* () {
            if (!action) return yield* failure("Action is unavailable.", "NotFound");
            for (const parameter of action.parameters)
                yield* resolveParameter(parameter.name).pipe(
                    Effect.catchTag("UnresolvedActionInput", () => Effect.void)
                );
            return parameters;
        }).pipe(Effect.catchDefect(defect)),
    };
};

const targetType = (ir: OntologyIR, object: ObjectTypeDef, path: readonly string[]): TypeDef | undefined => {
    let current: TypeDef | undefined = { kind: "struct", value: { fields: object.properties } };
    for (const segment of path) {
        if (!current) break;
        current = resolveType(ir, current);
        while (current.kind === "optional") current = resolveType(ir, current.value.type);
        current =
            current.kind === "struct"
                ? current.value.fields.find((f) => f.name === segment)?.type
                : current.kind === "map"
                  ? current.value.valueType
                  : current.kind === "list"
                    ? current.value.elementType
                    : undefined;
    }
    return current;
};
/** Shared authoritative execution and local replay. Transaction/commit ownership stays with the caller. */
export const executeAction = Effect.fn("Action.execute")(function* (options: ActionExecutionOptions) {
    const { ir, tx, request } = options;
    const action = ir.actionTypes.find((a) => a.name === request.name);
    if (!action) return yield* failure("Action is unavailable.", "NotFound");
    const expressions = actionExpressions(options);
    const parameters = yield* expressions.resolve;
    if (options.resolveOnly) return { parameters, result: undefined };
    expressions.grants?.read(action.parameters, parameters);
    // A prediction can describe a remote or opaque action. Never use one
    // to modify the authority, including during an atomic continuation.
    // An explicitly supplied portable prediction (including an empty
    // opt-out) replaces the local handler. A registered local predictor
    // takes precedence over guessing from the authoritative edits.
    const mutator = options.prediction && action.prediction ? undefined : options.mutators?.[request.name];
    const program = options.prediction
        ? (action.prediction ?? (mutator ? undefined : action.program))
        : action.program;
    let remaining = 100_000;
    const executeEdits = Effect.fnUntraced(function* (
        edits: readonly ObjectEdit[],
        path: readonly (number | string)[],
        locals?: Local
    ): Effect.fn.Return<void, BackendError> {
        for (const [index, step] of edits.entries()) {
            if (--remaining < 0) return yield* failure("Atomic edit budget exceeded.");
            if (step.kind === "forEach") {
                const { source, binding, edits: body } = step.value;
                const list = yield* expressions.evaluate(
                    source,
                    ["program", "edits", ...path, index, "source"],
                    locals
                );
                if (list === undefined) continue;
                if (!Array.isArray(list) || !body.length)
                    return yield* failure("Expected a list and edits in forEach.");
                const lookup = bindLookupScope(ir, step.value, action.parameters, locals?.lookup);
                for (const [i, item] of list.entries()) {
                    yield* executeEdits(body, [...path, index, "item", i], {
                        binding,
                        item,
                        index: i,
                        source,
                        parent: locals,
                        lookup,
                    });
                }
                continue;
            }
            if (step.kind === "if") {
                // Use CASE's predicate semantics and evaluate it only once,
                // even when an edit changes the object it reads.
                const condition = yield* expressions.evaluate(
                    step.value.condition,
                    ["program", "edits", ...path, index, "condition"],
                    locals
                );
                const branch = (yield* scalar(() => booleanValue(condition))) ? "then" : "else";
                yield* executeEdits(step.value[branch], [...path, index, branch], locals);
                continue;
            }
            let type: ObjectTypeDef | undefined;
            let keys: Key[] = [];
            if (step.kind === "createObject")
                type = ir.objectTypes.find((t) => t.name === step.value.objectType);
            else {
                const parameter = action.parameters.find((p) => p.name === step.value.object.name);
                const target = parameter && getActionTargetType(ir, unwrapType(parameter.type).type);
                type = target && ir.objectTypes.find((t) => t.name === target.objectType);
                const value = parameters[step.value.object.name];
                // A list target applies the step to each referenced object; an absent list changes nothing.
                keys = target?.many
                    ? yield* Effect.forEach(Array.isArray(value) ? value : [], keyOf)
                    : [yield* keyOf(value)];
            }
            if (!type)
                return yield* failure(
                    "Action program references an unknown object type.",
                    "InvalidConfiguration"
                );
            if (step.kind === "deleteObject") {
                for (const key of keys) yield* tx.delete(type.name, key);
                continue;
            }
            const changes = [];
            for (const assignment of step.value.values) {
                const value = yield* expressions.evaluate(
                    assignment.value,
                    ["program", "edits", ...path, index, ...assignment.property],
                    locals
                );
                if (value === undefined) continue;
                const target = targetType(ir, type, assignment.property);
                if (expressions.grants) {
                    if (!target)
                        return yield* failure("Invalid reference assignment path.", "InvalidConfiguration");
                    for (const key of step.kind === "updateObject" ? keys : [undefined]) {
                        // Read only when an assignment tries to retain an existing
                        // grant. A multi-object edit cannot spend one approval twice.
                        const previous =
                            key === undefined
                                ? undefined
                                : Effect.map(tx.get(type.name, key), (row) =>
                                      getAtPath(row, assignment.property)
                                  );
                        if (!(yield* expressions.grants.canWrite(target, value, previous)))
                            return yield* failure("The action cannot assign this reference.", "Forbidden");
                    }
                }
                changes.push({
                    path: assignment.property,
                    value:
                        value === null && target && resolveType(ir, target).kind === "optional"
                            ? undefined
                            : value,
                });
            }
            if (step.kind === "updateObject")
                for (const key of keys) yield* tx.patch(type.name, key, changes);
            else {
                let value: Record<string, unknown> = {};
                for (const change of changes) value = patchAtPath(value, change.path, change.value);
                if (value[type.primaryKey] === undefined) {
                    const pk = type.properties.find((p) => p.name === type!.primaryKey);
                    if (!pk || unwrapValueType(ir, pk.type).kind !== "string") continue;
                    const position = [...path, index].join(".");
                    value[type.primaryKey] = `optimistic:${request.id}:${type.name}:${position}`;
                }
                const key = yield* keyOf(value[type.primaryKey]);
                if (yield* tx.get(type.name, key))
                    return yield* failure("Object already exists.", "Conflict");
                yield* tx.put(type.name, value);
            }
        }
    });
    if (program) yield* executeEdits(program.edits, []);
    const result = mutator
        ? yield* mutator(
              {
                  get: (type, key) => tx.get(type, key),
                  loadSubset: (type, scan) => tx.loadSubset(type, scan),
                  put: (type, value) => tx.put(type, value),
                  patch: (type, key, changes) => tx.patch(type, key, changes),
                  delete: (type, key) => tx.delete(type, key),
                  query: (document, settings) =>
                      executeQuery(document, {
                          reader: { ir, loadSubset: (type, scan) => tx.loadSubset(type, scan) },
                          context: options.context,
                          inputs: settings?.inputs,
                      }).pipe(Effect.map((result) => result.value)),
              },
              { ...request, parameters },
              options.context ?? {}
          )
        : undefined;
    return { parameters, result };
}, Effect.catchDefect(defect));

// Through the value codec: a key or a filter value may be a date, a bigint or undefined, which
// JSON text would reject, confuse with a string, or drop.
const readIdentity = Table.make<unknown>({ name: "action-read" });
/**
 * One read per object and per subset for a whole resolution. Every default then reads the same
 * moment whatever the reader's own consistency, and a form whose defaults each look up the
 * edited object reads it once rather than once per parameter. Failures are not remembered.
 */
const sharedReads = (read: OwnedReadTransaction): OwnedReadTransaction => {
    const results = new Map<string, unknown>();
    const once = <A>(identity: unknown, load: Effect.Effect<A, BackendError>) =>
        Effect.suspend(() => {
            const key = readIdentity.encode(identity);
            return results.has(key)
                ? Effect.succeed(results.get(key) as A)
                : Effect.tap(load, (result) => Effect.sync(() => results.set(key, result)));
        });
    return {
        ...read,
        get: (objectType, key) => once(["get", objectType, key], read.get(objectType, key)),
        loadSubset: (objectType, query) =>
            once(["subset", objectType, query], read.loadSubset(objectType, query)),
    };
};

/** Resolve defaults against an authorized transaction-consistent native reader. */
export const resolveReadActionParameters = Effect.fn("Action.resolveParameters")(function* (options: {
    readonly ir: OntologyIR;
    readonly read: OwnedReadTransaction;
    readonly context?: Record<string, unknown>;
    readonly name: string;
    readonly parameters: Record<string, unknown>;
}) {
    return yield* actionExpressions({
        ir: options.ir,
        tx: sharedReads(options.read),
        request: { id: "resolve", name: options.name, parameters: options.parameters },
        context: options.context,
    }).resolve;
});

/** Preflight cannot predict a default that reads the transaction or generates
 * a fresh value. Supplied values still participate in every applicable check. */
export function preflightInputs(fields: ActionTypeDef["parameters"], values: Record<string, unknown>) {
    return fields
        .filter((field) => !field.defaultValue || values[field.name] !== undefined)
        .map((field) => field.name);
}

/** Check supplied values before using them in a lookup. Resolve defaults in
 * the authorized snapshot and forward those same values to the handler. */
export const validateActionSubmission = Effect.fnUntraced(function* (options: {
    readonly ir: OntologyIR;
    readonly action: ActionTypeDef;
    readonly schemas: CompiledEffectSchemas;
    readonly read: OwnedReadTransaction;
    readonly context?: Record<string, unknown>;
    readonly request: ActionRequest;
}) {
    const { ir, action, schemas, read, context, request } = options;
    const decode = Schema.decodeUnknownEffect(
        Schema.toEncoded(schemas.actionParameterSchemas[action.name]!),
        {
            onExcessProperty: "error",
        }
    );
    const parse = (values: Record<string, unknown>) =>
        decode(values).pipe(
            Effect.mapError(
                (error) =>
                    new BackendError({
                        operation: "applyAction",
                        kind: "ValidationFailed",
                        message: "Action parameters do not match their definition.",
                        retryable: false,
                        actionOutcome: "not-committed",
                        issues: schemaValidationIssues(error),
                    })
            )
        );
    let parameters = yield* parse(request.parameters);
    if (action.parameters.some((field) => field.defaultValue && parameters[field.name] === undefined)) {
        const resolved = yield* actionExpressions({
            ir,
            tx: sharedReads(read),
            request: { ...request, parameters },
            context,
        }).resolve;
        parameters = yield* parse(resolved);
    }
    const issues = [
        ...schemas.submissionIssues(action.name, parameters),
        ...(yield* actionReferenceIssues(ir, action.parameters, parameters, read)),
    ];
    if (issues.length)
        return yield* new BackendError({
            operation: "applyAction",
            kind: "ValidationFailed",
            message: "Submission failed validation.",
            retryable: false,
            actionOutcome: "not-committed",
            issues,
        });
    return parameters;
});
