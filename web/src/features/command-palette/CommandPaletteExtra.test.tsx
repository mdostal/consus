import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { CommandPalette } from "./CommandPalette";

describe("CommandPalette extra actions", () => {
  it("lists app-level actions even when no diagram is mounted, and runs one on click", () => {
    const run = vi.fn();
    render(<CommandPalette extraActions={[{ id: "go:kb", label: "Go to KB", run }, { id: "go:docs", label: "Go to Docs", run: vi.fn() }]} />);
    fireEvent.keyDown(window, { key: "k", metaKey: true });

    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Go to KB", "Go to Docs"]);
    fireEvent.change(screen.getByTestId("command-palette-input"), { target: { value: "kb" } });
    fireEvent.click(screen.getByRole("option", { name: /go to kb/i }));
    expect(run).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("command-palette")).toBeNull();
  });
});
