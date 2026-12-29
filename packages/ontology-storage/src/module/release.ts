import {
    analyzeWorkflow,
    declaredEgress,
    exportedOntology,
    functionId,
    immutableDefinition,
} from "@party-stack/ontology-spec";
import {
    OntologyIRSchema,
    TypeDefSchema,
    ExpressionSchema,
    QueryDocumentSchema,
} from "@party-stack/ontology-spec/effect";
import { egressTargets, referenceTargets } from "@party-stack/ontology-spec/utils";
import { Schema } from "effect";
import { satisfies, valid, validRange } from "semver";
import { digestBytesSync } from "../blobs/bytes.js";
import { ontologyDefinitionContractSignature } from "../definition.js";
import { decodeValue, encodeValue } from "../storage/values.js";
import { named, requireKeys, typeIdentity } from "./fields.js";
import { fingerprint } from "./identity.js";
import { moduleIdentity } from "./layout.js";
import { revisionOf } from "./migration.js";
import { canonicalObjects } from "./objects.js";
import { compileUpgradePlan } from "./plan.js";
import type {
    ModuleContract,
    ActionBinding,
    WorkflowProgram,
    FunctionEgress,
    FunctionBinding,
    FunctionDef,
    ModuleRelease,
    OntologyIR,
    OntologyImplementation,
    ReleaseManifest,
} from "@party-stack/ontology-spec";

export const contentId = (source: string) => {
    const bytes = new TextEncoder().encode(source);
    if (!source.trim() || new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) !== source)
        throw new TypeError("Expected non-empty UTF-8 JavaScript source.");
    return digestBytesSync(bytes);
};
const versionOf = (
    ir: OntologyIR,
    fn: FunctionDef,
    artifact: string,
    entry: string,
    egress?: readonly string[]
) =>
    fingerprint({
        function: functionId(fn),
        parameters: Object.fromEntries(fn.parameters.map((p) => [p.name, typeIdentity(ir, p.type)])),
        result: typeIdentity(ir, fn.returnType),
        artifact,
        export: entry,
        ...(egress && { egress }),
    });

const text = Schema.NonEmptyString;
const external = Schema.Struct({ external: text, version: text });
const uses = Schema.Array(text);
const egress = Schema.optional(uses);
const source = Schema.Struct({ javascript: text, export: Schema.optional(text) });
const actions = Schema.Record(
    Schema.String,
    Schema.Union([
        Schema.Struct({ artifact: text, export: text }),
        Schema.Struct({ artifact: text, kind: Schema.Literal("workflow") }),
        Schema.Struct({ ...external.fields, kind: Schema.Literal("external") }),
    ])
);
const functions = Schema.Record(
    Schema.String,
    Schema.Union([
        Schema.Struct({ ...external.fields, egress }),
        Schema.Struct({ artifact: text, export: text, version: text, egress }),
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
function frozenData(value: unknown): boolean {
    if (value === null || typeof value !== "object") return typeof value !== "function";
    if (!Object.isFrozen(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== Array.prototype && prototype !== null) return false;
    return Object.keys(value).every((key) => {
        const property = Object.getOwnPropertyDescriptor(value, key);
        return property !== undefined && "value" in property && frozenData(property.value);
    });
}
export function contractId(contract: ModuleContract) {
    const ir = "ontology" in contract ? contract.ontology : contract;
    const known = contracts.get(ir);
    if (known !== undefined) return known;
    const id = fingerprint(ontologyDefinitionContractSignature(exportedOntology(ir)));
    if (frozenData(ir)) contracts.set(ir, id);
    return id;
}
const workflow = Schema.Struct({
    parameters: Schema.Array(Schema.Struct({ name: text, displayName: Schema.String, type: TypeDefSchema })),
    steps: Schema.Array(
        Schema.Union([
            Schema.Struct({ kind: Schema.Literal("sleep"), milliseconds: ExpressionSchema }),
            Schema.Struct({ kind: Schema.Literal("sleepUntil"), timestamp: ExpressionSchema }),
            Schema.Struct({
                kind: Schema.Literals(["applyAction", "invoke"]),
                action: text,
                parameters: ExpressionSchema,
            }),
            Schema.Struct({ kind: Schema.Literal("call"), function: text, parameters: ExpressionSchema }),
            Schema.Struct({
                kind: Schema.Literal("waitFor"),
                query: QueryDocumentSchema,
                timeoutMs: Schema.optional(Schema.Int),
            }),
            Schema.Struct({
                kind: Schema.Literal("forEach"),
                query: QueryDocumentSchema,
                key: text,
                action: text,
            }),
        ])
    ),
    result: Schema.optional(ExpressionSchema),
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
const moduleSchema = Schema.Struct({
    egress: Schema.optional(Schema.Record(text, uses)),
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
    actions: Schema.optional(
        Schema.Record(Schema.String, Schema.Union([source, external, Schema.Struct({ program: workflow })]))
    ),
    functions: Schema.optional(Schema.Record(Schema.String, Schema.Union([external, source]))),
});
const releaseSchema = Schema.Struct({
    id: text,
    manifest: Schema.Struct({
        imports: Schema.optional(
            Schema.Record(
                text,
                Schema.Struct({
                    contract: text,
                    object: Schema.optional(
                        Schema.Struct({ id: text, name: text, properties: Schema.Array(text) })
                    ),
                    version: Schema.optional(versionRange),
                })
            )
        ),
        ...common,
        ...revision,
        implementation: Schema.Struct({ id: text, functions, actions: Schema.optional(actions) }),
    }),
    artifacts: Schema.Record(Schema.String, text),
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

function validateEgress(ir: OntologyIR, imports: object | undefined, permissions: FunctionEgress) {
    const names = new Set(ir.functions.map((fn) => fn.name));
    const references = egressTargets(ir);
    const targets = referenceTargets(ir);
    const has = (slot: string) => targets.has(slot) || Object.hasOwn(imports ?? {}, slot);
    for (const [name, uses] of Object.entries(permissions)) {
        if (!names.has(name)) throw new TypeError("Unknown function for egress " + name + ".");
        const seen = new Set<string>();
        for (const use of uses) {
            if (seen.has(use)) throw new TypeError("Duplicate egress declaration on " + name + ".");
            seen.add(use);
            if (!use.trim() || use.trim() !== use || has(use) || references.has(use))
                throw new TypeError("Invalid or conflicting egress name " + use + ".");
        }
    }
}

/** Decode only the hashed, data-only program, never a JavaScript export. */
export function readProgram(ir: OntologyIR, name: string, source: string): WorkflowProgram {
    const program = Schema.decodeUnknownSync(workflow, strict)(decodeValue(source)) as WorkflowProgram;
    const action = ir.actionTypes.find((a) => a.name === name);
    const result = action?.returnType;
    const parameters = action?.parameters.map(({ name, displayName, type }) => ({ name, displayName, type }));
    if (
        !action ||
        result?.kind !== "struct" ||
        result.value.fields.length !== 1 ||
        result.value.fields[0]?.name !== "runId" ||
        result.value.fields[0].type.kind !== "string" ||
        fingerprint(parameters) !== fingerprint(program.parameters)
    )
        throw new TypeError("A durable implementation needs matching parameters and a run reference result.");
    analyzeWorkflow(ir, program);
    return program;
}

// A durable invocation submits a new run. A static cycle would keep
// submitting fresh work with no stopping condition. Recurring work should
// observe a change in data before starting the next run.
function rejectCycles(programs: ReadonlyMap<string, WorkflowProgram>) {
    const visited = new Set<string>();
    const path = new Set<string>();
    const visit = (action: string) => {
        if (path.has(action)) throw new TypeError("Recursive durable action " + action + ".");
        const program = programs.get(action);
        if (!program || visited.has(action)) return;
        path.add(action);
        for (const step of program.steps) if ("action" in step) visit(step.action);
        path.delete(action);
        visited.add(action);
    };
    for (const action of programs.keys()) visit(action);
}

/** Compile a portable manifest and a deduplicated source bundle. No files, host
 * resolvers, or application code are evaluated during compilation. */
export function buildModule<IR extends OntologyIR>(input: OntologyImplementation<IR>): ModuleRelease<IR> {
    const module = decodeModule(input);
    const { ontology, migrations, indexes } = module;
    const objects = canonicalObjects(module);
    const sources = module.functions ?? {};
    validateEgress(ontology, module.imports, module.egress ?? {});
    requireKeys(named(ontology.functions, "functions").names, Object.keys(sources), "function");
    const bindings = new Map<string, FunctionBinding>();
    const artifacts = new Map<string, string>();
    for (const fn of ontology.functions) {
        const source = Object.hasOwn(sources, fn.name) ? sources[fn.name] : undefined;
        if (!source) throw new TypeError("Missing function binding " + fn.name + ".");
        const uses =
            module.egress && Object.hasOwn(module.egress, fn.name) ? module.egress[fn.name] : undefined;
        const grants = uses?.length ? { egress: uses } : {};
        if ("external" in source) {
            bindings.set(fn.name, { ...source, ...grants });
        } else {
            const artifact = contentId(source.javascript);
            const entry = source.export ?? fn.name;
            artifacts.set(artifact, source.javascript);
            bindings.set(fn.name, {
                artifact,
                export: entry,
                version: versionOf(ontology, fn, artifact, entry, grants.egress),
                ...grants,
            });
        }
    }
    const functions = Object.fromEntries(bindings);
    const programs = new Map<string, WorkflowProgram>();
    const actions: Record<string, ActionBinding> = Object.fromEntries(
        Object.entries(module.actions ?? {}).map(([name, handler]) => {
            if ("program" in handler) {
                const source = encodeValue(handler.program);
                programs.set(name, readProgram(ontology, name, source));
                const artifact = contentId(source);
                artifacts.set(artifact, source);
                return [name, { artifact, kind: "workflow" as const }];
            }
            if ("external" in handler)
                return [
                    name,
                    { kind: "external" as const, external: handler.external, version: handler.version },
                ];
            const artifact = contentId(handler.javascript);
            artifacts.set(artifact, handler.javascript);
            return [name, { artifact, export: handler.export ?? name }];
        })
    );
    rejectCycles(programs);
    const manifest = {
        ...revisionOf(module),
        ...(module.version && { version: module.version }),
        ...(module.imports &&
            Object.keys(module.imports).length && {
                imports: Object.fromEntries(
                    Object.entries(module.imports).map(([name, contract]) => [
                        name,
                        {
                            contract: contractId(contract),
                            ...objectSelection(contract),
                            ...("ontology" in contract && { version: contract.range }),
                        },
                    ])
                ),
            }),
        ...(migrations?.length && { migrations }),
        ...(module.components && { components: module.components }),
        ...(indexes?.length && { indexes }),
        ...(objects && { objects }),
        // Preserve release identities for function-only implementations.
        implementation: Object.keys(actions).length
            ? { id: fingerprint({ functions, actions }), functions, actions }
            : { id: fingerprint(functions), functions },
    } as ReleaseManifest;
    const plan = compileUpgradePlan(manifest, manifest);
    return immutableDefinition({
        id: moduleIdentity(plan.module).release,
        manifest: plan.module as ModuleRelease<IR>["manifest"],
        artifacts: Object.fromEntries(artifacts),
    });
}

/** Validate every binding and byte before a host resolves the first function.
 * Content identity checks integrity. It does not grant permission to run code. */
export function verifyRelease(value: unknown, expectedId?: string): ModuleRelease {
    const decoded = decodeBundle(value);
    const { id, manifest, artifacts } = decoded;
    if (expectedId !== undefined && id !== expectedId) throw new TypeError("Unexpected release ID.");
    const bindings = manifest.implementation.functions;
    validateEgress(manifest.ontology, manifest.imports, declaredEgress(bindings));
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
            versionOf(manifest.ontology, fn, binding.artifact, binding.export, binding.egress) !==
            binding.version
        )
            throw new TypeError("Function version mismatch for " + fn.name + ".");
    }
    const actions = manifest.implementation.actions;
    const programs = new Map<string, WorkflowProgram>();
    for (const [name, binding] of Object.entries(actions ?? {})) {
        if ("external" in binding) continue;
        if (
            !Object.hasOwn(artifacts, binding.artifact) ||
            (!referenced.has(binding.artifact) &&
                contentId(artifacts[binding.artifact]!) !== binding.artifact)
        )
            throw new TypeError("Invalid action artifact for " + name + ".");
        if ("kind" in binding && binding.kind === "workflow")
            programs.set(name, readProgram(manifest.ontology, name, artifacts[binding.artifact]!));
        referenced.add(binding.artifact);
    }
    rejectCycles(programs);
    if (referenced.size !== Object.keys(artifacts).length) throw new TypeError("Unexpected artifact.");
    if (manifest.implementation.id !== fingerprint(actions ? { functions: bindings, actions } : bindings))
        throw new TypeError("Implementation digest mismatch.");
    // The schema checks the expression union. The plan requires a record root and
    // verifies references, target types, determinism, identities and history.
    const checked = compileUpgradePlan(manifest as ReleaseManifest, manifest);
    if (moduleIdentity(checked.module).release !== id) throw new TypeError("Release digest mismatch.");
    return immutableDefinition({ id, manifest: checked.module as ModuleRelease["manifest"], artifacts });
}

export const encodeRelease = (release: ModuleRelease) => encodeValue(verifyRelease(release));
export const decodeRelease = (text: string, expectedId?: string) =>
    verifyRelease(decodeValue(text), expectedId);
