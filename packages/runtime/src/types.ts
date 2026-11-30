import type { BrowserAuthenticationError } from "./BrowserAuthenticationError.js";
import type { ResourceCapacity } from "./capacity.js";
import type { Geolocation } from "./Geolocation.js";
import type { RuntimeError } from "./Runtime.js";
import type { OntologyStorageError } from "@party-stack/ontology-storage";
import type { BlobBytesService } from "@party-stack/ontology-storage/blobs";
import type { EncryptionError, EncryptionKeyringService } from "@party-stack/ontology-storage/encrypted";
import type { TablesService } from "@party-stack/ontology-storage/tables";
import type { Effect, Scope, Stream } from "effect";

/** Whether something can be reached now: one network link as the platform reports it, or a
 * source reached over one or more links. */
export interface NetworkConnectivity {
    readonly online: Effect.Effect<boolean>;
    /** Includes the current state; intermediate transitions may be coalesced. */
    readonly changes: Stream.Stream<boolean>;
}

/**
 * The networks this device reaches sources over, by name. Web and Expo runtimes report
 * `"internet"`; a platform that can reach a hub over Bluetooth, or peers over a mesh, adds its
 * own. A backend names the links it is reached over (`OntologyBackendService.links`); a source on
 * the same device names none, and is never offline.
 */
export type NetworkLinks = Readonly<Record<string, NetworkConnectivity>>;

export type BrowserAuthenticationPresentation = "popup" | "redirect";

export interface BrowserAuthenticationSession {
    open(authorizationUrl: string): Effect.Effect<{ callbackUrl: string }, BrowserAuthenticationError>;
}

export interface BrowserAuthentication {
    start(options: {
        redirectUrl: string;
        presentation?: BrowserAuthenticationPresentation;
    }): Effect.Effect<BrowserAuthenticationSession, BrowserAuthenticationError, Scope.Scope>;
}

/** Platform-acquired capabilities; Runtime.make assembles the RuntimeService. */
export interface RuntimeOptions {
    readonly capacity?: ResourceCapacity;
    blobBytes: BlobBytesService;
    /** The networks the platform monitors. A link it does not report is treated as available. */
    links?: NetworkLinks;
    browserAuthentication?: BrowserAuthentication;
    /** Device location, where the platform provides it. */
    geolocation?: Geolocation;
    encryptionKeyring?: EncryptionKeyringService;
    /** Acquired by the platform layer in its scope, including explicit memory tables. */
    tables: TablesService;
    destroy?: Effect.Effect<void, RuntimeError>;
}

export type RuntimeAcquisitionError = RuntimeError | OntologyStorageError | EncryptionError;
