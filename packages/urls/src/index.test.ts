import { expect, it } from "vite-plus/test";
import { Pathnames, Urls } from "./index.js";

it("exposes Urls and Pathnames as namespaces, as Streamline imports them", () => {
    expect(
        Urls.extend("https://example.com/forms", {
            pathname: Pathnames.join("a", "b"),
            searchParams: { token: "t" },
        }).toString()
    ).toBe("https://example.com/forms/a/b?token=t");
});
