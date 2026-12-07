import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { LocalGit } from "@party-stack/effect-git";
import * as TestRepository from "@party-stack/effect-git/testing";
import { Effect, Layer, Option } from "effect";
import { affected } from "./index.js";

interface Versions {
    /** The version `app`'s dependency `left-pad` resolves to. */
    readonly leftPad?: string;
    /** The version `left-pad` itself depends on. */
    readonly padCore?: string;
    /** The version of `typescript` the workspace root installs. */
    readonly typescript?: string;
}

/**
 * A pnpm v9 lockfile for a workspace where `packages/b` depends on `packages/a`, and `apps/app`
 * depends on `left-pad`, which depends on `pad-core`.
 */
const lockfile = ({
    leftPad = "1.3.0",
    padCore = "2.0.0",
    typescript = "5.9.3",
}: Versions = {}) => `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    devDependencies:
      typescript:
        specifier: ^5.0.0
        version: ${typescript}

  apps/app:
    dependencies:
      left-pad:
        specifier: ^1.0.0
        version: ${leftPad}

  packages/a: {}

  packages/b:
    dependencies:
      a:
        specifier: workspace:*
        version: link:../a

packages:

  left-pad@${leftPad}:
    resolution: {integrity: sha512-${leftPad.replaceAll(".", "")}}

  pad-core@${padCore}:
    resolution: {integrity: sha512-${padCore.replaceAll(".", "")}}

  typescript@${typescript}:
    resolution: {integrity: sha512-${typescript.replaceAll(".", "")}}

snapshots:

  left-pad@${leftPad}:
    dependencies:
      pad-core: ${padCore}

  pad-core@${padCore}: {}

  typescript@${typescript}: {}
`;

const manifest = (name: string) => `${JSON.stringify({ name })}\n`;

/** A committed workspace, under `prefix` in the repository, and the commit that holds it. */
const workspace = Effect.fnUntraced(function* (prefix = "") {
    const repo = yield* TestRepository.make;
    const at = (path: string) => (prefix === "" ? path : `${prefix}/${path}`);
    const base = yield* repo.commit({
        message: "workspace",
        date: "2026-12-01T10:00:00Z",
        files: {
            [at("package.json")]: manifest("root"),
            [at("pnpm-workspace.yaml")]: "packages:\n    - apps/*\n    - packages/*\n",
            [at("pnpm-lock.yaml")]: lockfile(),
            [at("apps/app/package.json")]: manifest("app"),
            [at("packages/a/package.json")]: manifest("a"),
            [at("packages/a/src/index.ts")]: "export const a = 1;\n",
            [at("packages/b/package.json")]: manifest("b"),
        },
    });
    let day = 2;
    const change = (files: Record<string, string>) =>
        repo.commit({
            message: "change",
            date: `2026-12-${String(day++).padStart(2, "0")}T10:00:00Z`,
            files: Object.fromEntries(Object.entries(files).map(([path, contents]) => [at(path), contents])),
        });
    const select = (since: string) =>
        affected({ since, directory: `${repo.directory}${prefix === "" ? "" : `/${prefix}`}` }).pipe(
            Effect.map((selection) => ({
                changed: selection.changed.map(({ name }) => name),
                everything: selection.everything,
            })),
            Effect.provide(
                Layer.provideMerge(LocalGit.layer({ directory: repo.directory }), NodeServices.layer)
            )
        );
    return { repo, base, change, select };
});

const only = (...changed: Array<string>) => ({ changed, everything: Option.none() });

describe("affected", () => {
    it.effect("selects packages with changed files and nothing for files outside packages", () =>
        Effect.gen(function* () {
            const { base, change, select } = yield* workspace();
            assert.deepStrictEqual(yield* select(base), only());
            yield* change({ "README.md": "docs\n" });
            assert.deepStrictEqual(yield* select(base), only());
            yield* change({ "packages/a/src/index.ts": "export const a = 2;\n" });
            assert.deepStrictEqual(yield* select(base), only("a"));
        })
    );

    it.effect("affects everything when a workspace file changes or the base is unknown", () =>
        Effect.gen(function* () {
            const { base, change, select } = yield* workspace();
            assert.deepStrictEqual((yield* select("0123456789012345678901234567890123456789")).changed, [
                "app",
                "a",
                "b",
            ]);
            yield* change({
                "pnpm-workspace.yaml": "packages:\n    - apps/*\n    - packages/*\n    - tools/*\n",
            });
            const selection = yield* select(base);
            assert.deepStrictEqual(selection.changed, ["app", "a", "b"]);
            assert.deepStrictEqual(selection.everything, Option.some("pnpm-workspace.yaml changed"));
        })
    );

    it.effect("traces lockfile changes to the projects whose installed dependencies differ", () =>
        Effect.gen(function* () {
            const { base, change, select } = yield* workspace();
            // A direct dependency's version.
            const direct = yield* change({ "pnpm-lock.yaml": lockfile({ leftPad: "1.3.1" }) });
            assert.deepStrictEqual(yield* select(base), only("app"));
            // A transitive dependency's version, with no direct dependency changing.
            yield* change({ "pnpm-lock.yaml": lockfile({ leftPad: "1.3.1", padCore: "2.0.1" }) });
            assert.deepStrictEqual(yield* select(direct), only("app"));
            // The root's own dependencies reach every package's build.
            const root = yield* change({
                "pnpm-lock.yaml": lockfile({ leftPad: "1.3.1", padCore: "2.0.1", typescript: "5.9.4" }),
            });
            assert.deepStrictEqual(
                (yield* select(direct)).everything,
                Option.some("the workspace root's dependencies changed")
            );
            // Reformatting the lockfile changes nothing a project installs.
            yield* change({
                "pnpm-lock.yaml": lockfile({
                    leftPad: "1.3.1",
                    padCore: "2.0.1",
                    typescript: "5.9.4",
                }).replace("settings:", "# reformatted\nsettings:"),
            });
            assert.deepStrictEqual(yield* select(root), only());
        })
    );

    it.effect("reads a workspace in a subdirectory of the repository", () =>
        Effect.gen(function* () {
            const { base, change, select } = yield* workspace("js");
            yield* change({
                "packages/b/README.md": "b\n",
                "pnpm-lock.yaml": lockfile({ padCore: "2.0.1" }),
            });
            assert.deepStrictEqual(yield* select(base), only("app", "b"));
        })
    );
});
