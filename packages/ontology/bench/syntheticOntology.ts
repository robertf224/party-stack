/**
 * A synthetic Ontology shaped like a large Foundry Ontology (~1.2k object types, ~1.9k action
 * types), for benchmarking how metadata is pulled, stored, delivered and compiled. Every name is
 * made up, and the counts are round numbers of that order.
 *
 * At scale 1: 1,200 object types whose property counts have a long tail (a typical type has a
 * dozen or so, the largest a few hundred), a few thousand link types around a few hub types,
 * 1,900 action types whose parameter counts have a long tail (a few typically, the largest a few
 * hundred), a few hundred query functions and a few value types.
 */
import { o } from "@party-stack/ontology-spec";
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

export const FULL = {
    objectTypes: 1200,
    linkTypes: 2700,
    actionTypes: 1900,
    queryFunctionTypes: 250,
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

export function syntheticOntology(scale = 1, seed = 42): OntologyIR {
    const next = random(seed);
    // Log-normal sizes: exp(mu + sigma * z), z ~ N(0, 1) by Box-Muller.
    const normal = () => Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next());
    const logNormal = (median: number, mean: number, max: number) => {
        const sigma = Math.sqrt(2 * Math.log(mean / median));
        return Math.max(1, Math.min(max, Math.round(median * Math.exp(sigma * normal()))));
    };
    const counts = {
        objectTypes: Math.round(FULL.objectTypes * scale),
        linkTypes: Math.round(FULL.linkTypes * scale),
        actionTypes: Math.round(FULL.actionTypes * scale),
        queryFunctionTypes: Math.round(FULL.queryFunctionTypes * scale),
        valueTypes: Math.max(1, Math.round(FULL.valueTypes * scale)),
    };

    const types: OntologyIR["types"] = Array.from({ length: counts.valueTypes }, (_, index) => ({
        name: `Value${index}`,
        description: `A reusable ${sentence(next, 3)} value.`,
        type: o.struct({
            fields: Array.from({ length: 2 + Math.floor(next() * 5) }, (_, field) => ({
                name: `field${field}`,
                displayName: `Field ${field}`,
                type: o.string({}),
            })),
        }),
    }));

    const scalar = (index: number): TypeDef => {
        const roll = next();
        if (roll < 0.45) return o.string({});
        if (roll < 0.6) return o.optional({ type: o.string({}) });
        if (roll < 0.7) return o.double({});
        if (roll < 0.78) return o.timestamp({});
        if (roll < 0.83) return o.boolean({});
        if (roll < 0.87) return o.list({ elementType: o.string({}) });
        if (roll < 0.9) return o.optional({ type: o.attachment({}) });
        if (roll < 0.93) return o.optional({ type: o.ref({ name: `Value${index % counts.valueTypes}` }) });
        return o.string({
            constraint: o.StringConstraint.enum({
                options: Array.from({ length: 3 + Math.floor(next() * 6) }, (_, option) => ({
                    value: `option${option}`,
                    label: `Option ${option}`,
                })),
            }),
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
                property("id", o.string({})),
                ...Array.from({ length: size - 1 }, (_, p) => property(`prop${p}`, scalar(p))),
            ],
        };
    });

    // Link endpoints are skewed: a few hub types take part in many links.
    const endpoint = () => {
        const roll = next();
        if (roll < 0.035) return 0;
        if (roll < 0.06) return 1 + Math.floor(next() * 4);
        return Math.floor(next() * counts.objectTypes);
    };
    const linkTypes: OntologyIR["linkTypes"] = [];
    const targetNames = new Set<string>();
    for (let index = 0; index < counts.linkTypes; index++) {
        const source = objectTypes[endpoint()]!;
        const target = objectTypes[endpoint()]!;
        const foreignKey = `link${index}Id`;
        const targetName = `link${index}`;
        if (targetNames.has(`${source.name}:${targetName}`)) continue;
        targetNames.add(`${source.name}:${targetName}`);
        (source.properties as PropertyDef[]).push(property(foreignKey, o.optional({ type: o.string({}) })));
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
                type: o.objectReference({ objectType: objectType.name }),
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
                value: o.Expression.inputReference({ name: parameter.name }),
            }));
        const logic: ActionTypeDef["logic"] =
            kind < 0.5
                ? [
                      o.ActionLogicStep.createObject({
                          objectType: objectType.name,
                          values: [
                              { property: ["id"], value: o.Expression.uuid({}) },
                              ...assignments.filter((assignment) => assignment.property[0] !== "id"),
                          ],
                      }),
                  ]
                : kind < 0.9
                  ? [
                        o.ActionLogicStep.updateObject({
                            object: { name: "target" },
                            values: assignments,
                        }),
                    ]
                  : [o.ActionLogicStep.deleteObject({ object: { name: "target" } })];
        // About half the actions change a second object as well (~1.5 logic steps each).
        if (next() < 0.5 && kind >= 0.5 && kind < 0.9)
            logic.push(
                o.ActionLogicStep.updateObject({
                    object: { name: "target" },
                    values: assignments.slice(0, 2),
                })
            );
        return {
            name: `action${index}`,
            displayName: `Action ${index}`,
            description: `Changes ${sentence(next, 5)}.`,
            parameters,
            logic,
        };
    });

    const queryFunctionTypes: OntologyIR["queryFunctionTypes"] = Array.from(
        { length: counts.queryFunctionTypes },
        (_, index) => ({
            name: `query${index}`,
            displayName: `Query ${index}`,
            description: `Finds ${sentence(next, 4)}.`,
            parameters: Array.from({ length: logNormal(3, 3.5, 40) }, (_, p) => ({
                name: `param${p}`,
                displayName: `Param ${p}`,
                type: o.string({}),
            })),
            returnType: o.list({ elementType: o.string({}) }),
        })
    );

    return {
        displayName: "Synthetic",
        description: "A synthetic Ontology for benchmarks.",
        types,
        objectTypes,
        linkTypes,
        actionTypes,
        queryFunctionTypes,
    };
}

/** Distribution summary, to check the generator against the export it imitates. */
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
        bytes: JSON.stringify(ir).length,
        objectTypes: stats(ir.objectTypes.map((type) => type.properties.length)),
        linkTypes: ir.linkTypes.length,
        linkSidesPerType: stats([...sides.values()]),
        actionTypes: stats(ir.actionTypes.map((action) => action.parameters.length)),
        logicSteps: +(
            ir.actionTypes.reduce((sum, action) => sum + (action.logic?.length ?? 0), 0) /
            ir.actionTypes.length
        ).toFixed(2),
        queryFunctionTypes: stats(ir.queryFunctionTypes.map((query) => query.parameters.length)),
        valueTypes: ir.types.length,
    };
}
