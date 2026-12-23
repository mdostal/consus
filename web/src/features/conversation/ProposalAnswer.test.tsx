import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { ProposalAnswer, type ItemAnswer } from "./ProposalAnswer";

const NONE: ItemAnswer = {
  itemId: "p-1",
  choice: null,
  actor: null,
  answeredAt: null,
  actedAt: null,
  actedBy: null,
  actedNote: null,
  locked: false,
};

function json(status: number, body: unknown) {
  return Promise.resolve({ ok: status >= 200 && status < 300, status, json: async () => body });
}

describe("ProposalAnswer (PANT-3297)", () => {
  let calls: Array<{ method: string; url: string; body?: unknown }>;

  function stub(initial: ItemAnswer, put: (body: { choice: string }) => { status: number; body: unknown }) {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ method, url, body });
        if (method === "GET") return json(200, initial);
        const out = put(body);
        return json(out.status, out.body);
      }),
    );
  }

  beforeEach(() => {
    calls = [];
  });
  afterEach(() => vi.unstubAllGlobals());

  it("shows what Agree approves, and the three answers as radios", async () => {
    stub(NONE, () => ({ status: 200, body: NONE }));
    render(<ProposalAnswer itemId="p-1" then="Move the launch to 3 March." />);
    expect(screen.getByText("If you agree")).toBeInTheDocument();
    expect(screen.getByText("Move the launch to 3 March.")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("radio", { name: /Agree/ })).toBeEnabled());
    expect(screen.getByRole("radio", { name: /Disagree/ })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /Talk about it/ })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Your answer" })).toBeInTheDocument();
  });

  it("saves the answer through PUT /answer (not a verdict) and can change it", async () => {
    const onChanged = vi.fn();
    stub(NONE, (b) => ({ status: 200, body: { ...NONE, choice: b.choice, answeredAt: "now" } }));
    render(<ProposalAnswer itemId="p-1" then="x" onChanged={onChanged} />);
    await waitFor(() => expect(screen.getByRole("radio", { name: /^Agree/ })).toBeEnabled());
    fireEvent.click(screen.getByRole("radio", { name: /^Agree/ }));
    await waitFor(() => expect(screen.getByRole("radio", { name: /^Agree/ })).toBeChecked());
    expect(calls.find((c) => c.method === "PUT")).toMatchObject({ url: "/api/decisions/p-1/answer", body: { choice: "agree" } });
    expect(calls.some((c) => c.url.includes("/verdict"))).toBe(false);
    fireEvent.click(screen.getByRole("radio", { name: /^Disagree/ }));
    await waitFor(() => expect(screen.getByRole("radio", { name: /^Disagree/ })).toBeChecked());
    expect(onChanged).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("status")).toHaveTextContent("You can change it until the agent acts on it");
  });

  it("Talk about it keeps the item open and moves to the conversation", async () => {
    const onTalk = vi.fn();
    stub(NONE, (b) => ({ status: 200, body: { ...NONE, choice: b.choice } }));
    render(<ProposalAnswer itemId="p-1" then="x" onTalk={onTalk} />);
    await waitFor(() => expect(screen.getByRole("radio", { name: /Talk about it/ })).toBeEnabled());
    fireEvent.click(screen.getByRole("radio", { name: /Talk about it/ }));
    await waitFor(() => expect(onTalk).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("status")).toHaveTextContent("The item stays open");
  });

  it("is locked once the agent acted on the answer", async () => {
    stub({ ...NONE, choice: "agree", actedAt: "t", actedBy: "agent", actedNote: "Moved the launch", locked: true }, () => ({
      status: 200,
      body: NONE,
    }));
    render(<ProposalAnswer itemId="p-1" then="x" />);
    await screen.findByText(/The agent acted on this: Moved the launch\. The answer is locked\./);
    expect(screen.getByRole("radio", { name: /^Agree/ })).toBeChecked();
    expect(screen.getByRole("radio", { name: /^Disagree/ })).toBeDisabled();
  });

  it("explains a 409 when the agent acted in the meantime", async () => {
    const lockedAnswer = { ...NONE, choice: "agree" as const, actedAt: "t", locked: true };
    stub({ ...NONE, choice: "agree" }, () => ({ status: 409, body: { error: "locked", answer: lockedAnswer } }));
    render(<ProposalAnswer itemId="p-1" then="x" />);
    await waitFor(() => expect(screen.getByRole("radio", { name: /^Agree/ })).toBeChecked());
    fireEvent.click(screen.getByRole("radio", { name: /^Disagree/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("already acted on this answer");
    expect(screen.getByRole("radio", { name: /^Agree/ })).toBeChecked();
  });

  it("says the answer was not saved on a failure", async () => {
    stub(NONE, () => ({ status: 500, body: { error: "boom" } }));
    render(<ProposalAnswer itemId="p-1" then="x" />);
    await waitFor(() => expect(screen.getByRole("radio", { name: /^Agree/ })).toBeEnabled());
    fireEvent.click(screen.getByRole("radio", { name: /^Agree/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Answer not saved: boom.");
    expect(screen.getByRole("radio", { name: /^Agree/ })).not.toBeChecked();
  });
});

describe("ProposalAnswer on a done item (PANT-3301)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("asks nothing and shows what the agent did", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => json(200, { ...NONE, choice: "agree", locked: true })),
    );
    render(
      <ProposalAnswer
        itemId="p-1"
        then="Move the launch to 3 March."
        done={{ outcome: "Moved the launch to 3 March.", at: "2026-12-22T10:00:00.000Z", by: "pantheon:auriga" }}
      />,
    );
    expect(screen.getByText("Move the launch to 3 March.")).toBeInTheDocument();
    expect(screen.getByText("Moved the launch to 3 March.")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(/Done.*pantheon:auriga/);
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(await screen.findByText("You answered: Agree")).toBeInTheDocument();
  });
});
