import { Effect, Exit, Scope, Stream } from "effect";
import type { AttachmentMetadata, AttachmentMetadataSelection, PartialAttachmentMetadata } from "./types.js";
import type { BackendError } from "@party-stack/ontology-backend";
import type { ReplicaAttachments } from "@party-stack/ontology-replica";
import type { AttachmentSlice, OntologyDefinition } from "@party-stack/ontology-spec";
import type { OntologyAttachmentCreateTarget } from "@party-stack/ontology-spec/utils";
import type * as v from "@party-stack/ontology-spec/values";
import type {
    ByteInput,
    ByteRange,
    ReadableByteInput,
    ByteSource,
} from "@party-stack/ontology-storage/blobs";

export interface OntologyReplicaEagerAttachmentCreation {
    attachment: v.attachment;
    isMaterialized?: Promise<void>;
}

interface OntologyReplicaAttachmentCreateOptions {
    /**
     * An opaque ID to use instead of generating one.
     */
    id?: string;
    target?: OntologyAttachmentCreateTarget;
    eager?: boolean;
}

type AttachmentOntologyDefinition = Pick<OntologyDefinition, "objectTypes" | "actionTypes"> &
    Partial<Pick<OntologyDefinition, "functions">>;

// A struct with a string id also matches the structural handle type. Only
// stop at a handle when it has the optional handle keys too.
type ExtractAttachment<Value, Seen = never> =
    Value extends v.attachment<infer Type>
        ? keyof v.attachment extends keyof Value
            ? v.attachment<Type>
            : NestedAttachments<Value, Seen>
        : NestedAttachments<Value, Seen>;

// Compare each ancestor exactly. A child can satisfy its parent's required
// fields without being a recursive reference to the parent.
type SeenBefore<Value, Seen> = Seen extends unknown
    ? (<T>() => T extends Value ? 1 : 2) extends <T>() => T extends Seen ? 1 : 2
        ? true
        : false
    : never;

type NestedAttachments<Value, Seen> =
    true extends SeenBefore<Value, Seen>
        ? never
        : Value extends ReadonlyArray<infer Element>
          ? ExtractAttachment<Element, Seen | Value>
          : Value extends Record<string, unknown>
            ? { [K in keyof Value]-?: ExtractAttachment<Value[K], Seen | Value> }[keyof Value]
            : never;

type AttachmentAtField<Fields, Name> = Name extends keyof Fields
    ? unknown extends Fields[Name]
        ? v.attachment
        : ExtractAttachment<Fields[Name]>
    : never;

type AttachmentAtTarget<Ontology extends AttachmentOntologyDefinition, Target> = Target extends {
    kind: "objectProperty";
    objectType: infer ObjectType extends keyof Ontology["objectTypes"];
    property: infer Property;
}
    ? AttachmentAtField<Ontology["objectTypes"][ObjectType]["properties"], Property>
    : Target extends {
            kind: "actionParameter";
            actionType: infer ActionType extends keyof Ontology["actionTypes"];
            parameter: infer Parameter;
        }
      ? AttachmentAtField<Ontology["actionTypes"][ActionType]["parameters"], Parameter>
      : Target extends {
              kind: "functionParameter";
              function: infer Name extends keyof NonNullable<Ontology["functions"]>;
              parameter: infer Parameter;
          }
        ? AttachmentAtField<NonNullable<Ontology["functions"]>[Name]["parameters"], Parameter>
        : v.attachment;

type OntologyReplicaAttachmentCreateResult<
    Ontology extends AttachmentOntologyDefinition,
    Options extends OntologyReplicaAttachmentCreateOptions | undefined,
> = {
    attachment: Options extends { target: infer Target }
        ? AttachmentAtTarget<Ontology, Target>
        : v.attachment;
} & (Options extends { eager: true } ? { isMaterialized?: Promise<void> } : { isMaterialized?: never });

export interface OntologyReplicaAttachments<
    Ontology extends AttachmentOntologyDefinition = AttachmentOntologyDefinition,
> {
    create: <const Options extends OntologyReplicaAttachmentCreateOptions | undefined = undefined>(
        input: ByteInput | ReadableByteInput,
        opts?: Options
    ) => Promise<OntologyReplicaAttachmentCreateResult<Ontology, Options>>;
    metadata: {
        <Type extends string>(
            attachment: v.attachment<Type>,
            options?: { readonly signal?: AbortSignal }
        ): Promise<AttachmentMetadata<Type>>;
        <Type extends string, const Selection extends AttachmentMetadataSelection<Type>>(
            attachment: v.attachment<Type>,
            options: { select: Selection; readonly signal?: AbortSignal }
        ): Promise<AttachmentMetadata<Type, Selection[number]>>;
    };
    blob: (
        attachment: v.attachment | AttachmentSlice,
        options?: { readonly signal?: AbortSignal }
    ) => Promise<Blob>;
    /** Consume or cancel the stream, or abort the signal, to release this read before the ontology closes. */
    open: (
        attachment: v.attachment | AttachmentSlice,
        options?: { readonly signal?: AbortSignal; readonly range?: ByteRange }
    ) => Promise<ByteSource>;
}

/** Typed Promise boundary. Validation, staging, upload and aliases are native Replica behavior. */
export function createOntologyReplicaAttachments<
    Ontology extends AttachmentOntologyDefinition = AttachmentOntologyDefinition,
>(options: {
    readonly attachments: ReplicaAttachments;
    readonly scope: Scope.Scope;
    readonly run: <A>(work: Effect.Effect<A, BackendError>, signal?: AbortSignal) => Promise<A>;
}): OntologyReplicaAttachments<Ontology> {
    const open: OntologyReplicaAttachments<Ontology>["open"] = (value, settings) =>
        options.run(
            Effect.gen(function* () {
                const readScope = yield* Scope.fork(options.scope);
                return yield* Scope.provide(
                    Effect.gen(function* () {
                        const signal = settings?.signal;
                        if (signal) {
                            yield* Effect.acquireRelease(
                                Effect.sync(() => {
                                    const abort = () => {
                                        Effect.runFork(Scope.close(readScope, Exit.void));
                                    };
                                    signal.addEventListener("abort", abort, { once: true });
                                    if (signal.aborted) abort();
                                    return () => signal.removeEventListener("abort", abort);
                                }),
                                (remove) => Effect.sync(remove)
                            );
                            if (signal.aborted) return yield* Effect.interrupt;
                        }
                        const acquired = yield* options.attachments.open(value, settings);
                        let consumed = false;
                        return {
                            ...acquired,
                            stream: Stream.suspend(() => {
                                if (consumed)
                                    return Stream.unwrap(
                                        Effect.tryPromise({
                                            try: (signal) =>
                                                open(value, {
                                                    range: settings?.range,
                                                    signal: settings?.signal
                                                        ? AbortSignal.any([signal, settings.signal])
                                                        : signal,
                                                }),
                                            catch: (cause) => cause,
                                        }).pipe(Effect.map((fresh) => fresh.stream))
                                    );
                                consumed = true;
                                return acquired.stream.pipe(
                                    Stream.ensuring(Scope.close(readScope, Exit.void))
                                );
                            }),
                        };
                    }),
                    readScope
                ).pipe(
                    Effect.onExit((exit) =>
                        Exit.isFailure(exit) ? Scope.close(readScope, exit) : Effect.void
                    )
                );
            }),
            settings?.signal
        );
    return {
        create: (async (input, settings) => {
            const created = await options.run(options.attachments.create(input, settings));
            const isMaterialized = created.isMaterialized ? options.run(created.isMaterialized) : undefined;
            void isMaterialized?.catch(() => undefined);
            return { attachment: created.attachment, ...(isMaterialized ? { isMaterialized } : {}) };
        }) as OntologyReplicaAttachments<Ontology>["create"],
        open,
        blob: (value, settings) => options.run(options.attachments.blob(value), settings?.signal),
        metadata: ((
            value: v.attachment,
            settings?: {
                select?: readonly (keyof PartialAttachmentMetadata)[];
                readonly signal?: AbortSignal;
            }
        ) =>
            options.run(
                options.attachments.metadata(
                    value,
                    settings?.select ? { select: settings.select } : undefined
                ),
                settings?.signal
            )) as OntologyReplicaAttachments<Ontology>["metadata"],
    };
}
