import {
    applyLensToObjectType,
    schema as s,
    AttachmentContentConstraint,
    type Lens,
    type ObjectTypeDef,
} from "@party-stack/ontology-spec";
import type * as v from "@party-stack/ontology-spec/values";

/** Bind the account directory on its own. A project may already have
 * domain objects called User or Group. */
export const foundryAdminOntology = s.ontology({
    id: "party-stack.foundry.admin",
    objectTypes: {
        FoundryUser: s.objectType({
            primaryKey: "id",
            title: "username",
            displayName: "Foundry user",
            pluralDisplayName: "Foundry users",
            properties: {
                id: s.string(),
                username: s.string(),
                givenName: s.optional(s.string()),
                familyName: s.optional(s.string()),
                email: s.optional(s.string()),
                profilePicture: s.optional(
                    s.attachment({
                        constraint: {
                            content: AttachmentContentConstraint.image({
                                mediaTypes: ["image/png", "image/jpeg", "image/gif", "image/svg+xml"],
                            }),
                        },
                    })
                ),
            },
        }),
        FoundryGroupMembership: s.objectType({
            primaryKey: "id",
            displayName: "Effective membership",
            pluralDisplayName: "Effective memberships",
            properties: {
                id: s.string(),
                userId: s.objectReference("FoundryUser"),
                groupId: s.objectReference("FoundryGroup"),
            },
        }),
        FoundryGroup: s.objectType({
            primaryKey: "id",
            title: "name",
            displayName: "Foundry group",
            pluralDisplayName: "Foundry groups",
            properties: { id: s.string(), name: s.string(), description: s.optional(s.string()) },
        }),
    },
    linkTypes: [
        {
            source: { objectType: "FoundryGroupMembership", name: "memberships", displayName: "Memberships" },
            target: { objectType: "FoundryUser", name: "user", displayName: "User" },
            foreignKey: "userId",
            cardinality: "many",
        },
        {
            source: { objectType: "FoundryGroupMembership", name: "memberships", displayName: "Memberships" },
            target: { objectType: "FoundryGroup", name: "group", displayName: "Group" },
            foreignKey: "groupId",
            cardinality: "many",
        },
    ],
});
export const foundryUserObjectType = foundryAdminOntology.objectTypes.find((t) => t.name === "FoundryUser")!;

const PROFILE_PICTURE_PREFIX = "foundry-user-profile:";
const PROFILE_PICTURE_CACHE_WINDOW_MS = 60 * 60 * 1_000;

/**
 * Foundry exposes profile pictures through a mutable endpoint but does not
 * include presence or version metadata on User records. The hourly bucket acts
 * as a pseudo-version so BlobManager can retain its immutable-ID cache model:
 * user rows loaded in the same hour share cached content, while a later row
 * load produces a new ID and refetches the picture. Missing pictures are stored
 * as empty blobs for that bucket and retried when the ID rotates.
 */
export function foundryUserProfilePictureAttachment(userId: string): v.attachment {
    const cacheBucket = Math.floor(Date.now() / PROFILE_PICTURE_CACHE_WINDOW_MS);
    return {
        id: `${PROFILE_PICTURE_PREFIX}${encodeURIComponent(userId)}:${cacheBucket}`,
    };
}

export function decodeFoundryUserProfilePictureAttachment(attachmentId: string): string | undefined {
    if (!attachmentId.startsWith(PROFILE_PICTURE_PREFIX)) {
        return;
    }
    const encoded = attachmentId.slice(PROFILE_PICTURE_PREFIX.length);
    const separator = encoded.lastIndexOf(":");
    if (separator >= 0 && !/^\d+$/.test(encoded.slice(separator + 1))) {
        return;
    }
    try {
        return decodeURIComponent(separator < 0 ? encoded : encoded.slice(0, separator));
    } catch {
        return;
    }
}

export function createFoundryUserObjectType(objectType: string, lens: Lens): ObjectTypeDef {
    return applyLensToObjectType(foundryUserObjectType, lens, {
        name: objectType,
    });
}
