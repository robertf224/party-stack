import { handleTypes } from "@party-stack/ontology-spec/utils";
import { collectReferences, containsOntologyReference } from "@party-stack/ontology-storage";
import { Effect } from "effect";
import type { BackendError, ValidationIssue } from "./errors.js";
import type { OwnedReadTransaction } from "./owned.js";
import type { EgressReference, OntologyIR, OntologyReference, TypeDef } from "@party-stack/ontology-spec";

const visible = Effect.fnUntraced(function* (
    ir: OntologyIR,
    tx: OwnedReadTransaction,
    ref: OntologyReference
) {
    const source = ref.source;
    if (!source) return false;
    const object = ir.objectTypes.find((o) => o.name === source.objectType);
    const field = object?.properties.find((p) => p.name === source.property);
    if (!object || !field) return false;
    const row = yield* tx.get(object.name, source.primaryKey);
    return (
        !!row &&
        Object.hasOwn(row, field.name) &&
        containsOntologyReference(ir, field.type, row[field.name], ref)
    );
});

/** A caller can only pass on a reference it can still read. Owned actions
 * execute this check in the same transaction as the write. */
export const actionReferenceIssues = Effect.fnUntraced(function* (
    ir: OntologyIR,
    parameters: OntologyIR["actionTypes"][number]["parameters"],
    values: Record<string, unknown>,
    tx: OwnedReadTransaction
) {
    const issues: ValidationIssue[] = [];
    for (const parameter of parameters) {
        const refs = collectReferences(
            ir,
            parameter.type,
            values[parameter.name],
            (type, value, path) =>
                type.kind === "objectReference" || type.kind === "ontologyReference"
                    ? { type, value, path }
                    : undefined,
            [parameter.name]
        );
        for (const { type, value, path } of refs) {
            const ontology = type.kind === "ontologyReference";
            const valid = ontology
                ? yield* visible(ir, tx, value as OntologyReference)
                : yield* tx.get(type.value.objectType, value as string | number);
            if (!valid)
                issues.push({
                    path,
                    code: ontology ? "InvalidOntologyReference" : "InvalidObjectReference",
                    category: "reference",
                    source: "parameter",
                    messageSource: "standard",
                    message: ontology
                        ? "Choose an available ontology reference."
                        : "Choose a valid value. The referenced object is no longer available.",
                });
        }
    }
    return issues;
});

const usesReferences = new WeakMap<OntologyIR, boolean>();
function needsGrants(ir: OntologyIR) {
    if (!usesReferences.has(ir)) {
        const types = new Map(ir.types.map((t) => [t.name, t.type]));
        const guarded = (type: TypeDef) => {
            for (const handle of handleTypes(type, types))
                if (handle.kind === "ontologyReference" || handle.kind === "egressReference") return true;
            return false;
        };
        usesReferences.set(
            ir,
            ir.objectTypes.some((o) => o.properties.some((p) => guarded(p.type))) ||
                ir.actionTypes.some((a) => a.returnType && guarded(a.returnType))
        );
    }
    return usesReferences.get(ir);
}

/** An unknown input or a computed struct must not manufacture authority.
 * Ontology identities may be shared after an authorized read. Egress grants
 * are single-use on issuance and can then only stay in place. */
export function actionGrants(ir: OntologyIR) {
    if (!needsGrants(ir)) return;
    const granted = new Set<string>();
    const issued = new Map<string, string>();
    const key = ({ ontology, id }: OntologyReference) => JSON.stringify([ontology, id]);
    const refs = (type: TypeDef, value: unknown) =>
        collectReferences(ir, type, value, (leaf, item) =>
            leaf.kind === "ontologyReference" ? key(item as OntologyReference) : undefined
        );
    const egressRefs = (type: TypeDef, value: unknown) =>
        collectReferences(ir, type, value, (leaf, item, path) =>
            leaf.kind === "egressReference"
                ? { slot: leaf.value.egress, ref: item as EgressReference, path: JSON.stringify(path) }
                : undefined
        );
    return {
        deriveEgress(egress: string, issuer: string) {
            const grant = issuer + ":" + crypto.randomUUID();
            issued.set(grant, egress);
            return { egress, grant };
        },
        create(ref: OntologyReference) {
            granted.add(key(ref));
            return ref;
        },
        read(fields: readonly { name: string; type: TypeDef }[], row: Record<string, unknown>) {
            for (const field of fields) for (const id of refs(field.type, row[field.name])) granted.add(id);
        },
        canWrite: Effect.fnUntraced(function* (
            type: TypeDef,
            value: unknown,
            previous?: Effect.Effect<unknown, BackendError>
        ) {
            if (!refs(type, value).every((id) => granted.has(id))) return false;
            let retained: Map<string, EgressReference> | undefined;
            for (const { slot, ref, path } of egressRefs(type, value)) {
                if (slot !== ref.egress || !ref.grant) return false;
                if (issued.get(ref.grant) === slot) {
                    issued.delete(ref.grant);
                    continue;
                }
                if (!previous) return false;
                retained ??= new Map(egressRefs(type, yield* previous).map((r) => [r.path, r.ref]));
                const prior = retained.get(path);
                if (prior?.egress !== slot || prior.grant !== ref.grant) return false;
            }
            return true;
        }),
    };
}
