import { stringChoices } from "@party-stack/ontology-spec";
/**
 * A synthetic Ontology shaped like a large Foundry Ontology (~1.2k object types, ~1.9k action
 * types), for benchmarking how metadata is pulled, stored, delivered and compiled. Every name is
 * made up, and the counts are round numbers of that order.
 *
 * At scale 1: 1,200 object types whose property counts have a long tail (a typical type has a
 * dozen or so, the largest a few hundred), a few thousand link types around a few hub types,
 * 1,900 action types whose parameter counts have a long tail (a few typically, the largest a few
 * hundred), a few hundred functions and a few value types.
 */
import { Type as IRType, Expression, ObjectEdit } from "@party-stack/ontology-spec";
import type { OntologyIR } from "@party-stack/ontology-spec";

type ObjectTypeDef = OntologyIR["objectTypes"][number];
type PropertyDef = ObjectTypeDef["properties"][number];
type ActionTypeDef = OntologyIR["actionTypes"][number];
type ParameterDef = ActionTypeDef["parameters"][number];
type TypeDef = PropertyDef["type"];

/** Deterministic PRNG (mulberry32), so every run benchmarks the same definition. */
const random = (seed: number) => () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const FULL = {
    objectTypes: 1200,
    linkTypes: 2700,
    actionTypes: 1900,
    functions: 250,
    valueTypes: 20,
};

const words = [
    "asset",
    "batch",
    "carrier",
    "depot",
    "event",
    "fleet",
    "gauge",
    "harbor",
    "inspection",
    "job",
    "kit",
    "lane",
    "meter",
    "notice",
    "order",
    "part",
    "quote",
    "route",
    "site",
    "task",
    "unit",
    "vendor",
    "work",
    "yard",
    "zone",
];
const titleCase = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const sentence = (next: () => number, count: number) =>
    Array.from({ length: count }, () => words[Math.floor(next() * words.length)]).join(" ");

export interface SyntheticOntologyOptions {
    /** Defaults to 42. */
    readonly seed?: number;
    /** Scale a 1,200-object, 2,700-link, 1,900-action definition. */
    readonly scale?: number;
    /** Counts override the scaled defaults, e.g. for a small test. */
    readonly objectTypes?: number;
    readonly linkTypes?: number;
    readonly actionTypes?: number;
    readonly functions?: number;
    readonly valueTypes?: number;
}

/** Pure metadata generation. No live data, action handlers or runtime required. */
export function syntheticOntology(options: SyntheticOntologyOptions = {}): OntologyIR {
    const {
        scale = options.objectTypes === undefined ? 1 : options.objectTypes / FULL.objectTypes,
        seed = 42,
    } = options;
    if (!Number.isFinite(scale) || scale <= 0) throw new RangeError("Expected a positive scale");
    if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff)
        throw new RangeError("Expected an unsigned 32-bit seed");
    const next = random(seed);
    // Log-normal sizes: exp(mu + sigma * z), z ~ N(0, 1) by Box-Muller.
    const normal = () => Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next());
    const logNormal = (median: number, mean: number, max: number) => {
        const sigma = Math.sqrt(2 * Math.log(mean / median));
        return Math.max(1, Math.min(max, Math.round(median * Math.exp(sigma * normal()))));
    };
    const count = (key: keyof typeof FULL, minimum = 0) => {
        const n = options[key] ?? Math.max(minimum, Math.round(FULL[key] * scale));
        if (!Number.isSafeInteger(n) || n < minimum || n > 0x7fffffff)
            throw new RangeError("Invalid " + key + " count");
        return n;
    };
    const counts = {
        objectTypes: count("objectTypes", 1),
        linkTypes: count("linkTypes"),
        actionTypes: count("actionTypes"),
        functions: count("functions"),
        valueTypes: count("valueTypes", options.valueTypes === undefined ? 1 : 0),
    };

    const types: OntologyIR["types"] = Array.from({ length: counts.valueTypes }, (_, index) => ({
        name: `Value${index}`,
        description: `A reusable ${sentence(next, 3)} value.`,
        type: IRType.struct({
            fields: Array.from({ length: 2 + Math.floor(next() * 5) }, (_, field) => ({
                name: `field${field}`,
                displayName: `Field ${field}`,
                type: IRType.string({}),
            })),
        }),
    }));

    const scalar = (index: number): TypeDef => {
        const roll = next();
        if (roll < 0.45) return IRType.string({});
        if (roll < 0.6) return IRType.optional({ type: IRType.string({}) });
        if (roll < 0.7) return IRType.double({});
        if (roll < 0.78) return IRType.timestamp({});
        if (roll < 0.83) return IRType.boolean({});
        if (roll < 0.87) return IRType.list({ elementType: IRType.string({}) });
        if (roll < 0.9) return IRType.optional({ type: IRType.attachment({}) });
        if (roll < 0.93 && counts.valueTypes)
            return IRType.optional({ type: IRType.reference({ name: `Value${index % counts.valueTypes}` }) });
        return IRType.string({
            ...stringChoices(
                Array.from({ length: 3 + Math.floor(next() * 6) }, (_, option) => ({
                    value: `option${option}`,
                    label: `Option ${option}`,
                }))
            ),
        });
    };
    const property = (name: string, type: TypeDef): PropertyDef => ({
        name,
        displayName: titleCase(name),
        description: `The ${sentence(next, 4 + Math.floor(next() * 6))}.`,
        type,
    });

    const objectTypes: ObjectTypeDef[] = Array.from({ length: counts.objectTypes }, (_, index) => {
        // One very wide object type.
        const size = index === 7 ? 300 : logNormal(11, 15.5, 300);
        return {
            name: `Type${index}`,
            displayName: `${titleCase(words[index % words.length]!)} ${index}`,
            pluralDisplayName: `${titleCase(words[index % words.length]!)} ${index}s`,
            description: `Records of ${sentence(next, 6)}.`,
            primaryKey: "id",
            properties: [
                property("id", IRType.string({})),
                ...Array.from({ length: size - 1 }, (_, p) => property(`prop${p}`, scalar(p))),
            ],
        };
    });

    // Link endpoints are skewed: a few hub types take part in many links.
    const endpoint = () => {
        const roll = next();
        if (roll < 0.035) return 0;
        if (roll < 0.06) return Math.min(counts.objectTypes - 1, 1 + Math.floor(next() * 4));
        return Math.floor(next() * counts.objectTypes);
    };
    const linkTypes: OntologyIR["linkTypes"] = [];
    for (let index = 0; index < counts.linkTypes; index++) {
        const source = objectTypes[endpoint()]!;
        const target = objectTypes[endpoint()]!;
        const foreignKey = `link${index}Id`;
        const targetName = `link${index}`;
        source.properties.push(property(foreignKey, IRType.optional({ type: IRType.string({}) })));
        linkTypes.push({
            id: `Link${index}`,
            source: {
                objectType: source.name,
                name: `link${index}Sources`,
                displayName: `Link ${index} sources`,
            },
            target: { objectType: target.name, name: targetName, displayName: `Link ${index}` },
            foreignKey,
            cardinality: next() < 0.8 ? "many" : "one",
        });
    }

    const actionTypes: ActionTypeDef[] = Array.from({ length: counts.actionTypes }, (_, index) => {
        const objectType = objectTypes[Math.floor(next() * counts.objectTypes)]!;
        // One action with a very long form.
        const size = index === 11 ? 250 : logNormal(3, 7.5, 250);
        const parameters: ParameterDef[] = [];
        const kind = next();
        // Modify and delete actions take the object they change as their first parameter.
        if (kind >= 0.5)
            parameters.push({
                name: "target",
                displayName: "Target",
                type: IRType.objectReference({ objectType: objectType.name }),
            });
        // A parameter written into a property has that property's type.
        const writable = objectType.properties.slice(1);
        for (let p = parameters.length; p < size; p++)
            parameters.push({
                name: `param${p}`,
                displayName: `Param ${p}`,
                description: `The ${sentence(next, 3)}.`,
                type: writable[p]?.type ?? scalar(p),
            });
        const assignments = parameters
            .filter((parameter) => parameter.name !== "target")
            .filter((parameter) => writable.some((property) => property.type === parameter.type))
            .map((parameter) => ({
                property: [writable.find((property) => property.type === parameter.type)!.name],
                value: Expression.inputReference({ name: parameter.name }),
            }));
        const edits: ObjectEdit[] =
            kind < 0.5
                ? [
                      ObjectEdit.createObject({
                          objectType: objectType.name,
                          values: [
                              { property: ["id"], value: Expression.uuid({}) },
                              ...assignments.filter((assignment) => assignment.property[0] !== "id"),
                          ],
                      }),
                  ]
                : kind < 0.9
                  ? [
                        ObjectEdit.updateObject({
                            object: { name: "target" },
                            values: assignments,
                        }),
                    ]
                  : [ObjectEdit.deleteObject({ object: { name: "target" } })];
        // Some updates include a second operation on the same target.
        if (next() < 0.5 && kind >= 0.5 && kind < 0.9)
            edits.push(
                ObjectEdit.updateObject({
                    object: { name: "target" },
                    values: assignments.slice(0, 2),
                })
            );
        return {
            name: `action${index}`,
            displayName: `Action ${index}`,
            description: `Changes ${sentence(next, 5)}.`,
            parameters,
            program: { kind: "atomic", edits },
        };
    });

    const functions: OntologyIR["functions"] = Array.from({ length: counts.functions }, (_, index) => ({
        name: `query${index}`,
        displayName: `Query ${index}`,
        description: `Finds ${sentence(next, 4)}.`,
        parameters: Array.from({ length: logNormal(3, 3.5, 40) }, (_, p) => ({
            name: `param${p}`,
            displayName: `Param ${p}`,
            type: IRType.string({}),
        })),
        returnType: IRType.list({ elementType: IRType.string({}) }),
    }));

    return {
        displayName: "Synthetic",
        description: "A synthetic Ontology for benchmarks.",
        types,
        objectTypes,
        linkTypes,
        actionTypes,
        functions,
    };
}

/** Compare schema sizes, including the tails of property and parameter counts. */
export function describeOntology(ir: OntologyIR) {
    const stats = (values: number[]) => {
        const sorted = [...values].sort((a, b) => a - b);
        const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
        return {
            n: values.length,
            mean: +(values.reduce((a, b) => a + b, 0) / Math.max(1, values.length)).toFixed(1),
            median: at(0.5),
            p90: at(0.9),
            max: sorted.at(-1) ?? 0,
        };
    };
    const sides = new Map<string, number>();
    for (const link of ir.linkTypes)
        for (const side of [link.source.objectType, link.target.objectType])
            sides.set(side, (sides.get(side) ?? 0) + 1);
    return {
        bytes: new TextEncoder().encode(JSON.stringify(ir)).byteLength,
        objectTypes: stats(ir.objectTypes.map((type) => type.properties.length)),
        linkTypes: ir.linkTypes.length,
        linkSidesPerType: stats([...sides.values()]),
        actionTypes: stats(ir.actionTypes.map((action) => action.parameters.length)),
        logicSteps: +(
            ir.actionTypes.reduce((sum, action) => sum + (action.program?.edits.length ?? 0), 0) /
            Math.max(ir.actionTypes.length, 1)
        ).toFixed(2),
        functions: stats(ir.functions.map((query) => query.parameters.length)),
        valueTypes: ir.types.length,
    };
}
