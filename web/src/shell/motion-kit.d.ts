// Types for the dostal-tools motion kit copy next to this file (motion-kit.js). Only what the app uses.
export function themeWipe(
  apply: () => void,
  options?: { from?: Event | Element | { x: number; y: number }; duration?: number; easing?: string },
): Promise<void>;
