import { expect, it } from "vite-plus/test";
import { defineEffectAppConfig, defineEffectLibraryConfig } from "./effect.js";
import { defineLibraryConfig } from "./index.js";

it("Effect test helpers share Vite+'s runner without changing base libraries", () => {
    const config = defineEffectLibraryConfig();
    expect(config.test?.alias).toEqual([{ find: /^vitest$/, replacement: "vite-plus/test" }]);
    // Worker pools need the real vitest/worker entry, not vite-plus/test/worker.
    expect(/^vitest$/.test("vitest/worker")).toBe(false);
    expect(config.test?.server?.deps?.inline).toContain("@effect/vitest");
    expect(defineLibraryConfig().test?.alias).toBeUndefined();
});

it("Effect test defaults preserve caller aliases and inlined dependencies", () => {
    const config = defineEffectLibraryConfig({
        test: { alias: { app: "/src" }, server: { deps: { inline: ["test-helper"] } } },
    });
    expect(config.test?.alias).toEqual(
        expect.arrayContaining([
            { find: /^vitest$/, replacement: "vite-plus/test" },
            { find: "app", replacement: "/src" },
        ])
    );
    expect(config.test?.server?.deps?.inline).toEqual(
        expect.arrayContaining(["@effect/vitest", "test-helper"])
    );
});

it("the Effect app preset keeps app tasks and adds Effect's test and lint setup", () => {
    const config = defineEffectAppConfig({ run: { tasks: { build: { command: [] } } } });
    expect(config.test?.alias).toEqual([{ find: /^vitest$/, replacement: "vite-plus/test" }]);
    expect(config.test?.passWithNoTests).toBe(true);
    expect(config.lint?.extends?.length).toBe(1);
    const tasks = config.run?.tasks ?? {};
    expect(tasks.check).toMatchObject({ command: "vp check" });
    expect(tasks.test).toMatchObject({ command: "vp test", dependsOn: ["build"] });
    // An overridden command keeps the preset's dependencies.
    expect(tasks.build).toMatchObject({ command: [], dependsOn: expect.arrayContaining(["check"]) });
});
