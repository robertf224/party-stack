import { expect, it } from "vite-plus/test";
import { defineAppConfig, defineLibraryConfig } from "../index.js";
import { withEffect } from "./effect.js";

it("Effect test helpers share Vite+'s runner without changing base libraries", () => {
    const config = defineLibraryConfig(withEffect());
    // Vitest resolves @effect/vitest's bare `vitest` import to the running instance. An alias to
    // `vite-plus/test` would resolve from the importing package instead, and reach a second Vitest
    // wherever that package's vite-plus is a different copy from the one running the tests.
    expect(config.test?.alias).toBeUndefined();
    expect(config.test?.server?.deps?.inline).toContain("@effect/vitest");
});

it("Effect test defaults preserve caller aliases and inlined dependencies", () => {
    const config = defineLibraryConfig(
        withEffect({ test: { alias: { app: "/src" }, server: { deps: { inline: ["test-helper"] } } } })
    );
    expect(config.test?.alias).toEqual({ app: "/src" });
    expect(config.test?.server?.deps?.inline).toEqual(
        expect.arrayContaining(["@effect/vitest", "test-helper"])
    );
});

it("Effect mixes into the app preset, keeping its tasks", () => {
    const config = defineAppConfig(withEffect({ run: { tasks: { build: { command: [] } } } }));
    expect(config.test?.server?.deps?.inline).toContain("@effect/vitest");
    expect(config.test?.passWithNoTests).toBe(true);
    expect(config.lint?.extends?.length).toBe(1);
    const tasks = config.run?.tasks ?? {};
    expect(tasks.check).toMatchObject({ command: "vp check" });
    expect(tasks.test).toMatchObject({ command: "vp test", dependsOn: ["build"] });
    // An overridden command keeps the preset's dependencies.
    expect(tasks.build).toMatchObject({ command: [], dependsOn: expect.arrayContaining(["check"]) });
});

it("Effect keeps a package's own lint presets and rules after its own", () => {
    const own = { rules: { "no-console": "error" as const } };
    const config = defineLibraryConfig(
        withEffect({ lint: { extends: [own], rules: { "vitest/no-standalone-expect": "off" } } })
    );
    expect(config.lint?.extends?.at(-1)).toBe(own);
    expect(config.lint?.rules?.["vitest/no-standalone-expect"]).toBe("off");
});

it("Effect passes a framework preset's own options through", () => {
    const config = withEffect({ start: { srcDirectory: "app" }, worktreeDev: false as const });
    expect(config.start).toEqual({ srcDirectory: "app" });
    expect(config.worktreeDev).toBe(false);
    expect(config.test?.server?.deps?.inline).toContain("@effect/vitest");
});
