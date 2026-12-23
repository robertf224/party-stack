import { functionId, immutableDefinition } from "@party-stack/ontology-spec";
import { OntologyIRSchema, ExpressionSchema } from "@party-stack/ontology-spec/effect";
import { Schema } from "effect";
import { digestBytesSync } from "../blobs/bytes.js";
import { decodeValue, encodeValue } from "../storage/values.js";
import { named, requireKeys, typeIdentity } from "./fields.js";
import { fingerprint } from "./identity.js";
import { moduleIdentity } from "./layout.js";
import { revisionOf } from "./migration.js";
import { compileUpgradePlan } from "./plan.js";
import type {
    FunctionBinding,
    FunctionDef,
    ModuleRelease,
    OntologyIR,
    OntologyModule,
    ReleaseManifest,
} from "@party-stack/ontology-spec";

const contentId = (source: string) => {
    const bytes = new TextEncoder().encode(source);
    if (!source.trim() || new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) !== source)
        throw new TypeError("Expected non-empty UTF-8 JavaScript source.");
    return digestBytesSync(bytes);
};
const versionOf = (ir: OntologyIR, fn: FunctionDef, artifact: string, entry: string) =>
    fingerprint({
        function: functionId(fn),
        parameters: Object.fromEntries(fn.parameters.map((p) => [p.name, typeIdentity(ir, p.type)])),
        result: typeIdentity(ir, fn.returnType),
        artifact,
        export: entry,
    });

const text = Schema.NonEmptyString;
const external = Schema.Struct({ external: text, version: text });
const functions = Schema.Record(
    Schema.String,
    Schema.Union([external, Schema.Struct({ artifact: text, export: text, version: text })])
);
const projections = Schema.optional(
    Schema.Record(Schema.String, Schema.Union([Schema.Literal(false), ExpressionSchema]))
);
const revision = { ontology: OntologyIRSchema, revision: text };
const common = {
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
    migrations: Schema.optional(
        Schema.Array(
            Schema.Struct({
                id: text,
                from: Schema.Struct(revision),
                to: Schema.optional(text),
                objects: projections,
                actions: projections,
            })
        )
    ),
};
const moduleSchema = Schema.Struct({
    ...common,
    ontology: OntologyIRSchema,
    revision: Schema.optional(text),
    functions: Schema.optional(
        Schema.Record(
            Schema.String,
            Schema.Union([external, Schema.Struct({ javascript: text, export: Schema.optional(text) })])
        )
    ),
});
const releaseSchema = Schema.Struct({
    id: text,
    manifest: Schema.Struct({
        ...common,
        ...revision,
        implementation: Schema.Struct({ id: text, functions }),
    }),
    artifacts: Schema.Record(Schema.String, text),
});
const strict = { onExcessProperty: "error" } as const;
const decodeModule = Schema.decodeUnknownSync(moduleSchema, strict);
const decodeBundle = Schema.decodeUnknownSync(releaseSchema, strict);

/** Compile a portable manifest and a deduplicated source bundle. No files, host
 * resolvers, or application code are evaluated during compilation. */
export function buildModule<IR extends OntologyIR>(input: OntologyModule<IR>): ModuleRelease<IR> {
    const module = decodeModule(input);
    const { ontology, migrations, indexes } = module;
    const sources = module.functions ?? {};
    requireKeys(named(ontology.functions, "functions").names, Object.keys(sources), "function");
    const bindings = new Map<string, FunctionBinding>();
    const artifacts = new Map<string, string>();
    for (const fn of ontology.functions) {
        const source = Object.hasOwn(sources, fn.name) ? sources[fn.name] : undefined;
        if (!source) throw new TypeError("Missing function binding " + fn.name + ".");
        if ("external" in source) {
            bindings.set(fn.name, source);
        } else {
            const artifact = contentId(source.javascript);
            const entry = source.export ?? fn.name;
            artifacts.set(artifact, source.javascript);
            bindings.set(fn.name, {
                artifact,
                export: entry,
                version: versionOf(ontology, fn, artifact, entry),
            });
        }
    }
    const functions = Object.fromEntries(bindings);
    const manifest = {
        ...revisionOf(module),
        ...(migrations?.length && { migrations }),
        ...(indexes?.length && { indexes }),
        implementation: { id: fingerprint(functions), functions },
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
        if (versionOf(manifest.ontology, fn, binding.artifact, binding.export) !== binding.version)
            throw new TypeError("Function version mismatch for " + fn.name + ".");
    }
    if (referenced.size !== Object.keys(artifacts).length) throw new TypeError("Unexpected artifact.");
    if (manifest.implementation.id !== fingerprint(bindings))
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
