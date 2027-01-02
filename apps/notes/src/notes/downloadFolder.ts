import { definePin, Type } from "@party-stack/ontology";
import { eq, field, input, literal, related, local, sub } from "@party-stack/ontology/query/ir";

export const downloadFolder = definePin<{ folderId: string }>("downloadFolder", {
    attachments: "all",
    query: {
        inputs: [{ name: "folderId", displayName: "Folder", type: Type.string({}) }],
        select: [
            sub("folder", {
                from: { source: { objectType: "Notebook" }, binding: "folder" },
                where: eq(field("folder", "id"), input("folderId")),
                select: [
                    sub("notes", {
                        from: { source: related(local("folder"), "notes"), binding: "note" },
                        where: eq(field("note", "trashed"), literal(false)),
                        select: [
                            sub("attachments", {
                                from: {
                                    source: related(local("note"), "attachments"),
                                    binding: "attachment",
                                },
                                select: [],
                            }),
                        ],
                    }),
                ],
            }),
        ],
    },
});
