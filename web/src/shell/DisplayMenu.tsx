import { useEffect, useId, useRef, useState } from "react";
import { ClientSwitcher } from "../features/clients/ClientSwitcher";
import { useClientScope } from "../features/clients/ClientScope";
import { ThemeSkinPicker } from "../theme/ThemeSkinPicker";
import { Icon } from "./icons";

/**
 * One "View" button for the three preferences that used to sit in the masthead as bare selects:
 * client scope, theme and skin. The panel stays mounted (just hidden) so its controls keep their
 * labels for assistive tech and tests; Escape and an outside click close it and return focus.
 */
export function DisplayMenu() {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const { client } = useClientScope();

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        button.current?.focus();
      }
    };
    const onDown = (e: MouseEvent | TouchEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("touchstart", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("touchstart", onDown);
    };
  }, [open]);

  return (
    <div className="display-menu" ref={root}>
      <button
        ref={button}
        type="button"
        className="display-menu__button"
        aria-label={client ? `View settings (${client})` : "View settings"}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="view" size={18} />
        <span className="display-menu__label">{client ?? "View"}</span>
      </button>
      <div id={panelId} className="display-menu__panel" role="group" aria-label="View settings" hidden={!open}>
        <ClientSwitcher />
        <ThemeSkinPicker />
      </div>
    </div>
  );
}
