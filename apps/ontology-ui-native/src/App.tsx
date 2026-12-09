/**
 * The tracker on iOS and Android. Like the web app, it only opens the scenario and hands its
 * LiveOntology views to the host, here with the React Native catalog. The documents are the
 * same objects the web app renders.
 */
import { trackerApp, trackerScenario } from "@party-stack/ontology-ui-demo";
import { OntologyUiApp } from "@party-stack/ontology-ui-react";
import { nativeCatalog } from "@party-stack/ontology-ui-react/native";
import { swiftUICatalog } from "@party-stack/ontology-ui-react/swiftui";
import { openScenario } from "@party-stack/ontology-ui/scenario";
import { useEffect, useState } from "react";
import { ActivityIndicator, Platform, Text, View } from "react-native";
import type { OpenScenario } from "@party-stack/ontology-ui/scenario";

/** SwiftUI on iOS (Liquid Glass tabs, native navigation); React Native views elsewhere. */
const catalog = Platform.OS === "ios" ? swiftUICatalog : nativeCatalog;

export function App() {
    const [world, setWorld] = useState<OpenScenario>();
    const [error, setError] = useState<string>();
    useEffect(() => {
        let opened: OpenScenario | undefined;
        openScenario(trackerScenario()).then(
            (value) => setWorld((opened = value)),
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
