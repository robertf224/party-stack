import { it, expect } from "vitest";
import { egress, restrictEgress, schema as s, type EgressOptions } from "./index.js";

it("captures the forwarding action and preserves it when an import narrows the grant", () => {
    const source = { objectType: "Account", property: "access" };
    const handler = { javascript: "source", export: "sign", source };
    const grant = egress("https://service.example/api", {
        handler,
        requestHeaders: ["authorization"],
        methods: ["GET", "POST"],
        webSocket: true,
    });
    source.property = "other";
    handler.export = "other";
    expect(restrictEgress(grant, {})).toEqual(grant);
    const limited = restrictEgress(grant, {
        methods: ["GET"],
        pathPrefix: "/api/profile",
    });
    expect(limited).toEqual({
        origin: "https://service.example",
        methods: ["GET"],
        pathPrefix: "/api/profile",
        handler: {
            javascript: "source",
            export: "sign",
            source: { objectType: "Account", property: "access" },
        },
        requestHeaders: ["authorization"],
    });
    expect(() => restrictEgress(limited, { methods: ["POST"] })).toThrow(/grant/);
    expect(() => restrictEgress(limited, { pathPrefix: "/api" })).toThrow(/grant/);
    expect(() => restrictEgress(limited, { webSocket: true })).toThrow(/grant/);
});

it("keeps destination limits off stored handles", () => {
    const property = s.struct({ access: s.egressReference("saved") });
    expect(property.ir).toMatchObject({
        kind: "struct",
        value: {
            fields: [{ name: "access", type: { kind: "egressReference", value: { egress: "saved" } } }],
        },
    });
    expect(JSON.stringify(property.ir)).not.toContain("limits");
    if (false) {
        // @ts-expect-error Only a module or instance input can narrow a supplied grant.
        s.struct({ access: s.egressReference({ methods: ["GET"] }) });
    }
});

it("rejects malformed handlers and authority supplied as an import constraint", () => {
    const grant = (options: EgressOptions) => egress("https://service.example", options);
    for (const handler of [
        null,
        false,
        {},
        { actionType: "sign" },
        { javascript: "source", export: " " },
        { javascript: "source", export: "sign", source: { objectType: "User" } },
        { javascript: "source", export: "sign", source: { objectType: "User", property: " " } },
        {
            javascript: "source",
            export: "sign",
            source: { objectType: "User", property: "access", key: "unrelated" },
        },
        { javascript: "source", export: "sign", target: "other" },
    ]) {
        expect(() => grant({ handler } as EgressOptions)).toThrow(/handler/);
    }
    // @ts-expect-error An imported capability cannot choose its own authority.
    expect(() => s.egressReference({ handler: { actionType: "sign" } })).toThrow(/requirement/);
    // @ts-expect-error An import cannot bypass its issuer's header policy.
    expect(() => s.egressReference({ requestHeaders: ["authorization"] })).toThrow(/requirement/);
    expect(() => grant({ requestHeaders: ["cookie"] })).toThrow(/headers/);
});
