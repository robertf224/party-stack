import { runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";
import type { RuntimeAlarmTest } from "./worker.js";

interface TestEnvironment {
    RUNTIME_ALARM: DurableObjectNamespace<RuntimeAlarmTest>;
}
const namespace = (env as unknown as TestEnvironment).RUNTIME_ALARM;

it("commits, replaces, rolls back and cancels the native slot with the Tables write", async () => {
    const stub = namespace.get(namespace.newUniqueId());
    const at = Date.now() + 60_000;
    expect(await stub.edit(at)).toMatchObject({ result: "Success", at, alarm: at });
    expect(await stub.edit(at - 1000, true)).toMatchObject({
        result: "Failure",
        staged: at - 1000,
        at,
        alarm: at,
    });
    expect(await stub.edit(null, true)).toMatchObject({ result: "Failure", staged: null, at, alarm: at });
    expect(await stub.edit(at + 1000)).toMatchObject({ at: at + 1000, alarm: at + 1000 });
    expect(await stub.edit(null)).toMatchObject({ result: "Success", at: null, alarm: null });
    expect(await runDurableObjectAlarm(stub)).toBe(false);
});

it("awaits a due pass from a platform event and rearms the next deadline", async () => {
    const stub = namespace.get(namespace.newUniqueId());
    const before = Date.now();
    expect(await stub.edit(before)).toMatchObject({ result: "Success", at: before, runs: 0 });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const next = await stub.state();
    expect(next.runs).toBe(1);
    expect(next.at).toBeGreaterThanOrEqual(before + 60_000);
    expect(next.alarm).toBe(next.at);
});
