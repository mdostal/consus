import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { DisplayMenu } from "./DisplayMenu";

describe("DisplayMenu", () => {
  it("keeps the panel hidden until the View button opens it", () => {
    render(<DisplayMenu />);
    const button = screen.getByRole("button", { expanded: false });
    expect(screen.queryByRole("group", { name: "View settings" })).toBeNull();
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("group", { name: "View settings" })).toBeVisible();
  });

  it("closes on Escape and returns focus to the button", () => {
    render(<DisplayMenu />);
    const button = screen.getByRole("button", { expanded: false });
    fireEvent.click(button);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(button).toHaveFocus();
  });

  it("closes on an outside click", () => {
    render(<DisplayMenu />);
    const button = screen.getByRole("button", { expanded: false });
    fireEvent.click(button);
    fireEvent.mouseDown(document.body);
    expect(button).toHaveAttribute("aria-expanded", "false");
  });
});
