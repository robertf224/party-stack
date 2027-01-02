import { componentSchema, inputPath, recordExpression } from "@party-stack/ontology-spec";
import { fingerprint, schemaRevision } from "./identity.js";
import type {
    ComponentHistories,
    OntologyMigration,
    OntologyRevision,
    ReleaseManifest,
} from "@party-stack/ontology-spec";

// Each slot has its own immutable history. An opaque revision carries a
// schema digest and one fixed-size token per installed slot, in slot order.
// Resolve only tokens from this release. No client-supplied paths or code.
const token = (slot: string, version: string) => fingerprint([slot, version]);
const localRevision = (part: ComponentHistories[string]): OntologyRevision => ({
    ontology: part.ontology,
    revision: part.revision ?? schemaRevision(part.ontology),
});
const slots = (parts: ComponentHistories) => Object.keys(parts).sort();
export function componentRevision(components: ComponentHistories, ontology: OntologyRevision["ontology"]) {
    return [
        "c1",
        schemaRevision(ontology),
        ...slots(components).map((name) => token(name, localRevision(components[name]!).revision)),
    ].join(".");
}

type Position = { readonly name: string; readonly schema: OntologyRevision; readonly index: number };

function history(parts: ComponentHistories) {
    return slots(parts).map((name) => {
        const part = parts[name]!;
        const edges = part.migrations ?? [];
        const head = localRevision(part);
        const revisions = [...edges.map((e) => e.from), head];
        return { name, edges, head, revisions };
    });
}

/** Reassemble only revisions a caller actually requests, never the
 * Cartesian product. A missing component can be installed. Dropping or
 * renaming a slot silently would orphan its data and is rejected. */
function assembly(module: ReleaseManifest) {
    const parts = module.components!;
    const members = history(parts);
    if (!members.length || module.migrations?.length)
        throw new TypeError("Expected one independent migration history per component.");
    const { policy: _policy, ...domain } = module.ontology;
    const base = members.some(({ head }) => head.ontology.policy) ? domain : module.ontology;
    const view = (positions: ReadonlyMap<string, Position>) => {
        const components = Object.fromEntries(
            members.flatMap(({ name }) => {
                const p = positions.get(name);
                return p ? [[name, p.schema] as const] : [];
            })
        );
        const ontology = componentSchema(
            base,
            slots(components).map((k) => components[k]!)
        );
        return { ontology, revision: componentRevision(components, ontology) };
    };
    const locate = (revision: string) => {
        // A single existing authority may gain components. Match only an
        // unambiguous historical revision of its own root ontology. The
        // caller also verifies the installed definition digest.
        if (!revision.startsWith("c1.")) {
            const candidates = members.flatMap(({ name, revisions }) =>
                revisions.flatMap((schema, index) =>
                    schema.revision === revision && schema.ontology.id === module.ontology.id
                        ? [{ name, index, schema }]
                        : []
                )
            );
            const candidate = candidates[0];
            if (candidates.length !== 1 || !candidate) return;
            return { from: candidate.schema, positions: new Map([[candidate.name, candidate]]) };
        }
        const tokens = revision.split(".");
        if (tokens[0] !== "c1" || tokens.length < 3 || tokens.length > members.length + 2) return;
        const saved = new Set(tokens.slice(2));
        const positions = new Map<string, Position>();
        for (const { name, revisions } of members) {
            for (const [index, schema] of revisions.entries()) {
                if (saved.delete(token(name, schema.revision))) {
                    if (positions.has(name)) return;
                    positions.set(name, { name, index, schema });
                }
            }
        }
        if (saved.size || positions.size !== tokens.length - 2) return;
        const from = view(positions);
        if (from.revision === revision) return { from, positions };
    };
    return { members, view, locate };
}

export function supportedRevision(module: ReleaseManifest, revision: string): OntologyRevision | undefined {
    if (revision === module.revision) return module;
    return module.components
        ? assembly(module).locate(revision)?.from
        : module.migrations?.find((edge) => edge.from.revision === revision)?.from;
}

/** Reuse ordinary object and action translation, outbox handling, schema
 * changes and generation fencing. Only planning sees component versions. */
export function componentPath(
    module: ReleaseManifest,
    revision: string,
    validate: (part: ReleaseManifest) => void
) {
    const { members, locate, view } = assembly(module);
    for (const { head, edges } of members) validate({ ...head, migrations: edges });
    const current = locate(module.revision);
    if (
        !current ||
        current.positions.size !== members.length ||
        members.some(({ name, edges }) => current.positions.get(name)?.index !== edges.length) ||
        schemaRevision(module.ontology) !== schemaRevision(current.from.ontology)
    )
        throw new TypeError("Component histories do not describe the declared target.");
    if (module.revision === revision) return [];
    const source = locate(revision);
    if (!source) throw new Error("No upgrade path from the installed component revisions.");
    const { positions } = source;
    let from = source.from;
    const result: OntologyMigration[] = [];
    // An unrelated component has no action migration this step. Preserve
    // the same identity mapping it would have when installed on its own.
    // Never infer a mapping for code in the component actually upgrading.
    const unchanged = (except?: string) =>
        Object.fromEntries(
            [...positions].flatMap(([slot, p]) =>
                slot === except
                    ? []
                    : p.schema.ontology.actionTypes.map(
                          (action) =>
                              [
                                  action.name,
                                  recordExpression(
                                      Object.fromEntries(
                                          action.parameters.map((field) => [
                                              field.name,
                                              inputPath(field.name),
                                          ])
                                      )
                                  ),
                              ] as const
                      )
            )
        );
    // Evolve the installed components before adding new ones. Otherwise a
    // fresh installation could claim the identity of a retired object.
    for (const { name, edges, revisions } of members) {
        const prior = positions.get(name);
        if (!prior) continue;
        for (let index = prior.index; index < edges.length; index++) {
            const edge = edges[index]!;
            positions.set(name, { name, index: index + 1, schema: revisions[index + 1]! });
            result.push({
                id: fingerprint([name, edge.id, from.revision]),
                from,
                ...(edge.objects && { objects: edge.objects }),
                actions: { ...unchanged(name), ...edge.actions },
            });
            from = view(positions);
        }
    }
    if (positions.size !== members.length || from.revision !== module.revision)
        result.push({
            id: fingerprint(["install", from.revision, module.revision]),
            from,
            actions: unchanged(),
        });
    return result;
}
