import { Users } from "@osdk/foundry.admin";
import { readableByteSource } from "@party-stack/ontology-storage/blobs";
import { withRequestSignal } from "../utils/withRequestSignal.js";
import type { Client } from "@party-stack/foundry-client";
import type { ByteInput } from "@party-stack/ontology-storage/blobs";

export async function readProfilePicture(
    client: Client,
    userId: string,
    signal: AbortSignal
): Promise<ByteInput> {
    const response = await Users.profilePicture(withRequestSignal(client, signal), userId);
    if (response.status === 204 || !response.body) return new Blob();
    return readableByteSource(response.body, {
        type: response.headers.get("content-type") ?? "application/octet-stream",
    });
}
