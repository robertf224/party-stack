// Auto-generated file - do not edit manually

import * as v from "@party-stack/ontology/values";

/** A mailing address. */
export type Address = {
    line1: string;
    line2?: string;
    city: string;
    state: string;
    zip: string;
};

/** A blog author. */
export type Author = {
    authorId: string;
    name: string;
    email: string;
    bio?: string;
    /** The author's profile picture. */
    avatar?: v.attachment;
    address?: Address;
    createdAt: v.timestamp;
};

/** A blog post. */
export type Post = {
    postId: string;
    title: string;
    body: string;
    authorId: string;
    status: "draft" | "published" | "archived";
    coverImage?: v.attachment;
    tags: Array<string>;
    createdAt: v.timestamp;
    publishedAt?: v.timestamp;
};

/** A comment on a blog post. */
export type Comment = {
    commentId: string;
    body: string;
    postId: string;
    authorId: string;
    createdAt: v.timestamp;
};

export type BlogOntologyContext = Record<string, unknown>;
export type CreatePostParameters = {
    postId?: string;
    author: string;
    title: string;
    body: string;
    status: "draft" | "published" | "archived";
    tags: Array<string>;
    createdAt?: v.timestamp;
};
export type SearchPostsParameters = {
    query: string;
    limit?: v.integer | undefined;
};
/** Search blog posts by query text. */
export type SearchPostsReturn = Array<string>;
export type BlogOntology = {
    context: BlogOntologyContext;
    objectTypes: {
        Author: {
            primaryKey: "authorId";
            properties: Author;
        };
        Post: {
            primaryKey: "postId";
            properties: Post;
        };
        Comment: {
            primaryKey: "commentId";
            properties: Comment;
        };
    };
    linkTypes: {
        Post: {
            author: { objectType: "Author"; cardinality: "one" };
            comments: { objectType: "Comment"; cardinality: "many" };
        };
        Author: {
            posts: { objectType: "Post"; cardinality: "many" };
            comment: { objectType: "Comment"; cardinality: "one" };
        };
        Comment: {
            post: { objectType: "Post"; cardinality: "one" };
            author: { objectType: "Author"; cardinality: "one" };
        };
    };
    actionTypes: {
        createPost: {
            parameters: CreatePostParameters;
            returnType: void;
        };
    };
    functions: {
        searchPosts: {
            parameters: SearchPostsParameters;
            returnType: SearchPostsReturn;
        };
    };
};
