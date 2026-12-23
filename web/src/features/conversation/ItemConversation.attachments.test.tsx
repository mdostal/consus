import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { ItemConversation } from "./ItemConversation";
import { namePastedFile, type MessageAttachment } from "./attachments";
import type { Thread } from "../threads/ThreadsPanel";

/** PANT-3298 (consus#231): paste, drop or pick a file in a conversation. */

const T0 = "2026-12-22T10:00:00.000Z";

function file(id: string, fileName: string, mimeType: string, size = 2048): MessageAttachment {
  return { id, fileName, mimeType, size, createdAt: T0, path: `/api/attachments/${id}` };
}

function thread(messages: Thread["messages"]): Thread {
  return { id: "t1", itemType: "general", itemId: "anything-else", anchor: null, state: "awaiting_agent", createdAt: T0, updatedAt: T0, messages };
}

function message(id: number, body: string, attachments: MessageAttachment[]): Thread["messages"][number] {
  return {
    id,
    threadId: "t1",
    role: "operator",
    author: "operator",
    body,
    proposalId: null,
    proposalUrl: null,
    proposal: null,
    delivery: { status: "delivered", error: null, target: "webhook", attemptedAt: T0 },
    attachments,
    createdAt: T0,
  };
}

interface Call {
  method: string;
  url: string;
  body?: unknown;
  form?: FormData;
}
type Handler = (call: Call) => { status: number; body: unknown } | Promise<{ status: number; body: unknown }>;

const DRAFT = "/api/drafts/general/anything-else";

describe("ItemConversation attachments (PANT-3298)", () => {
  let calls: Call[];
  let handler: Handler;
  let uploads: number;

  beforeEach(() => {
    vi.stubGlobal("EventSource", undefined);
    calls = [];
    uploads = 0;
    handler = ({ method, url, form }) => {
      if (url.startsWith("/api/threads?")) return { status: 200, body: [] };
      if (method === "GET" && url === DRAFT) return { status: 200, body: { body: "", files: [] } };
      if (method === "POST" && url === `${DRAFT}/attachments`) {
        uploads += 1;
        const f = form!.get("file") as File;
        return { status: 201, body: file(`f${uploads}.${f.name.split(".").pop()}`, f.name, f.type || "application/pdf", f.size) };
      }
      return { status: 404, body: {} };
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        const call: Call = { method, url };
        if (init?.body instanceof FormData) call.form = init.body;
        else if (init?.body) call.body = JSON.parse(String(init.body));
        calls.push(call);
        const out = await handler(call);
        return { ok: out.status >= 200 && out.status < 300, status: out.status, json: async () => out.body };
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function setup() {
    render(<ItemConversation itemType="general" itemId="anything-else" label="Message" />);
    await screen.findByText("No messages yet.");
  }

  const png = () => new File(["png-bytes"], "image.png", { type: "image/png" });

  it("uploads a pasted screenshot at once under a real name and shows a preview", async () => {
    await setup();
    fireEvent.paste(screen.getByLabelText("Message"), { clipboardData: { files: [png()] } });

    const list = await screen.findByRole("list", { name: "Files to send" });
    await waitFor(() => expect(within(list).getByRole("img")).toHaveAttribute("src", "/api/attachments/f1.png"));
    const upload = calls.find((c) => c.url === `${DRAFT}/attachments`)!;
    expect(upload.form!.get("actor")).toBe("operator");
    expect((upload.form!.get("file") as File).name).toMatch(/^pasted-\d{4}-\d\d-\d\dT.*\.png$/);
    // The pasted image did not turn into text.
    expect(screen.getByLabelText("Message")).toHaveValue("");
  });

  it("accepts a dropped file and a picked file", async () => {
    await setup();
    const conversation = screen.getByLabelText("Message").closest(".item-conversation")!;
    const pdf = new File(["%PDF"], "spec.pdf", { type: "application/pdf" });
    fireEvent.dragOver(conversation, { dataTransfer: { types: ["Files"], files: [] } });
    expect(conversation).toHaveClass("item-conversation--dragging");
    fireEvent.drop(conversation, { dataTransfer: { types: ["Files"], files: [pdf] } });
    expect(conversation).not.toHaveClass("item-conversation--dragging");

    const webp = new File(["w"], "diagram.webp", { type: "image/webp" });
    fireEvent.change(screen.getByLabelText("Choose files to attach"), { target: { files: [webp] } });

    const list = await screen.findByRole("list", { name: "Files to send" });
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(2));
    expect(within(list).getByText("spec.pdf")).toBeInTheDocument();
    await waitFor(() => expect(within(list).getByRole("img", { name: "diagram.webp" })).toBeInTheDocument());
    expect(calls.filter((c) => c.url === `${DRAFT}/attachments`)).toHaveLength(2);
  });

  it("restores waiting files with the draft and removes one before sending", async () => {
    handler = ({ method, url }) => {
      if (url.startsWith("/api/threads?")) return { status: 200, body: [] };
      if (method === "GET" && url === DRAFT)
        return { status: 200, body: { body: "see these", files: [file("a.png", "shot.png", "image/png"), file("b.pdf", "notes.pdf", "application/pdf")] } };
      if (method === "DELETE") return { status: 204, body: null };
      return { status: 404, body: {} };
    };
    render(<ItemConversation itemType="general" itemId="anything-else" label="Message" />);
    const list = await screen.findByRole("list", { name: "Files to send" });
    expect(within(list).getByRole("img", { name: "shot.png" })).toBeInTheDocument();
    expect(within(list).getByText("notes.pdf")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText("Message")).toHaveValue("see these"));

    fireEvent.click(screen.getByRole("button", { name: "Remove notes.pdf" }));
    await waitFor(() => expect(screen.queryByText("notes.pdf")).not.toBeInTheDocument());
    expect(calls.find((c) => c.method === "DELETE")!.url).toBe("/api/attachments/b.pdf");
  });

  it("sends files with no text, then shows images inline linking to the full-size file", async () => {
    const sent = message(1, "", [file("f1.png", "shot.png", "image/png"), file("f2.zip", "logs.zip", "application/zip", 5 * 1024 * 1024)]);
    const base = handler;
    handler = (call) => {
      if (call.method === "POST" && call.url === "/api/threads") return { status: 201, body: thread([sent]) };
      return base(call);
    };
    await setup();
    const send = screen.getByRole("button", { name: "Send" });
    expect(send).toBeDisabled();

    fireEvent.change(screen.getByLabelText("Choose files to attach"), {
      target: { files: [new File(["p"], "shot.png", { type: "image/png" }), new File(["z"], "logs.zip", { type: "application/zip" })] },
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    const messages = await screen.findByRole("list", { name: "Messages" });
    const post = calls.find((c) => c.method === "POST" && c.url === "/api/threads")!;
    expect(post.body).toMatchObject({ itemType: "general", itemId: "anything-else", body: "", attachmentIds: ["f1.png", "f2.zip"] });

    const img = within(messages).getByRole("img", { name: "shot.png" });
    expect(img).toHaveAttribute("src", "/api/attachments/f1.png");
    expect(img.closest("a")).toHaveAttribute("href", "/api/attachments/f1.png");
    expect(img.closest("a")).toHaveAttribute("target", "_blank");
    const zip = within(messages).getByRole("link", { name: "logs.zip" });
    expect(zip).toHaveAttribute("href", "/api/attachments/f2.zip");
    expect(within(messages).getByText("5.0 MB")).toBeInTheDocument();
    // Sent files leave the compose box.
    expect(screen.queryByRole("list", { name: "Files to send" })).not.toBeInTheDocument();
  });

  it("waits for uploads before sending, and keeps text and files when the send fails", async () => {
    let finishUpload: (v: { status: number; body: unknown }) => void = () => {};
    const base = handler;
    handler = (call) => {
      if (call.method === "POST" && call.url === `${DRAFT}/attachments`)
        return new Promise((resolve) => (finishUpload = resolve));
      if (call.method === "POST" && call.url === "/api/threads") return { status: 500, body: { error: "boom" } };
      if (call.method === "PUT") return { status: 200, body: {} };
      return base(call);
    };
    await setup();
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "look" } });
    fireEvent.paste(screen.getByLabelText("Message"), { clipboardData: { files: [png()] } });
    expect(await screen.findByRole("button", { name: "Uploading…" })).toBeDisabled();

    finishUpload({ status: 201, body: file("f9.png", "pasted.png", "image/png") });
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(await screen.findByText(/Not sent: boom\. Your text and files are kept\./)).toBeInTheDocument();
    expect(screen.getByLabelText("Message")).toHaveValue("look");
    expect(within(screen.getByRole("list", { name: "Files to send" })).getByText("pasted.png")).toBeInTheDocument();
  });

  it("says when an upload is refused and lets the file be dismissed", async () => {
    const base = handler;
    handler = (call) => {
      if (call.method === "POST" && call.url === `${DRAFT}/attachments`) return { status: 400, body: { error: "File type not allowed" } };
      return base(call);
    };
    await setup();
    fireEvent.change(screen.getByLabelText("Choose files to attach"), {
      target: { files: [new File(["x"], "run.exe", { type: "application/octet-stream" })] },
    });
    expect(await screen.findByText("Not uploaded: File type not allowed")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Remove run.exe" }));
    expect(screen.queryByText("run.exe")).not.toBeInTheDocument();
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });
});

describe("namePastedFile", () => {
  it("names generic pasted images by time and keeps real names", () => {
    const now = new Date("2026-12-22T10:11:12.345Z");
    expect(namePastedFile(new File(["x"], "image.png", { type: "image/png" }), now).name).toBe("pasted-2026-12-22T10-11-12-345Z.png");
    expect(namePastedFile(new File(["x"], "", { type: "image/jpeg" }), now).name).toBe("pasted-2026-12-22T10-11-12-345Z.jpg");
    const real = new File(["x"], "Screenshot 2026-12-22.webp", { type: "image/webp" });
    expect(namePastedFile(real, now)).toBe(real);
  });
});
