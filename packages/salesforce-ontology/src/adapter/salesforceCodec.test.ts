import { Type } from "@party-stack/ontology";
import { Temporal } from "temporal-polyfill";
import { describe, expect, it } from "vite-plus/test";
import { createSalesforceCodec } from "./salesforceCodec.js";

describe("createSalesforceCodec", () => {
    const codec = createSalesforceCodec({
        types: [],
        objectTypes: [
            {
                name: "Account",
                displayName: "Account",
                pluralDisplayName: "Accounts",
                primaryKey: "Id",
                properties: [
                    { name: "Id", displayName: "Id", type: Type.string({}) },
                    { name: "Name", displayName: "Name", type: Type.string({}) },
                    { name: "CreatedDate", displayName: "Created Date", type: Type.timestamp({}) },
                    {
                        name: "CloseDate",
                        displayName: "Close Date",
                        type: Type.optional({ type: Type.date({}) }),
                    },
                    {
                        name: "Tags",
                        displayName: "Tags",
                        type: Type.list({ elementType: Type.string({}) }),
                    },
                ],
            },
        ],
        linkTypes: [],
        actionTypes: [],
        functions: [],
    });

    it("strips Salesforce attributes and decodes temporal/multipicklist values", () => {
        expect(
            codec.decodeObject("Account", {
                attributes: { type: "Account", url: "/services/data/v61.0/sobjects/Account/001" },
                Id: "001xx",
                Name: "Acme",
                CreatedDate: "2026-08-06T12:00:00.000Z",
                CloseDate: "2026-08-07",
                Tags: "a;b",
            })
        ).toEqual({
            Id: "001xx",
            Name: "Acme",
            CreatedDate: Temporal.Instant.from("2026-08-06T12:00:00.000Z"),
            CloseDate: Temporal.PlainDate.from("2026-08-07"),
            Tags: ["a", "b"],
        });
    });

    it("encodes multipicklist and temporal values for Flow inputs", () => {
        expect(codec.encodeValue(Type.list({ elementType: Type.string({}) }), ["a", "b"])).toBe("a;b");
        expect(codec.encodeValue(Type.timestamp({}), Temporal.Instant.from("2026-08-06T12:00:00Z"))).toBe(
            "2026-08-06T12:00:00Z"
        );
        expect(codec.encodeValue(Type.date({}), Temporal.PlainDate.from("2026-08-07"))).toBe("2026-08-07");
    });
});
