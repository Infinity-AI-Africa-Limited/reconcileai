import { describe, expect, it } from "vitest";

describe("when the public UI preview flag is read where nothing defined it", () => {
  it("should be off rather than throw", async () => {
    // Vitest defines no __PUBLIC_UI_PREVIEW__ and sets DEV. Importing the flag
    // is what App, Home and main.tsx do, so a throw here fails every test that
    // renders them.
    expect(import.meta.env.DEV).toBe(true);
    const { isPublicUiPreview } = await import("./publicUiPreview");
    expect(isPublicUiPreview).toBe(false);
  });
});
