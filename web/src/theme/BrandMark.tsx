import { useId } from "react";

/**
 * The Consus mark: an open C (the granary door left ajar) around a gold grain whose crease forks
 * like a decision. Same geometry as .pHive/brand/logo/mark.svg, the shipped logo
 * (.pHive/brand/logo-explorations/*\/selected.yaml has the reasoning).
 *
 * The strokes read live tokens instead of the file's fixed hexes, so the mark stays legible in
 * every skin and both themes (the fixed indigo has 1.4:1 against Granary's dark background).
 * `--consus-grain` only exists in Granary; the other skins fall back to their own accent.
 * The crease is cut out with a mask, so it shows whatever sits behind the mark.
 */
export function BrandMark({ size = 24, className }: { size?: number; className?: string }) {
  const maskId = useId();
  return (
    <svg viewBox="0 0 128 128" width={size} height={size} role="img" aria-label="Consus" className={className}>
      <defs>
        <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="128" height="128">
          <rect width="128" height="128" fill="#fff" />
          <path
            d="M63 91V71M63 71L54 52M63 71L72 52"
            fill="none"
            stroke="#000"
            strokeWidth="3.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </mask>
      </defs>
      <path d="M99 32.5A48 48 0 1 0 99 95.5" fill="none" stroke="var(--consus-accent)" strokeWidth="15" />
      <path
        d="M63 31C83 44 84 76 63 98C42 76 43 44 63 31Z"
        fill="var(--consus-grain, var(--consus-accent))"
        mask={`url(#${maskId})`}
      />
    </svg>
  );
}

/** The masthead and onboarding glyph. One mark for every skin: the skins restyle the app, not the brand. */
export function MastheadMark({ size, className }: { size?: number; className?: string }) {
  return <BrandMark size={size} className={className} />;
}
