import type { Tab } from "./routes";

const PATHS: Record<Tab | "view" | "check" | "copy" | "close", string> = {
  inbox: "M3 13l2-7h14l2 7v5H3zM3 13h5l1 2h6l1-2h5",
  decisions: "M12 3v6M12 9l-6 5v7M12 9l6 5v7M4 21h4M16 21h4",
  projects: "M3 7h7l2 2h9v10H3z",
  kb: "M5 4h12a2 2 0 0 1 2 2v14H7a2 2 0 0 1-2-2zM5 18a2 2 0 0 1 2-2h12",
  docs: "M7 3h8l4 4v14H7zM15 3v4h4M10 12h6M10 16h6",
  events: "M4 6h16M4 12h10M4 18h6M18 14v6M15 17h6",
  view: "M4 7h10M18 7h2M4 17h2M10 17h10M14 4v6M6 14v6",
  check: "M5 12l4 4 10-10",
  copy: "M9 9h10v11H9zM5 15V4h10",
  close: "M6 6l12 12M18 6L6 18",
};

/** 24px outline icons, drawn with currentColor so they follow every skin and theme. */
export function Icon({ name, size = 20 }: { name: keyof typeof PATHS; size?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
