import { readObjects } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeHost } from "@party-stack/ontology-host";
import { build } from "@party-stack/ontology/module";
import { loadTrustedJavaScript } from "@party-stack/ontology/module/node";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { packageWebApp } from "@party-stack/web-apps/archive";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { catalog } from "./catalog";
import { publisher } from "./sample";

test("publishing is retryable, rejects conflicting revisions and never exposes an incomplete release", () =>
    Effect.gen(function* () {
        const host = yield* makeHost({ loadJavaScript: loadTrustedJavaScript });
        yield* host.deploy("store", build(publisher));
        const binding = yield* host.bind("store", catalog);
        const { backend } = yield* binding.get({});
        const stage = (id: string, version: number, blob: Blob, app = "guide") => {
            const archive = { id: "source-" + id };
            return backend.applyAction({
                id: "stage-" + id,
                name: "stage",
                parameters: { id, app, version, archive, contract: "" },
                attachmentUploads: [{ attachment: archive, blob }],
            });
        };
        const publish = (id: string, requestId = id) =>
            Effect.map(
                backend.applyAction({ id: "publish-" + requestId, name: "publishWeb", parameters: { id } }),
                (result) => result.result
            );
        const rows = (type: string) =>
            Effect.map(readObjects(backend, objectSubset(type)), (answer) => answer.rows);
        const zip = (script: string) =>
            new Blob([
                new Uint8Array(
                    packageWebApp({ html: "<body>guide</body>", styles: "body{color:blue}", script })
                ),
            ]);

        for (const [app, version, code] of [
            ["../outside", 1, "invalidAppId"],
            ["Guide", 1, "invalidAppId"],
            ["a".repeat(65), 1, "invalidAppId"],
            ["guide", 0, "invalidVersion"],
        ] as const) {
            const result = yield* Effect.result(
                stage("invalid-" + app.length + version, version, zip(""), app)
            );
            expect(result).toMatchObject({
                _tag: "Failure",
                failure: { kind: "ValidationFailed", issues: [{ code }] },
            });
        }
        expect(yield* rows("Upload")).toHaveLength(0);
        expect((yield* Effect.result(publish("missing")))._tag).toBe("Failure");

        yield* stage("broken", 1, new Blob(["invalid archive"]));
        expect((yield* Effect.result(publish("broken")))._tag).toBe("Failure");
        expect(yield* rows("Asset")).toHaveLength(0);
        expect(yield* rows("Release")).toHaveLength(0);
        yield* stage("original", 1, zip("window.name='one'"));
        const digest = yield* publish("original");
        const original = yield* rows("Asset");
        expect(original).toHaveLength(3);
        expect(yield* publish("original", "retry")).toBe(digest);
        yield* stage("conflict", 1, zip("window.name='replacement'"));
        expect((yield* Effect.result(publish("conflict")))._tag).toBe("Failure");
        expect(yield* rows("Asset")).toEqual(original);
        expect(yield* rows("Release")).toHaveLength(1);

        yield* stage("next", 2, zip("window.name='two'"));
        expect(yield* publish("next")).not.toBe(digest);
        expect(yield* rows("Asset")).toHaveLength(4);
        expect(yield* rows("Release")).toHaveLength(2);
        expect(yield* rows("Upload")).toHaveLength(4);
    }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)), Effect.scoped, Effect.runPromise));
