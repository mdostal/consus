/** True when the person has asked the OS for less motion. */
export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

type ViewTransitionDoc = Document & { startViewTransition?: (update: () => void) => unknown };

/**
 * Runs a synchronous DOM change inside a View Transition, so the old and new look cross-fade
 * (theme and skin changes). Without the API, or with reduced motion, the change just happens.
 */
export function crossfade(update: () => void): void {
  const doc = document as ViewTransitionDoc;
  if (typeof doc.startViewTransition !== "function" || prefersReducedMotion()) {
    update();
    return;
  }
  doc.startViewTransition(update);
}
