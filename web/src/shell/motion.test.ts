import { afterEach, describe, expect, it, vi } from "vitest";
import { crossfade, prefersReducedMotion } from "./motion";

function mockReduced(matches: boolean) {
  window.matchMedia = vi.fn().mockReturnValue({ matches }) as unknown as typeof window.matchMedia;
}

describe("motion helpers", () => {
  afterEach(() => {
    delete (document as unknown as { startViewTransition?: unknown }).startViewTransition;
  });

  it("reads the reduced-motion preference", () => {
    mockReduced(true);
    expect(prefersReducedMotion()).toBe(true);
    mockReduced(false);
    expect(prefersReducedMotion()).toBe(false);
  });

  it("runs the update directly when View Transitions are unavailable", () => {
    mockReduced(false);
    const update = vi.fn();
    crossfade(update);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("wraps the update in a view transition when supported", () => {
    mockReduced(false);
    const start = vi.fn((fn: () => void) => fn());
    (document as unknown as { startViewTransition: unknown }).startViewTransition = start;
    const update = vi.fn();
    crossfade(update);
    expect(start).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("skips the transition with reduced motion but still applies the change", () => {
    mockReduced(true);
    const start = vi.fn();
    (document as unknown as { startViewTransition: unknown }).startViewTransition = start;
    const update = vi.fn();
    crossfade(update);
    expect(start).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
  });
});
