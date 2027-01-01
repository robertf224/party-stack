import { projectFields } from "@party-stack/ontology";
import { readObjects } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { eq, field } from "@party-stack/ontology-storage";
import { byteSource } from "@party-stack/ontology-storage/blobs";
import { Effect, Stream } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { projectFoundryUsers } from "./admin.js";
import { foundryUserProfilePictureAttachment } from "./foundryUser.js";
const mocks = vi.hoisted(() => ({
    profilePicture: vi.fn(),
    getBatch: vi.fn(),
    search: vi.fn(),
    list: vi.fn(),
}));

vi.mock("@osdk/foundry.admin", () => ({
    Users: {
        profilePicture: mocks.profilePicture,
        getBatch: mocks.getBatch,
        search: mocks.search,
        list: mocks.list,
    },
}));

const options = {
    baseUrl: "https://foundry.example",
    egress: { fetch: vi.fn(), createWebSocket: vi.fn() },
};
const profile = () =>
    Effect.scoped(
        Effect.gen(function* () {
            const { backend } = yield* projectFoundryUsers(
                "Person",
                projectFields("id", { avatar: "profilePicture" })
            ).open(options);
            return yield* backend.attachments!.read(foundryUserProfilePictureAttachment("user-1"));
        })
    );

describe("Foundry user projections", () => {
    it("loads the signed-in user by ID through the native backend instead of an unfiltered collection", async () => {
        const lens = projectFields("id", "givenName", "familyName", "email", { avatar: "profilePicture" });
        const user = {
            id: "user-1",
            username: "robert",
            givenName: "Robert",
            familyName: "Fidler",
            email: "robert@example.com",
        };
        mocks.search.mockResolvedValue({ data: [] });
        mocks.list.mockResolvedValue({ data: [user] });
        mocks.getBatch.mockResolvedValue({ data: { [user.id]: user } });
        const adapter = projectFoundryUsers("User", lens).open(options);
        const snapshot = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const { backend } = yield* adapter;
                    return yield* readObjects(
                        backend,
                        objectSubset("User", { where: eq(field("id"), "user-1") })
                    );
                })
            )
        );
        expect(snapshot.rows).toMatchObject([
            {
                key: "user-1",
                value: {
                    id: "user-1",
                    givenName: "Robert",
                    familyName: "Fidler",
                    email: "robert@example.com",
                    avatar: { id: expect.stringContaining("foundry-user-profile:") },
                },
            },
        ]);
        expect(mocks.getBatch).toHaveBeenCalledWith(expect.anything(), [{ userId: "user-1" }]);
        expect(mocks.search).not.toHaveBeenCalled();
    });
    it("represents a missing profile picture as an empty blob", async () => {
        mocks.profilePicture.mockResolvedValue(
            new Response(null, {
                status: 204,
            })
        );
        await expect(Effect.runPromise(profile()).then((blob) => blob.size)).resolves.toBe(0);
    });

    it("omits attachment access when a projection excludes pictures", async () => {
        const projection = projectFoundryUsers("User", projectFields("id", "username"));
        const { backend } = await Effect.runPromise(Effect.scoped(projection.open(options)));
        expect(backend.attachments).toBeUndefined();
    });
});

it("returns profile-picture bytes as a stream without buffering the response", async () => {
    const response = new Response(
        new ReadableStream({
            start(controller) {
                controller.enqueue(new Uint8Array([1, 2, 3]));
            },
        }),
        { headers: { "Content-Type": "image/png" } }
    );
    const buffer = vi.spyOn(response, "blob");
    mocks.profilePicture.mockResolvedValue(response);
    const source = await Effect.runPromise(profile());
    expect(source).not.toBeInstanceOf(Blob);
    expect(source.type).toBe("image/png");
    expect(buffer).not.toHaveBeenCalled();
    const head = await Effect.runPromise(Stream.runHead(byteSource(source).stream));
    expect(head).toMatchObject({ _tag: "Some", value: new Uint8Array([1, 2, 3]) });
});
