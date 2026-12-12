import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchCompanionUri } from "./companionUriDispatch";

describe("dispatchCompanionUri", () => {
  afterEach(() => vi.restoreAllMocks());

  it("attempts a Sambee protocol dispatch once", () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);

    dispatchCompanionUri("sambee://open?server=https%3A%2F%2Fsambee.example.com&token=opaque");

    expect(click).toHaveBeenCalledOnce();
    expect((click.mock.instances[0] as HTMLAnchorElement).href).toBe("sambee://open?server=https%3A%2F%2Fsambee.example.com&token=opaque");
    expect(document.querySelector('a[href^="sambee:"]')).toBeNull();
  });

  it.each(["https://sambee.example.com", "sambee://other?token=opaque", "not a URI"])("rejects a non-Companion launch URI (%s)", (uri) => {
    expect(() => dispatchCompanionUri(uri)).toThrow("valid launch URI");
  });
});
