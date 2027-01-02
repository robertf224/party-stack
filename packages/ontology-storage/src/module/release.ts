import {
    Type,
    preparePrivateActions,
    validateActivityReceiver,
    deliveryFields,
    deliveryBatchFields,
    activityOwner,
    usesActionState,
    type JavaScriptActionSource,
    type TypeDef,
    handlerSlots,
    type JavaScriptArtifact,
    exportedOntology,
    functionId,
    immutableDefinition,
} from "@party-stack/ontology-spec";
import {
    compileEffectStruct,
    OntologyIRSchema,
    TypeDefSchema,
    AtomicProgramSchema,
    ExpressionSchema,
    QueryDocumentSchema,
} from "@party-stack/ontology-spec/effect";
import {
    egressTargets,
    hasDynamicReferences,
    referenceTargets,
    resolveType,
} from "@party-stack/ontology-spec/utils";
import { Schema } from "effect";
import { satisfies, valid, validRange } from "semver";
import { ontologyDefinitionContractSignature } from "../definition.js";
import { decodeValue, encodeValue } from "../storage/values.js";
import { artifactSchema, contentId } from "./artifact.js";
import { named, requireKeys, typeIdentity } from "./fields.js";
import { fingerprint, frozenData } from "./identity.js";
import { moduleIdentity } from "./layout.js";
import { revisionOf } from "./migration.js";
import { canonicalObjects } from "./objects.js";
import { stateOwner } from "./operation.js";
import { compileUpgradePlan } from "./plan.js";
import type {
    ModuleContract,
    ActionBinding,
    PrivateSource,
    PrivateModule,
    FunctionBinding,
    FunctionDef,
    ModuleRelease,
    OntologyIR,
    OntologyImplementation,
    ReleaseManifest,
} from "@party-stack/ontology-spec";

const versionOf = (
    ir: OntologyIR,
    fn: FunctionDef,
    artifact: string,
    entry: string,
    imports?: Readonly<Record<string, TypeDef>>
) =>
    fingerprint({
        function: functionId(fn),
        parameters: Object.fromEntries(fn.parameters.map((p) => [p.name, typeIdentity(ir, p.type)])),
        result: typeIdentity(ir, fn.returnType),
        artifact,
        export: entry,
        ...(imports && { imports }),
    });

const text = Schema.NonEmptyString;
const external = Schema.Struct({ external: text, version: text });
const uses = Schema.Record(text, TypeDefSchema);
const handlerImports = Schema.optional(uses);
const runAs = Schema.optional(Schema.Union([text, Schema.Int]));
const stateAccess = {
    mode: Schema.Literals(["atomic", "effect"]),
    runAs,
    imports: handlerImports,
    afterCommit: Schema.optional(text),
};
const source = Schema.Struct({ javascript: artifactSchema, export: Schema.optional(text) });
function checkStateAccess(
    manifest: Parameters<typeof stateOwner>[0],
    actionType: string,
    action: Pick<JavaScriptActionSource, "mode" | "afterCommit" | "imports">
) {
    stateOwner(manifest, { actionType });
    if (action.mode === "effect" && action.afterCommit)
        throw new TypeError("Only atomic actions can schedule cleanup.");
    if (action.mode === "atomic" && !action.afterCommit && action.imports)
        throw new TypeError("An atomic action can only import egress for post-commit cleanup.");
}

const actions = Schema.Record(
    Schema.String,
    Schema.Union([
        Schema.Struct({
            kind: Schema.Literal("javascript"),
            mode: Schema.Literal("edits"),
            artifact: text,
            export: text,
        }),
        Schema.Struct({
            artifact: text,
            export: text,
            kind: Schema.Literal("javascript"),
            ...stateAccess,
        }),
        Schema.Struct({ artifact: text, activity: text, kind: Schema.Literal("private") }),
        Schema.Struct({ ...external.fields, kind: Schema.Literal("external") }),
    ])
);
const functions = Schema.Record(
    Schema.String,
    Schema.Union([
        Schema.Struct({ ...external.fields, imports: handlerImports }),
        Schema.Struct({ artifact: text, export: text, version: text, imports: handlerImports }),
    ])
);
const projections = Schema.optional(
    Schema.Record(
        Schema.String,
        Schema.Union([Schema.Literal(false), ExpressionSchema]).pipe(
            Schema.refine((value) => value === false || value.kind === "struct")
        )
    )
);
const revision = { ontology: OntologyIRSchema, revision: text };
export const packageVersion = text.check(
    Schema.makeFilter((version) => valid(version) === version || "Expected a semantic module version.")
);
export const versionRange = text.check(
    Schema.makeFilter(
        (range) =>
            (range.trim() === range && validRange(range) !== null) || "Expected a semantic version range."
    )
);
/** An unconstrained import can bind an unversioned module. An explicit
 * range (including "*") requires a published semantic version. */
export function satisfiesModuleVersion(version: string | undefined, range: string | undefined) {
    return range === undefined || (version !== undefined && satisfies(version, range));
}
// Module handlers check their imports on every invocation. Projecting and
// hashing a large schema dominates that check. Only reuse plain frozen data,
// since caller-supplied contracts can have mutable children or live getters.
const contracts = new WeakMap<OntologyIR, string>();
export function contractId(contract: ModuleContract) {
    const ir = "ontology" in contract ? contract.ontology : contract;
    const known = contracts.get(ir);
    if (known !== undefined) return known;
    const id = fingerprint(ontologyDefinitionContractSignature(exportedOntology(ir)));
    if (frozenData(ir)) contracts.set(ir, id);
    return id;
}
const projectionSchema = Schema.Struct({
    kind: Schema.Literal("struct"),
    value: Schema.Struct({
        fields: Schema.Array(Schema.Struct({ name: text, value: ExpressionSchema })).pipe(Schema.mutable),
    }),
});
const operations = [
    AtomicProgramSchema,
    Schema.Struct({
        kind: Schema.Literal("call"),
        function: text,
        parameters: projectionSchema,
        batchSize: Schema.optional(Schema.Int),
        flushMs: Schema.optional(Schema.Int),
    }),
    Schema.Struct({ kind: Schema.Literal("sleep"), milliseconds: ExpressionSchema }),
    Schema.Struct({ kind: Schema.Literal("sleepUntil"), timestamp: ExpressionSchema }),
    Schema.Struct({
        kind: Schema.Literal("applyAction"),
        action: text,
        parameters: projectionSchema,
    }),
    Schema.Struct({
        kind: Schema.Literal("applyActions"),
        action: text,
        parameters: ExpressionSchema,
        concurrency: Schema.Int,
    }),
    Schema.Struct({
        kind: Schema.Literal("waitFor"),
        query: QueryDocumentSchema,
        timeoutMs: Schema.optional(Schema.Int),
    }),
    Schema.Struct({
        kind: Schema.Literal("snapshot"),
        query: QueryDocumentSchema,
        key: text,
    }),
] as const;
const fields = Schema.Array(Schema.Struct({ name: text, displayName: Schema.String, type: TypeDefSchema }));
const installed = Schema.Struct({
    receipt: Schema.optional(text),
    handlers: Schema.Struct({
        parameters: fields,
        start: ExpressionSchema,
        actions: Schema.Record(
            text,
            Schema.Struct({
                parameters: fields,
                request: Schema.Union([Schema.Struct({ kind: Schema.Literal("notify") }), ...operations]),
                save: Schema.optional(text),
                metadata: Schema.optional(Schema.Record(text, Schema.Unknown)),
                onResult: ExpressionSchema,
                onTimeout: Schema.optional(ExpressionSchema),
            })
        ),
    }),
});
const objectValues = Schema.Record(text, Schema.Array(Schema.Record(text, Schema.Unknown)));
const migrations = Schema.optional(
    Schema.Array(
        Schema.Struct({
            id: text,
            from: Schema.Struct(revision),
            to: Schema.optional(text),
            objects: projections,
            actions: projections,
        })
    )
);
const common = {
    objects: Schema.optional(
        Schema.Union([
            objectValues,
            Schema.Array(
                Schema.Struct({ ontology: Schema.optional(OntologyIRSchema), values: objectValues })
            ),
        ])
    ),
    version: Schema.optional(packageVersion),
    indexes: Schema.optional(
        Schema.Array(
            Schema.Union([
                Schema.Struct({
                    name: text,
                    objectType: text,
                    kind: Schema.Literal("ordered"),
                    expressions: Schema.Array(ExpressionSchema),
                }),
                Schema.Struct({
                    name: text,
                    objectType: text,
                    kind: Schema.Literal("membership"),
                    expression: ExpressionSchema,
                }),
            ])
        )
    ),
    migrations,
    components: Schema.optional(
        Schema.Record(
            text,
            Schema.Struct({
                ontology: OntologyIRSchema,
                revision: Schema.optional(text),
                migrations,
            })
        )
    ),
};
const activity = Schema.Struct({
    metadata: Schema.optional(fields),
    name: text,
    state: Schema.optional(
        Schema.Struct({
            ontology: OntologyIRSchema,
            version: common.version,
            indexes: common.indexes,
            migrations,
        })
    ),
    exports: Schema.optional(
        Schema.Struct({
            objectTypes: Schema.optional(
                Schema.Union([Schema.Array(text), Schema.Record(text, Schema.Array(text))])
            ),
            actionTypes: Schema.optional(Schema.Array(text)),
        })
    ),
    receive: Schema.optional(
        Schema.Struct({
            accepted: Schema.optional(text),
            changed: Schema.optional(text),
            completed: Schema.optional(text),
            batch: Schema.optional(text),
        })
    ),
});
const moduleSchema = Schema.Struct({
    imports: Schema.optional(
        Schema.Record(
            text,
            Schema.Union([
                OntologyIRSchema,
                Schema.Struct({ ontology: OntologyIRSchema, range: versionRange }),
            ])
        )
    ),
    ...common,
    ontology: OntologyIRSchema,
    revision: Schema.optional(text),
    actionTypes: Schema.optional(
        Schema.Record(
            Schema.String,
            Schema.Union([
                source,
                external,
                Schema.Struct({ ...source.fields, ...stateAccess }),
                Schema.Struct({ activity, ...installed.fields }),
            ])
        )
    ),
    functions: Schema.optional(
        Schema.Record(
            Schema.String,
            Schema.Union([
                Schema.Struct({ ...external.fields, imports: handlerImports }),
                Schema.Struct({ ...source.fields, imports: handlerImports }),
            ])
        )
    ),
});
const releaseSchema = Schema.Struct({
    id: text,
    manifest: Schema.Struct({
        imports: Schema.optional(
            Schema.Record(
                text,
                Schema.Struct({
                    contract: text,
                    type: Schema.optional(
                        Schema.Struct({
                            kind: Schema.Literal("ontologyReference"),
                            value: Schema.Struct({ ontology: text }),
                        })
                    ),
                    object: Schema.optional(
                        Schema.Struct({ id: text, name: text, properties: Schema.Array(text) })
                    ),
                    version: Schema.optional(versionRange),
                })
            )
        ),
        ...common,
        ...revision,
        implementation: Schema.Struct({ id: text, functions, actionTypes: Schema.optional(actions) }),
    }),
    artifacts: Schema.Record(Schema.String, artifactSchema),
});
const strict = { onExcessProperty: "error" } as const;
const decodeModule = Schema.decodeUnknownSync(moduleSchema, strict);
const decodeBundle = Schema.decodeUnknownSync(releaseSchema, strict);

/** Keep the selector needed to supply a read-only object contract without
 * embedding the imported schema (or its implementation) in a release. */
export function objectSelection(contract: ModuleContract) {
    const ir = "ontology" in contract ? contract.ontology : contract;
    if (
        !ir.id ||
        ir.user ||
        ir.context ||
        ir.objectTypes.length !== 1 ||
        ir.functions.length ||
        ir.actionTypes.length ||
        ir.linkTypes.length
    )
        return;
    const object = ir.objectTypes[0]!;
    return {
        object: { id: ir.id, name: object.name, properties: object.properties.map((p) => p.name).sort() },
    };
}

function validateImports(
    ir: OntologyIR,
    imports: object | undefined,
    handlers: Readonly<Record<string, object>> | undefined,
    actions = false
) {
    const names = new Set((actions ? ir.actionTypes : ir.functions).map((fn) => fn.name));
    const references = egressTargets(ir);
    const targets = referenceTargets(ir);
    const has = (slot: string) => targets.has(slot) || Object.hasOwn(imports ?? {}, slot);
    for (const [name, handler] of Object.entries(handlers ?? {})) {
        if (!("imports" in handler) || handler.imports === undefined) continue;
        const uses = handler.imports;
        if (!names.has(name)) throw new TypeError("Unknown function for imports " + name + ".");
        if (!uses || Array.isArray(uses) || typeof uses !== "object" || !Object.keys(uses).length)
            throw new TypeError("Expected typed imports on " + name + ".");
        for (const use of Object.keys(uses)) {
            if (!use.trim() || use.trim() !== use || has(use) || references.has(use))
                throw new TypeError("Invalid or conflicting egress name " + use + ".");
        }
    }
}

/** A private installation is data. A receiver may only update its own
 * ontology through portable actions and publish an explicit projection. */
export function readActivity(source: JavaScriptArtifact): PrivateModule {
    if (typeof source !== "string") throw new TypeError("Expected a private module artifact.");
    const definition = Schema.decodeUnknownSync(activity, strict)(decodeValue(source)) as PrivateModule;
    const { name, state, receive, exports: selection } = definition;
    if (!name.trim() || name !== name.trim()) throw new TypeError("Invalid activity name.");
    const reserved = new Set([
        ...Object.keys(deliveryFields),
        ...Object.keys(deliveryBatchFields),
        "result",
        "items",
        "delivery",
    ]);
    for (const { name } of definition.metadata ?? []) {
        if (!name.trim() || reserved.has(name))
            throw new TypeError("Invalid or reserved delivery metadata field.");
        reserved.add(name);
    }
    if (!state) {
        if (selection || receive) throw new TypeError("A private receiver needs an implementation.");
        return definition;
    }
    const ir = state.ontology;
    if (
        !ir.id ||
        ir.functions.length ||
        hasDynamicReferences(ir) ||
        referenceTargets(ir).size ||
        egressTargets(ir).size
    )
        throw new TypeError("A private receiver must be a closed, transactional ontology.");
    const owner = activityOwner(definition);
    if (selection) {
        const surface = exportedOntology(ir, selection);
        if (surface.actionTypes.some((a) => Object.values(receive ?? {}).includes(a.name)))
            throw new TypeError("Lifecycle receivers must be private.");
        if (
            owner &&
            surface.objectTypes.some(
                (t) => t.name === owner.objectType && t.properties.some((p) => p.name === owner.property)
            )
        )
            throw new TypeError("A continuation must be private.");
    }
    for (const kind of ["accepted", "changed", "completed", "batch"] as const) {
        const handler = receive?.[kind];
        if (handler) validateActivityReceiver(ir, handler, kind, definition.metadata);
    }
    buildModule(state);
    return definition;
}
export function readEntry(
    ir: OntologyIR,
    name: string,
    source: JavaScriptArtifact,
    activity: PrivateModule
): Omit<PrivateSource, "activity"> {
    if (typeof source !== "string") throw new TypeError("Expected a private action artifact.");
    const parsed = Schema.decodeUnknownSync(installed, strict)(decodeValue(source)) as Omit<
        PrivateSource,
        "activity"
    >;
    const action = ir.actionTypes.find((a) => a.name === name);
    const result = action?.returnType;
    if (
        !action ||
        (parsed.receipt
            ? result?.kind !== "struct" ||
              result.value.fields.length !== 1 ||
              result.value.fields[0]!.name !== parsed.receipt ||
              result.value.fields[0]!.type.kind !== "string"
            : result !== undefined) ||
        fingerprint(action.parameters.map(({ name, displayName, type }) => ({ name, displayName, type }))) !==
            fingerprint(parsed.handlers.parameters)
    )
        throw new TypeError("A private action needs matching parameters and a compatible receipt.");
    const decodeMetadata = Schema.decodeUnknownSync(
        Schema.toEncoded(compileEffectStruct(activity.state?.ontology ?? ir, activity.metadata ?? [])),
        { onExcessProperty: "error" }
    );
    const checkMetadata = (value: unknown) => {
        if (
            !value ||
            typeof value !== "object" ||
            Array.isArray(value) ||
            Object.keys(value).some((key) => !activity.metadata?.some((f) => f.name === key))
        )
            throw new TypeError("Undeclared delivery metadata.");
        decodeMetadata(value);
    };
    const completed = activity.receive?.completed;
    if (completed) {
        const state = activity.state!.ontology;
        const handler = state.actionTypes.find((a) => a.name === completed)!;
        const result = resolveType(state, handler.parameters.find((p) => p.name === "result")!.type);
        if (result.kind !== "struct") throw new TypeError("Expected a completion result struct.");
        // Compare the whole projected record across ontology boundaries,
        // including named types, nested fields and optionality.
        const fields = result.value.fields;
        preparePrivateActions(
            ir,
            parsed.handlers,
            (types) => {
                if (
                    !types ||
                    types.size !== fields.length ||
                    fields.some((field) => {
                        const source = types.get(field.name);
                        return (
                            !source ||
                            fingerprint(typeIdentity(ir, source)) !==
                                fingerprint(typeIdentity(state, field.type))
                        );
                    })
                )
                    throw new TypeError("Every terminal output must match the completion receiver's result.");
            },
            checkMetadata
        );
    } else preparePrivateActions(ir, parsed.handlers, undefined, checkMetadata);
    return parsed;
}

// Calls across activity boundaries still use ordinary actions. Reject
// cycles before any receiver can start submitting new receipts forever.
function checkEntries(ir: OntologyIR, entries: ReadonlyMap<string, PrivateSource>) {
    const components = new Map<string, string>();
    const outputs = new Set<string>();
    const done = new Set<string>(),
        visiting = new Set<string>();
    function visit(name: string) {
        const entry = entries.get(name);
        if (!entry || done.has(name)) return;
        if (visiting.has(name)) throw new TypeError("Recursive durable action " + name + ".");
        const activity = entry.activity;
        const key = fingerprint(activity);
        const prior = components.get(activity.name);
        if (prior && prior !== key) throw new TypeError("Ambiguous private activity " + activity.name + ".");
        if (!prior && activity.exports) {
            const id = activity.state!.ontology.id!;
            if (outputs.has(id)) throw new TypeError("Duplicate activity export.");
            outputs.add(id);
        }
        components.set(activity.name, key);
        visiting.add(name);
        for (const { request } of Object.values(entry.handlers.actions)) {
            if ("action" in request) visit(request.action);
            if (request.kind === "call") {
                const state = activity.state?.ontology;
                const handler = state?.actionTypes.find((t) => t.name === activity.receive?.batch);
                const target = handler?.parameters.find((p) => p.name === "items")?.type;
                const result = resolveType(
                    ir,
                    ir.functions.find((f) => f.name === request.function)!.returnType
                );
                if (result.kind !== "stream") continue;
                if (
                    !state ||
                    !handler ||
                    target?.kind !== "list" ||
                    fingerprint(typeIdentity(ir, result.value.elementType)) !==
                        fingerprint(typeIdentity(state, target.value.elementType))
                )
                    throw new TypeError("A stream requires a matching private batch receiver.");
            }
        }
        visiting.delete(name);
        done.add(name);
    }
    for (const name of entries.keys()) visit(name);
}

/** Compile a portable manifest and a deduplicated source bundle. No files, host
 * resolvers, or application code are evaluated during compilation. */
export function buildModule<IR extends OntologyIR>(input: OntologyImplementation<IR>): ModuleRelease<IR> {
    const module = decodeModule(input);
    const { ontology, migrations, indexes } = module;
    const objects = canonicalObjects(module);
    const sources = module.functions ?? {};
    validateImports(ontology, module.imports, sources);
    validateImports(ontology, module.imports, module.actionTypes, true);
    requireKeys(named(ontology.functions, "functions").names, Object.keys(sources), "function");
    const bindings = new Map<string, FunctionBinding>();
    const artifacts = new Map<string, JavaScriptArtifact>();
    const ids = new Map<JavaScriptArtifact, string>();
    // Several exports can point into one large bundle. Hash each source
    // once per build without keeping the bytes alive after compilation.
    const addSource = (source: JavaScriptArtifact) => {
        const known = ids.get(source);
        if (known !== undefined) return known;
        const id = contentId(source);
        artifacts.set(id, source);
        ids.set(source, id);
        return id;
    };
    for (const fn of ontology.functions) {
        const source = Object.hasOwn(sources, fn.name) ? sources[fn.name] : undefined;
        if (!source) throw new TypeError("Missing function binding " + fn.name + ".");
        const grants = source.imports ? { imports: source.imports } : {};
        if ("external" in source) {
            bindings.set(fn.name, { ...source, ...grants });
        } else {
            const artifact = addSource(source.javascript);
            const entry = source.export ?? fn.name;
            bindings.set(fn.name, {
                artifact,
                export: entry,
                version: versionOf(ontology, fn, artifact, entry, grants.imports),
                ...grants,
            });
        }
    }
    const functions = Object.fromEntries(bindings);
    const entries = new Map<string, PrivateSource>();
    const actions: Record<string, ActionBinding> = Object.fromEntries(
        Object.entries(module.actionTypes ?? {}).map(([name, handler]) => {
            if ("handlers" in handler) {
                const { activity: state, ...receiver } = handler;
                const privateSource = encodeValue(state);
                const source = encodeValue(receiver);
                const artifact = addSource(source);
                const activity = addSource(privateSource);
                const definition = readActivity(privateSource);
                entries.set(name, {
                    ...readEntry(ontology, name, source, definition),
                    activity: definition,
                });
                return [name, { artifact, kind: "private" as const, activity }];
            }
            if ("external" in handler)
                return [
                    name,
                    { kind: "external" as const, external: handler.external, version: handler.version },
                ];
            const artifact = addSource(handler.javascript);
            if ("mode" in handler) {
                checkStateAccess({ ontology, components: module.components }, name, handler);
                return [
                    name,
                    {
                        kind: "javascript" as const,
                        mode: handler.mode,
                        ...(handler.afterCommit && { afterCommit: handler.afterCommit }),
                        ...(handler.runAs !== undefined && { runAs: handler.runAs }),
                        artifact,
                        export: handler.export ?? name,
                        ...(handler.imports && { imports: handler.imports }),
                    },
                ];
            }
            return [
                name,
                {
                    kind: "javascript" as const,
                    mode: "edits" as const,
                    artifact,
                    export: handler.export ?? name,
                },
            ];
        })
    );
    checkEntries(ontology, entries);
    const manifest = {
        ...revisionOf(module),
        ...(module.version && { version: module.version }),
        ...(module.imports &&
            Object.keys(module.imports).length && {
                imports: Object.fromEntries(
                    Object.entries(module.imports).map(([name, contract]) => {
                        const ir = "ontology" in contract ? contract.ontology : contract;
                        return [
                            name,
                            {
                                ...(ir.id && { type: Type.ontologyReference({ ontology: ir.id }) }),
                                contract: contractId(contract),
                                ...objectSelection(contract),
                                ...("ontology" in contract && { version: contract.range }),
                            },
                        ];
                    })
                ),
            }),
        ...(migrations?.length && { migrations }),
        ...(module.components && { components: module.components }),
        ...(indexes?.length && { indexes }),
        ...(objects && { objects }),
        // Preserve release identities for function-only implementations.
        implementation: Object.keys(actions).length
            ? { id: fingerprint({ functions, actionTypes: actions }), functions, actionTypes: actions }
            : { id: fingerprint(functions), functions },
    } as ReleaseManifest;
    const plan = compileUpgradePlan(manifest, manifest);
    return immutableDefinition({
        id: moduleIdentity(plan.module).release,
        manifest: plan.module as ModuleRelease<IR>["manifest"],
        artifacts: Object.fromEntries(artifacts),
    });
}

// A deployment, its activity preparation and the eventual handler loader
// all verify a release. Reuse only a deeply immutable result we issued.
// Never index this by caller-supplied digest or remember mutable inputs.
const verifiedReleases = new WeakSet<ModuleRelease>();

/** Validate every binding and byte before a host resolves the first function.
 * Content identity checks integrity. It does not grant permission to run code. */
export function verifyRelease(value: unknown, expectedId?: string): ModuleRelease {
    if (typeof value === "object" && value !== null && verifiedReleases.has(value as ModuleRelease)) {
        const release = value as ModuleRelease;
        if (expectedId !== undefined && release.id !== expectedId)
            throw new TypeError("Unexpected release ID.");
        return release;
    }
    const decoded = decodeBundle(value);
    const { id, manifest, artifacts } = decoded;
    if (expectedId !== undefined && id !== expectedId) throw new TypeError("Unexpected release ID.");
    const bindings = manifest.implementation.functions;
    validateImports(manifest.ontology, manifest.imports, bindings);
    const referenced = new Set<string>();
    for (const fn of manifest.ontology.functions) {
        if (!Object.hasOwn(bindings, fn.name)) throw new TypeError("Missing binding " + fn.name + ".");
        const binding = bindings[fn.name]!;
        if ("external" in binding) continue;
        if (!Object.hasOwn(artifacts, binding.artifact))
            throw new TypeError("Missing artifact for " + fn.name + ".");
        if (!referenced.has(binding.artifact) && contentId(artifacts[binding.artifact]!) !== binding.artifact)
            throw new TypeError("Artifact digest mismatch for " + fn.name + ".");
        referenced.add(binding.artifact);
        if (
            versionOf(manifest.ontology, fn, binding.artifact, binding.export, binding.imports) !==
            binding.version
        )
            throw new TypeError("Function version mismatch for " + fn.name + ".");
    }
    const actions = manifest.implementation.actionTypes;
    validateImports(manifest.ontology, manifest.imports, actions, true);
    handlerSlots(manifest.implementation);
    const entries = new Map<string, PrivateSource>();
    for (const [name, binding] of Object.entries(actions ?? {})) {
        if ("external" in binding) continue;
        if (usesActionState(binding)) checkStateAccess(manifest, name, binding);
        if (
            !Object.hasOwn(artifacts, binding.artifact) ||
            (!referenced.has(binding.artifact) &&
                contentId(artifacts[binding.artifact]!) !== binding.artifact)
        )
            throw new TypeError("Invalid action artifact for " + name + ".");
        if ("kind" in binding && binding.kind === "private") {
            if (
                !Object.hasOwn(artifacts, binding.activity) ||
                contentId(artifacts[binding.activity]!) !== binding.activity
            )
                throw new TypeError("Invalid private artifact.");
            const activity = readActivity(artifacts[binding.activity]!);
            const receiver = readEntry(manifest.ontology, name, artifacts[binding.artifact]!, activity);
            entries.set(name, { activity, ...receiver });
            referenced.add(binding.activity);
        }
        referenced.add(binding.artifact);
    }
    checkEntries(manifest.ontology, entries);
    if (referenced.size !== Object.keys(artifacts).length) throw new TypeError("Unexpected artifact.");
    if (
        manifest.implementation.id !==
        fingerprint(actions ? { functions: bindings, actionTypes: actions } : bindings)
    )
        throw new TypeError("Implementation digest mismatch.");
    // The schema checks the expression union. The plan requires a record root and
    // verifies references, target types, determinism, identities and history.
    const checked = compileUpgradePlan(manifest as ReleaseManifest, manifest);
    if (moduleIdentity(checked.module).release !== id) throw new TypeError("Release digest mismatch.");
    const release = immutableDefinition({
        id,
        manifest: checked.module as ModuleRelease["manifest"],
        artifacts,
    });
    if (frozenData(release)) verifiedReleases.add(release);
    return release;
}

export const encodeRelease = (release: ModuleRelease) => encodeValue(verifyRelease(release));
export const decodeRelease = (text: string, expectedId?: string) =>
    verifyRelease(decodeValue(text), expectedId);
