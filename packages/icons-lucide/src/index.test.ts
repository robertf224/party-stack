import { describe, expect, it } from "vite-plus/test";
import { getLucideIconName, getLucideSvg, loadLucideIcon } from "./index.js";

describe("Lucide icon adapter", () => {
    it("maps universal concepts to typed Lucide names", () => {
        expect(getLucideIconName("airplane")).toBe("plane");
        expect(getLucideIconName("ticket")).toBe("ticket");
        expect(getLucideIconName("navigation")).toBe("navigation");
        expect(getLucideIconName("triangle")).toBe("triangle");
        expect(getLucideIconName("notification")).toBe("bell-dot");
        expect(getLucideIconName("tools")).toBe("wrench");
    });

    it("loads raw icon data and builds SVG without React", async () => {
        const icon = await loadLucideIcon("ticket");
        expect(icon.name).toBe("ticket");

        const svg = await getLucideSvg("ticket");
        expect(svg).toContain("<svg");
        expect(svg).toContain('stroke="currentColor"');
    });
});
