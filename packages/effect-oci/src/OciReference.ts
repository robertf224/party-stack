import { Effect, Result, Schema } from "effect";
import { OciError, Validation } from "./OciError.js";

/*
 * The grammar follows distribution/reference, which Docker, crane, ORAS and Helm all use:
 * `[registry/]repository[:tag][@digest]`, where the first component is a registry when it has a
 * `.` or `:` or is `localhost`, and a bare name like `node` means `docker.io/library/node`.
 */
const domainComponent = "(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])";
const domain = `(?:${domainComponent}(?:\\.${domainComponent})*|\\[[a-fA-F0-9:]+\\])(?::[0-9]+)?`;
const pathComponent = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
const tagPattern = /^[\w][\w.-]{0,127}$/;
const digestPattern = /^[A-Za-z][A-Za-z0-9]*(?:[-_+.][A-Za-z][A-Za-z0-9]*)*:[0-9a-fA-F]{32,}$/;
const domainPattern = new RegExp(`^${domain}$`);
const repositoryPattern = new RegExp(`^${pathComponent}(?:/${pathComponent})*$`);

/** Docker Hub's name in references. */
export const DOCKER_HUB = "docker.io";

/** A repository in a registry, optionally narrowed to a tag or digest. */
export class OciReference extends Schema.Class<OciReference>("@party-stack/effect-oci/OciReference")({
    /** The registry host, with its port if any, such as `ghcr.io` or `localhost:5000`. */
    registry: Schema.String,
    /** The repository path, such as `library/node` or `my-org/my-app`. */
    repository: Schema.String,
    tag: Schema.optional(Schema.String),
    /** A content digest such as `sha256:…`. When set, it identifies the manifest and `tag` is informational. */
    digest: Schema.optional(Schema.String),
}) {
    /** The tag or digest to request manifests by: the digest when set, else the tag, else `latest`. */
    get identifier(): string {
        return this.digest ?? this.tag ?? "latest";
    }

    /** The repository without tag or digest, as `registry/repository`. */
    get name(): string {
        return `${this.registry}/${this.repository}`;
    }

    override toString(): string {
        return `${this.name}${this.tag === undefined ? "" : `:${this.tag}`}${this.digest === undefined ? "" : `@${this.digest}`}`;
    }

    /** This repository at `tag`, without a digest. */
    withTag(tag: string): OciReference {
        return new OciReference({ registry: this.registry, repository: this.repository, tag });
    }

    /** This repository at `digest`, keeping the tag for display. */
    withDigest(digest: string): OciReference {
        return new OciReference({
            registry: this.registry,
            repository: this.repository,
            tag: this.tag,
            digest,
        });
    }

    /** Another repository in the same registry. */
    withRepository(repository: string): OciReference {
        return new OciReference({ registry: this.registry, repository });
    }
}

const invalid = (input: string, message: string) =>
    new OciError({ operation: "parseReference", target: input, reason: new Validation({ message }) });

/** Parse a reference such as `ghcr.io/org/app:1.0`, `node:24` or `localhost:5000/app@sha256:…`. */
export const parseResult = (input: string): Result.Result<OciReference, OciError> => {
    let rest = input;
    let digest: string | undefined;
    const at = rest.indexOf("@");
    if (at !== -1) {
        digest = rest.slice(at + 1);
        rest = rest.slice(0, at);
        if (!digestPattern.test(digest)) return Result.fail(invalid(input, `Invalid digest "${digest}".`));
    }
    let tag: string | undefined;
    const lastSlash = rest.lastIndexOf("/");
    const colon = rest.lastIndexOf(":");
    if (colon > lastSlash) {
        tag = rest.slice(colon + 1);
        rest = rest.slice(0, colon);
        if (!tagPattern.test(tag)) return Result.fail(invalid(input, `Invalid tag "${tag}".`));
    }
    const slash = rest.indexOf("/");
    const first = slash === -1 ? "" : rest.slice(0, slash);
    let registry: string;
    let repository: string;
    if (first !== "" && (first.includes(".") || first.includes(":") || first === "localhost")) {
        registry = first;
        repository = rest.slice(slash + 1);
        if (!domainPattern.test(registry))
            return Result.fail(invalid(input, `Invalid registry "${registry}".`));
    } else {
        registry = DOCKER_HUB;
        repository = slash === -1 ? `library/${rest}` : rest;
    }
    if (registry === "index.docker.io") registry = DOCKER_HUB;
    if (!repositoryPattern.test(repository))
        return Result.fail(
            invalid(
                input,
                `Invalid repository "${repository}". Repositories are lowercase, separated by "/".`
            )
        );
    return Result.succeed(new OciReference({ registry, repository, tag, digest }));
};

/** Parse a reference such as `ghcr.io/org/app:1.0`, `node:24` or `localhost:5000/app@sha256:…`. */
export const parse = (input: string): Effect.Effect<OciReference, OciError> =>
    Effect.fromResult(parseResult(input));
