import { BackendError } from "@party-stack/ontology-backend";
import { policyProperties, specializePolicy } from "@party-stack/ontology-backend/policy";
import { validate } from "@party-stack/ontology-spec";
import { compileEffectStruct } from "@party-stack/ontology-spec/effect";
import { callerType } from "@party-stack/ontology-spec/utils";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, Schema } from "effect";
import { projectOntologyDefinition } from "./definitionProjection.js";
import type { FixedActionParameterValues } from "./definitionProjection.js";
import type { QueryReader } from "@party-stack/ontology-backend/query";
import type { OntologyIR } from "@party-stack/ontology-spec";

export const validateContext = Effect.fnUntraced(function* (
    ir: OntologyIR,
    context: Record<string, unknown>,
    type = callerType(ir)
) {
    const codec = Table.make<Record<string, unknown>>({ name: "bound-ontology-context" });
    const snapshot = yield* Effect.try({
        try: () => codec.decode(codec.encode(context)),
        catch: () =>
            new BackendError({
                operation: "context",
                kind: "InvalidConfiguration",
                message: "Ontology context must contain portable values.",
                retryable: false,
            }),
    });
    // An empty record is meaningful for a public contract. An empty array,
    // scalar or null from an untyped session resolver is never a principal.
    if (
        !snapshot ||
        typeof snapshot !== "object" ||
        (Object.getPrototypeOf(snapshot) !== Object.prototype && Object.getPrototypeOf(snapshot) !== null)
    )
        return yield* new BackendError({
            operation: "context",
            kind: "InvalidConfiguration",
            message: "The bound context must be a record.",
            retryable: false,
        });
    if (!type) {
        if (Object.keys(snapshot).length)
            return yield* new BackendError({
                operation: "context",
                kind: "InvalidConfiguration",
                message: "Declare the ontology context type before binding context values.",
                retryable: false,
            });
        return snapshot;
    }
    // Binding a caller or selecting a document should only compile the
    // value types reachable from that record, even for a very wide ontology.
    const schema = yield* Effect.try({
        try: () => compileEffectStruct(ir, [{ name: "context", displayName: "Context", type }]),
        catch: () =>
            new BackendError({
                operation: "context",
                kind: "InvalidConfiguration",
                message: "Invalid context definition.",
                retryable: false,
            }),
    });
    yield* Schema.decodeUnknownEffect(Schema.toEncoded(schema), {
        onExcessProperty: "error",
    })({ context: snapshot }).pipe(
        Effect.mapError(
            () =>
                new BackendError({
                    operation: "context",
                    kind: "InvalidConfiguration",
                    message: "The bound context does not match its definition.",
                    retryable: false,
                })
        )
    );
    return snapshot;
});

export const projectPolicyDefinition = Effect.fnUntraced(function* (options: {
    ir: OntologyIR;
    surface?: OntologyIR;
    reader: QueryReader;
    context: Record<string, unknown>;
}) {
    const { ir, context } = options;
    const { specialized, actions, queries } = yield* specializePolicy(options);
    const properties = policyProperties(specialized);
    const fixed: FixedActionParameterValues = Object.fromEntries(
        actions.map((a) => [
            a.actionType,
            Object.fromEntries((a.bind ?? []).map((b) => [b.parameter, b.expression])),
        ])
    );
    const exposed = yield* validateContext(ir, context);
    const visible = projectOntologyDefinition({
        ir: { ...(options.surface ?? ir), policy: undefined },

        context: exposed,

        allowedObjectTypeProperties: Object.fromEntries(
            [...properties.allowed].map(([type, names]) => [type, [...names]])
        ),
        fixedActionParameterValues: fixed,
        projectFixedActionParameterValuesInDefaults: true,
        filterSchemaByAuthorization: true,
        visibleActionTypes: actions.map((a) => a.actionType),
        visibleFunctions: queries.map((q) => q.function),
    });
    visible.objectTypes = visible.objectTypes.map((object) => ({
        ...object,
        properties: object.properties.map((property) =>
            properties.guaranteed.get(object.name)?.has(property.name) || property.type.kind === "optional"
                ? property
                : { ...property, type: { kind: "optional", value: { type: property.type } } }
        ),
    }));
    // Replacing the context can invalidate an upstream prediction. Validate
    // both before and after projection: stripping an assignment must not turn
    // an invalid source program into an apparently valid partial prediction.
    const invalidPredictions = new Map<string, (readonly (string | number)[])[]>();
    for (const candidate of [{ ...ir, policy: undefined }, visible]) {
        const validation = validate(candidate);
        if (validation.kind === "err") {
            for (const issue of validation.value) {
                const path = issue.path;
                if (
                    path?.[0] === "actionTypes" &&
                    typeof path[1] === "number" &&
                    (path[2] === "program" || path[2] === "prediction")
                ) {
                    const name = candidate.actionTypes[path[1]]!.name;
                    invalidPredictions.set(name, [...(invalidPredictions.get(name) ?? []), path]);
                }
            }
        }
    }
    visible.actionTypes = visible.actionTypes.map((action) =>
        invalidPredictions.has(action.name) ? { ...action, prediction: undefined } : action
    );
    for (const action of visible.actionTypes) {
        const source = ir.actionTypes.find((candidate) => candidate.name === action.name)!;
        const omittedDefaults = action.parameters
            .filter(
                (parameter) =>
                    !parameter.defaultValue &&
                    source.parameters.find((candidate) => candidate.name === parameter.name)?.defaultValue
            )
            .map((parameter) => ["parameters", parameter.name, "defaultValue"]);
        const paths = [...(invalidPredictions.get(action.name) ?? []), ...omittedDefaults];
        if (paths.length)
            yield* Effect.logWarning(
                "Omitted client action computations incompatible with the projected ontology.",
                { action: action.name, paths }
            );
    }
    const validation = validate(visible);
    if (validation.kind === "err")
        return yield* new BackendError({
            operation: "policy.project",
            kind: "InvalidConfiguration",
            message: "The projected ontology definition is invalid.",
            issues: validation.value,
            retryable: false,
        });
    return { ir: visible, context: exposed, specialized, fixed };
});
