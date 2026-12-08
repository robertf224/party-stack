import { assert, describe, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer, Option } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { GitHub, makeGitHub, PullRequestComments } from "./PullRequestComments.js";

const pr = { owner: "acme", name: "app", number: 7 };

/** GitHub with two pages of comments, recording what's created and updated. */
const github = (created: Array<unknown>, updated: Array<unknown>) =>
    GitHub.layerTest({
        PullRequestComments: ({ after }) =>
            Effect.succeed({
                repository: {
                    pullRequest: {
                        id: "PR_node",
                        comments:
                            after === null || after === undefined
                                ? {
                                      pageInfo: { hasNextPage: true, endCursor: "page-2" },
                                      // Someone else quoting the marker isn't ours.
                                      nodes: [
                                          {
                                              id: "c1",
                                              body: "<!-- marker --> quoted",
                                              viewerDidAuthor: false,
                                          },
                                      ],
                                  }
                                : {
                                      pageInfo: { hasNextPage: false, endCursor: null },
                                      nodes: [
                                          null,
                                          { id: "c2", body: "<!-- marker --> ours", viewerDidAuthor: true },
                                      ],
                                  },
                    },
                },
            }),
        AddComment: (variables) =>
            Effect.sync(() => created.push(variables)).pipe(
                Effect.as({ addComment: { commentEdge: { node: { id: "c3" } } } })
            ),
        UpdateIssueComment: (variables) =>
            Effect.sync(() => updated.push(variables)).pipe(
                Effect.as({ updateIssueComment: { issueComment: { id: variables.id } } })
            ),
    });

const service = (created: Array<unknown> = [], updated: Array<unknown> = []) =>
    Layer.effect(PullRequestComments, makeGitHub).pipe(Layer.provide(github(created, updated)));

describe("GitHub pull request comments", () => {
    it.effect("finds this credential's comment with the marker, on any page", () =>
        Effect.gen(function* () {
            const found = yield* (yield* PullRequestComments).find(pr, "<!-- marker -->");
            assert.deepStrictEqual(found, Option.some({ id: "c2", body: "<!-- marker --> ours" }));
        }).pipe(Effect.provide(service()))
    );

    it.effect("comments on the pull request's node and updates by comment id", () => {
        const created: Array<unknown> = [];
        const updated: Array<unknown> = [];
        return Effect.gen(function* () {
            const comments = yield* PullRequestComments;
            assert.deepStrictEqual(yield* comments.create(pr, "hello"), { id: "c3", body: "hello" });
            yield* comments.update("c3", "bye");
            assert.deepStrictEqual(created, [{ subjectId: "PR_node", body: "hello" }]);
            assert.deepStrictEqual(updated, [{ id: "c3", body: "bye" }]);
        }).pipe(Effect.provide(service(created, updated)));
    });

    it.effect("needs no token until it calls GitHub", () =>
        Effect.gen(function* () {
            // Building the service is enough for code that never comments, such as a run outside a pull request.
            yield* PullRequestComments;
        }).pipe(
            Effect.provide(PullRequestComments.layerGitHub),
            Effect.provide(
                Layer.succeed(
                    HttpClient.HttpClient,
                    HttpClient.make((request) =>
                        Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null)))
                    )
                )
            ),
            Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({})))
        )
    );
});
