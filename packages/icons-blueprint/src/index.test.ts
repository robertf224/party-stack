import { describe, expect, it } from "vite-plus/test";
import { fromBlueprintIconName, getBlueprintIconName, toBlueprintIconName } from "./index.js";

describe("Blueprint icon adapter", () => {
    it("maps universal concepts to typed Blueprint names", () => {
        expect(getBlueprintIconName("airplane")).toBe("airplane");
        expect(getBlueprintIconName("add")).toBe("plus");
    });

    it.each([
        ["globe", "globe"],
        ["earth", "globe"],
        ["globe-network", "globe"],
        ["geolocation", "navigation"],
        ["navigation-arrow", "navigation"],
        ["symbol-triangle-up", "triangle"],
        ["symbol-circle", "circle"],
        ["location-pin", "location"],
        ["arrow-ccw-clock", "history"],
        ["shield-badge", "award"],
        ["user", "person"],
        ["user-circle", "person"],
        ["users", "people"],
        ["building", "building"],
        ["house", "home"],
        ["file", "document"],
        ["waveform", "activity"],
    ])("round-trips %s through the %s concept", (source, concept) => {
        const icon = fromBlueprintIconName(source);
        expect(icon?.name).toBe(concept);
        expect(toBlueprintIconName(icon!)).toBe(source);
    });

    it("keeps explicit provider gaps unsupported", () => {
        expect(getBlueprintIconName("ticket")).toBeUndefined();
    });

    it("rejects provider icons without a unique canonical mapping", () => {
        expect(fromBlueprintIconName("future-blueprint-icon")).toBeUndefined();
        expect(fromBlueprintIconName("notifications")).toBeUndefined();
    });

    it("maps known source names to universal concepts", () => {
        const icon = fromBlueprintIconName("issue");
        expect(icon).toBeDefined();
        if (!icon) {
            throw new Error("Expected issue to have a canonical mapping.");
        }
        expect(icon.name).toBe("alert");
        expect(toBlueprintIconName(icon)).toBe("issue");
    });
});
