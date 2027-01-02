import { projectFields } from "@party-stack/ontology";

export const foundryUserToUser = projectFields("id", "givenName", "familyName", "email", {
    avatar: "profilePicture",
});
