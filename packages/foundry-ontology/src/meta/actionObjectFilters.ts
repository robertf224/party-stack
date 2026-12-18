import { ObjectTypesV2 } from "@osdk/foundry.ontologies";
import { filterField, filterOperand } from "@party-stack/ontology-storage/tables";
import { Schema } from "effect";
import type { ActionTypeSearchJsonQueryV2 } from "@osdk/foundry.ontologies";
import type { OntologyClient } from "@party-stack/foundry-client";
import type { Filter } from "@party-stack/ontology-storage";

const objectFields = new Map<string, "inputObjectTypeRid" | "affectedObjectTypeRid">([
    ["inputObjectTypes", "inputObjectTypeRid"],
    ["createdObjectTypes", "affectedObjectTypeRid"],
    ["updatedObjectTypes", "affectedObjectTypeRid"],
    ["deletedObjectTypes", "affectedObjectTypeRid"],
]);

type Resolve = (name: string) => Promise<string | undefined>;
type Plan = (resolve: Resolve) => Promise<ActionTypeSearchJsonQueryV2 | undefined>;

// Any conjunct is a safe prefilter. A disjunction needs a bound for every branch,
// both when planning and after resolving the object types visible to this client.
function supported<T>(kind: "and" | "or", children: (T | undefined)[]): T[] {
    const available = children.filter((child) => child !== undefined);
    return kind === "or" && available.length !== children.length ? [] : available;
}

function plan(predicate: Filter): Plan | undefined {
    const { kind } = predicate;
    if (kind === "and" || kind === "or") {
        const children = supported(kind, predicate.value.expressions.map(plan));
        if (children.length <= 1) return children[0];
        return async (resolve) => {
            const value = supported(kind, await Promise.all(children.map((child) => child(resolve))));
            return value.length <= 1 ? value[0] : { type: kind, value };
        };
    }
    if (kind !== "contains") return;
    const field = filterField(predicate.value.left);
    const right = filterOperand(predicate.value.right);
    if (field?.path.length !== 1 || right?.kind !== "literal" || typeof right.value !== "string") return;
    const type = objectFields.get(field.path[0]!);
    const name = right.value;
    if (!type || !name || name === "." || name === "..") return;
    return async (resolve) => {
        const value = await resolve(name);
        return value ? { type, value } : undefined;
    };
}

const unavailable = Schema.is(Schema.Struct({ statusCode: Schema.Literals([404, 405, 501]) }));

async function resolveRid(client: OntologyClient, name: string): Promise<string | undefined> {
    try {
        const object = await ObjectTypesV2.get(client, client.ontologyRid, name);
        if (object.apiName === name) return object.rid;
    } catch (cause) {
        if (!unavailable(cause)) throw cause;
    }
}

/** Resolve only the names in usable branches, once per request. Foundry's affected-object
 * filter covers all edit kinds, so the engine must still check the requested operation. */
export async function actionObjectFilter(
    client: OntologyClient,
    predicate: Filter | undefined
): Promise<ActionTypeSearchJsonQueryV2 | undefined> {
    const planned = predicate && plan(predicate);
    if (!planned) return;
    const pending = new Map<string, Promise<string | undefined>>();
    return planned((name) => {
        const lookup = pending.get(name) ?? resolveRid(client, name);
        pending.set(name, lookup);
        return lookup;
    });
}
