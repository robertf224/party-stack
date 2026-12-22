import { Type, projectFields, type OntologyIR, type TypeDef } from "@party-stack/ontology";
import {
    context,
    eq,
    exists,
    field,
    literal,
    selectCase,
    selectField,
    sub,
} from "@party-stack/ontology/query/ir";
import ontology from "../ontology/ontology";
import type { AuthModelView } from "@party-stack/better-auth/storage";

const string = Type.string({});
const instant = Type.timestamp({});
const optional = (type: TypeDef) => Type.optional({ type });
const person = Type.objectReference({ objectType: "User" });
const object = (name: string, fields: Record<string, TypeDef>, primaryKey = "id") => ({
    name,
    displayName: name,
    pluralDisplayName: `${name}s`,
    primaryKey,
    properties: Object.entries(fields).map(([name, type]) => ({ name, displayName: name, type })),
});

// The server owns the complete schema. The remote server exposes only the
// issue-tracker ontology view, excluding private auth types and properties.
export const serverOntology: OntologyIR = {
    ...ontology,
    policy: {
        objects: {
            select: ontology.objectTypes.map((type) =>
                sub(type.name, {
                    from: { source: { objectType: type.name }, binding: type.name },
                    select: type.properties.flatMap((p) =>
                        type.name === "User" && p.name === "email"
                            ? [
                                  selectCase({
                                      branches: [
                                          {
                                              condition: eq(field("User", "id"), context("userId")),
                                              select: [selectField(p.name, field(type.name, p.name))],
                                          },
                                      ],
                                  }),
                              ]
                            : [selectField(p.name, field(type.name, p.name))]
                    ),
                })
            ),
        },
        actions: ontology.actionTypes.map((action) => ({
            actionType: action.name,
            check: exists({
                from: { source: { objectType: "User" }, binding: "principal" },
                where: eq(field("principal", "id"), context("userId")),
                select: [selectField("id", field("principal", "id"))],
            }),
        })),
        functions: (ontology as OntologyIR).functions.map((query) => ({
            function: query.name,
            check: literal(true),
        })),
    },
    objectTypes: [
        ...ontology.objectTypes.filter((object) => object.name !== "User"),
        {
            ...ontology.objectTypes.find((object) => object.name === "User")!,
            properties: [
                ...ontology.objectTypes.find((object) => object.name === "User")!.properties,
                ...Object.entries({
                    displayName: string,
                    emailVerified: Type.boolean({}),
                    avatarUrl: optional(string),
                    createdAt: instant,
                    updatedAt: instant,
                }).map(([name, type]) => ({ name, displayName: name, type })),
            ],
        },
        object("Session", {
            id: string,
            person,
            token: string,
            expiresAt: instant,
            createdAt: instant,
            updatedAt: instant,
            ipAddress: optional(string),
            userAgent: optional(string),
        }),
        object("LoginMethod", {
            id: string,
            person,
            issuer: string,
            accountId: string,
            providerId: string,
            accessToken: optional(string),
            refreshToken: optional(string),
            idToken: optional(string),
            accessTokenExpiresAt: optional(instant),
            refreshTokenExpiresAt: optional(instant),
            scope: optional(string),
            passwordHash: optional(string),
            createdAt: instant,
            updatedAt: instant,
        }),
        object("Verification", {
            id: string,
            identifier: string,
            value: string,
            expiresAt: instant,
            createdAt: instant,
            updatedAt: instant,
        }),
    ],
};
export const authModels: Record<string, AuthModelView> = {
    user: {
        objectType: "User",
        lens: projectFields(
            "id",
            { name: "displayName" },
            "email",
            "emailVerified",
            { image: "avatarUrl" },
            "givenName",
            "familyName",
            "createdAt",
            "updatedAt"
        ),
    },
    session: {
        objectType: "Session",
        lens: projectFields(
            "id",
            { userId: "person" },
            "token",
            "expiresAt",
            "createdAt",
            "updatedAt",
            "ipAddress",
            "userAgent"
        ),
    },
    account: {
        objectType: "LoginMethod",
        lens: projectFields(
            "id",
            { userId: "person" },
            "issuer",
            "accountId",
            "providerId",
            "accessToken",
            "refreshToken",
            "idToken",
            "accessTokenExpiresAt",
            "refreshTokenExpiresAt",
            "scope",
            { password: "passwordHash" },
            "createdAt",
            "updatedAt"
        ),
    },
    verification: { objectType: "Verification" },
};
