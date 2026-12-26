import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { serveOntologyWorker } from "@party-stack/ontology/worker";
import { Runtime } from "@party-stack/runtime";
import { webPlatform } from "@party-stack/web-runtime";
import { Effect } from "effect";
import { ir } from "./ontology";

serveOntologyWorker({
    enableRealtime: true,
    id: "website-playground",
    ir,
    platform: webPlatform({ storage: "memory" }),
    backend: Effect.gen(function* () {
        const { scheduler } = yield* Runtime;
        const backend = yield* makeOwnedBackend({
            ir,
            namespace: "todos",
        });
        yield* scheduler.start.pipe(Effect.orDie);
        for (const [index, title] of ["Pick the music", "Invite your friends", "Enjoy the party"].entries()) {
            yield* backend.applyAction({
                id: `seed-${index}`,
                name: "createTodo",
                parameters: { id: `todo-${index}`, title },
            });
        }
        return backend;
    }),
});
