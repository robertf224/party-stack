import { moduleFingerprint } from "@party-stack/ontology-storage/module";
import { evictDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";
import type { ConnectionTest } from "./connection.js";
const namespace = (env as unknown as { CONNECTION: DurableObjectNamespace<ConnectionTest> }).CONNECTION;

it("a connection DO shares across RPCs, stops on last release and reopens the saved credential after eviction", async () => {
    const address = moduleFingerprint([crypto.randomUUID(), "org", "alice", "example"]);
    const a = namespace.getByName(address);
    const b = namespace.getByName(address);
    const { connection, logins } = await a.boot();
    expect(logins).toBe(1);
    expect(await b.read()).toEqual(["sample"]);
    expect((await a.status()).sockets).toBe(0);
    const first = await a.watch();
    const second = await b.watch();
    expect(await a.status()).toEqual({ registrations: 1, sockets: 1, active: 1, listeners: 2 });
    await a.stop(first);
    expect(await b.refresh(second)).toBe(true);
    await b.stop(second);
    await expect.poll(async () => (await a.status()).active).toBe(0);
    const before = await a.watch();
    expect(await b.status()).toEqual({ registrations: 2, sockets: 2, active: 1, listeners: 1 });
    // An active outbound socket keeps the DO running. Crash it without
    // finalizing any of the scopes, just as a deployment can interrupt it.
    await expect(a.crash()).rejects.toThrow(/Intentional crash during a connection watch/);
    const cold = namespace.getByName(address);
    expect(await cold.boot()).toEqual({ connection, logins: 0 });
    expect(await cold.refresh(before)).toBe(false);
    expect(await cold.status()).toEqual({ registrations: 0, sockets: 0, active: 0, listeners: 0 });
    await evictDurableObject(cold);
    // A cold maintenance wake reopens the authority without creating demand.
    expect(await runDurableObjectAlarm(cold)).toBe(true);
    expect((await cold.status()).sockets).toBe(0);
    expect(await cold.boot()).toEqual({ connection, logins: 0 });
    const next = await cold.watch();
    expect(await cold.refresh(next)).toBe(true);
    expect(await cold.read()).toEqual(["sample"]);
    await cold.revoke();
    await expect(Promise.resolve(cold.read())).rejects.toThrow(/Resource not found/);
    await expect(Promise.resolve(cold.watch())).rejects.toThrow(/Resource not found/);
    expect(await cold.status()).toMatchObject({ registrations: 1, sockets: 1, listeners: 1 });
    expect(await cold.refresh(next)).toBe(false);
    await cold.stop(next);
    await expect.poll(async () => (await cold.status()).active).toBe(0);
}, 30000);
