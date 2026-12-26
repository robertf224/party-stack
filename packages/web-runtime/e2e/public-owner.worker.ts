import { ownedFixture } from "@party-stack/ontology-backend/testing";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { serveOntologyWorker } from "@party-stack/ontology/worker";
import { Effect } from "effect";
import { webPlatform } from "../src/index.js";
import { increment, ir } from "./replica-fixture.js";

serveOntologyWorker({
    enableRealtime: true,
    id: new URL(location.href).searchParams.get("scope")!,
    ir,
    platform: webPlatform(),
    backend: Effect.gen(function* () {
        return yield* ownedFixture({
            namespace: "authority",
            ir,
            tables: yield* Memory.make(),
            mutators: { increment },
        });
    }),
});
