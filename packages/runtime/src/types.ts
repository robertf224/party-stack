import type { Alarm } from "./Alarm.js";
import type { BrowserAuthenticationError } from "./BrowserAuthenticationError.js";
import type { ResourceCapacity } from "./capacity.js";
import type { Geolocation } from "./Geolocation.js";
import type { RuntimeError } from "./Runtime.js";
import type { SchedulerService } from "./scheduling.js";
import type { OntologyStorageError } from "@party-stack/ontology-storage";
import type { BlobBytesService } from "@party-stack/ontology-storage/blobs";
import type { EncryptionError, EncryptionKeyringService } from "@party-stack/ontology-storage/encrypted";
import type { TablesService } from "@party-stack/ontology-storage/tables";
import type { Effect, Scope, Stream } from "effect";

/** Whether something can be reached now, such as a source over the networks it is on. */
export interface NetworkConnectivity {
    readonly online: Effect.Effect<boolean>;
    /** Includes the current state; intermediate transitions may be coalesced. */
    readonly changes: Stream.Stream<boolean>;
}

export type NetworkLinkKind = "wifi" | "cellular" | "ethernet" | "bluetooth" | "other" | "unknown";
/**
 * One way the device connects (Wi-Fi, cellular, ...), as the platform reports it, and the networks
 * it reaches. Web and Expo runtimes report their connection as reaching `"internet"`; a deployment
 * on a private network says which network its links reach instead.
 */
export interface NetworkLink {
    readonly kind: NetworkLinkKind;
    readonly available: boolean;
    /** Networks reachable over this link, such as `"internet"`. */
    readonly networks: readonly string[];
    /** Charged by usage or capped, such as cellular or a phone hotspot. Unset when unknown. */
    readonly metered?: boolean;
    /** The user turned on data saving for this link (Low Data Mode, Data Saver, Save-Data).
     * Unset when unknown. */
    readonly prefersReducedData?: boolean;
}
/** The device's links. A backend names the networks it is on (`OntologyBackendService.networks`);
 * its replica syncs while a link reaching one of them is available. */
export interface NetworkLinks {
    /** The links now, read from the platform. */
    readonly current: Effect.Effect<readonly NetworkLink[]>;
    /** Includes the current links first; intermediate transitions may be coalesced. */
    readonly changes: Stream.Stream<readonly NetworkLink[]>;
}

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
    /** The links the platform monitors. A network no link reaches is treated as available. */
    links?: NetworkLinks;
    browserAuthentication?: BrowserAuthentication;
    /** Device location, where the platform provides it. */
    geolocation?: Geolocation;
    encryptionKeyring?: EncryptionKeyringService;
    /** Acquired by the platform layer in its scope, including explicit memory tables. */
    tables: TablesService;
    destroy?: Effect.Effect<void, RuntimeError>;
    /** Supply a native slot for the table scheduler, or a scheduler owned by the platform. */
    scheduling?: Alarm | SchedulerService;
}

export type RuntimeAcquisitionError = RuntimeError | OntologyStorageError | EncryptionError;
