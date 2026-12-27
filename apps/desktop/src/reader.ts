import { Schema, Stream, Effect } from "effect";
import { documentById, type Workspace } from "./model";
import type { EffectOntologyReplica } from "@party-stack/ontology";

const save = Schema.Struct({ type: Schema.Literal("edit"), body: Schema.String });
const decode = Schema.decodeUnknownEffect(save, { onExcessProperty: "error" });

// The owner supplies the document binding. A renderer receives visible fields
// and can request one action against this document. The same stream can drive a
// React Native view, an Expo worker port or a Swift test via newline-delimited JSON.
export function bindReader(team: EffectOntologyReplica<Workspace>, id: string) {
    return {
        frames: team.liveQuery(documentById, { inputs: { id } }).pipe(
            Stream.map(([row]) => (row ? { title: row.title, body: row.body } : null)),
            Stream.changesWith((a, b) => a?.title === b?.title && a?.body === b?.body)
        ),
        receive: (payload: unknown) =>
            Effect.flatMap(decode(payload), ({ body }) => team.actions.edit.enqueue({ id, body })),
    };
}
