import { moduleFingerprint } from "@party-stack/ontology-storage/module";
import type { ActionTypeDef, AtomicProgram } from "@party-stack/ontology-spec";
import type { ActionType, Ontology, Prediction } from "@party-stack/ontology-spec/meta";

type Manifest = NonNullable<Ontology["release"]>;
type Contract = Pick<ActionTypeDef, "name" | "parameters" | "id">;

// Hash only the public call shape and portable code. A new installation of the
// same artifact can reuse the cached object. Source bundles and private imports
// are never required to compute or check this identity.
function address(action: Contract, program: AtomicProgram) {
    return moduleFingerprint({
        format: "prediction-v1",
        actionTypeId: action.id ?? action.name,
        name: action.name,
        parameters: action.parameters
            .map(({ id, name, type }) => ({ id: id ?? name, name, type }))
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
        program,
    });
}

export function packagePredictions(actions: ActionTypeDef[], release: Pick<Manifest, "id" | "generation">) {
    const artifacts: Prediction[] = [];
    const manifest: Manifest = { id: release.id, generation: release.generation, predictions: [] };
    const contracts = actions.map((action) => {
        const { prediction, program: _implementation, ...contract } = action;
        if (prediction) {
            const id = address(contract, prediction);
            artifacts.push({ id, program: prediction });
            manifest.predictions.push({ actionTypeId: contract.id ?? contract.name, artifact: id });
        }
        return contract;
    });
    return { manifest, contracts, artifacts };
}

/** Resolve only the selected contracts. The authenticated descriptor establishes
 * the expected digests. A stale, partial or substituted row must never activate. */
export function selectPredictions(actions: ActionType[], release: Manifest) {
    const invalid = () => {
        throw new TypeError("Invalid prediction manifest or artifact.");
    };
    if (
        !release.id ||
        !Number.isSafeInteger(release.generation) ||
        release.generation < 1 ||
        !Array.isArray(release.predictions)
    )
        return invalid();
    const byAction = new Map<string, string>();
    for (const { actionTypeId, artifact } of release.predictions) {
        if (!actionTypeId || !artifact || byAction.has(actionTypeId)) return invalid();
        byAction.set(actionTypeId, artifact);
    }
    const expected = new Map<string, ActionType>();
    for (const action of actions) {
        if (action.prediction !== undefined || action.program !== undefined) return invalid();
        const digest = byAction.get(action.id ?? action.name);
        if (!digest) continue;
        if (expected.has(digest)) return invalid();
        expected.set(digest, action);
    }
    return {
        ids: [...expected.keys()],
        resolve(artifacts: Prediction[]) {
            const verified = new Map<ActionTypeDef, AtomicProgram>();
            for (const { id, program } of artifacts) {
                const action = expected.get(id);
                if (
                    !action ||
                    verified.has(action) ||
                    program.kind !== "atomic" ||
                    address(action, program) !== id
                )
                    return invalid();
                verified.set(action, program);
            }
            if (verified.size !== expected.size) return invalid();
            return actions.map((action) => {
                const prediction = verified.get(action);
                return prediction ? { ...action, prediction } : action;
            });
        },
    };
}
