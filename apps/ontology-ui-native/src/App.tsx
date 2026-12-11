import { workerClient } from "@party-stack/expo-runtime/worker";
/**
 * The tracker on iOS and Android. Like the web app, it only opens the scenario and hands its
 * LiveOntology views to the host, here with the React Native catalog. The documents are the
 * same objects the web app renders.
 *
 * In a development build the scenario's replicas run on their own Hermes runtime
 * (`@party-stack/expo-worker`), as Streamline mobile's do; this thread holds child views that send
 * them their live queries and receive results. Expo Go, or
 * `EXPO_PUBLIC_SCENARIO_INLINE=1`, runs it on the JavaScript thread instead.
 */
import { ExpoWorker, supportsExpoWorker } from "@party-stack/expo-worker";
import { createOntologyClient } from "@party-stack/ontology";
import { CLOCK, trackerApp, trackerOntologies, trackerScenario } from "@party-stack/ontology-ui-demo";
import { OntologyUiApp } from "@party-stack/ontology-ui-react";
import { nativeCatalog } from "@party-stack/ontology-ui-react/native";
import { swiftUICatalog } from "@party-stack/ontology-ui-react/swiftui";
import { openScenario, openScenarioViews } from "@party-stack/ontology-ui/scenario";
import { useEffect, useState } from "react";
import { ActivityIndicator, Platform, Text, View } from "react-native";
import type { LiveOntology } from "@party-stack/ontology";

interface World {
    readonly ontologies: Readonly<Record<string, LiveOntology>>;
    readonly now: () => string;
    readonly cleanup: () => Promise<void>;
}
const inline = process.env.EXPO_PUBLIC_SCENARIO_INLINE === "1" || !supportsExpoWorker();

async function openWorld(): Promise<World> {
    if (inline) return openScenario(trackerScenario());
    const client = await createOntologyClient(
        workerClient(
            () =>
                new ExpoWorker(new URL("./scenario.worker.ts", import.meta.url), {
                    name: "scenario",
                    configuration: { seed: 7 },
                    startupTimeoutMs: 120_000,
                })
        )
    );
    const ontologies = await openScenarioViews(trackerOntologies, client);
    return {
        ontologies,
        now: () => CLOCK,
        cleanup: async () => {
            await Promise.all(Object.values(ontologies).map((view) => view.cleanup()));
            await client.cleanup();
        },
    };
}

/** Logs the longest stall of this JavaScript thread every two seconds, to compare the modes. */
function watchStalls() {
    let last = Date.now();
    let worst = 0;
    const tick = setInterval(() => {
        const now = Date.now();
        worst = Math.max(worst, now - last - 16);
        last = now;
    }, 16);
    const report = setInterval(() => {
        if (worst > 50)
            console.log(`[stall] ${inline ? "inline" : "worker"}: JS thread blocked up to ${worst}ms`);
        worst = 0;
    }, 2000);
    return () => (clearInterval(tick), clearInterval(report));
}

/** SwiftUI on iOS (Liquid Glass tabs, native navigation); React Native views elsewhere. */
const catalog = Platform.OS === "ios" ? swiftUICatalog : nativeCatalog;

export function App() {
    const [world, setWorld] = useState<World>();
    const [error, setError] = useState<string>();
    useEffect(() => (__DEV__ ? watchStalls() : undefined), []);
    useEffect(() => {
        let opened: World | undefined;
        const started = Date.now();
        openWorld().then(
            (value) => {
                console.log(`[open] ${inline ? "inline" : "worker"}: ${Date.now() - started}ms`);
                setWorld((opened = value));
            },
            (cause: unknown) =>
                setError(cause instanceof Error ? `${cause.message}\n${cause.stack ?? ""}` : String(cause))
        );
        return () => void opened?.cleanup();
    }, []);
    if (!world)
        return (
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 24 }}>
                {error ? (
                    <Text selectable style={{ color: "#cc3340", fontSize: 12 }}>
                        {error}
                    </Text>
                ) : (
                    <ActivityIndicator />
                )}
                {error ? null : <Text style={{ color: "#6b6b76" }}>Opening the scenario…</Text>}
            </View>
        );
    return <OntologyUiApp app={trackerApp} catalog={catalog} ontologies={world.ontologies} now={world.now} />;
}
