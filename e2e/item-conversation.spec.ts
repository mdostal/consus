import { test, expect } from "@playwright/test";

/**
 * PANT-3297 (consus#230): a proposal-style decision is answered by keyboard at 390 px, its inline
 * conversation sends with Ctrl+Enter, and unsent text comes back after a reload. All data is fictional.
 */
test.use({ viewport: { width: 390, height: 844 } });

test("a proposal is answered and talked about by keyboard at 390 px, and a draft survives a reload", async ({ page, request }) => {
  const id = `e2e-proposal-${Date.now()}`;
  const seeded = await request.post("/api/decisions", {
    data: {
      id,
      title: "Rename the fictional newsletter",
      source_repo: "demo",
      decision_payload: {
        version: "dostal:proposal/v1",
        title: "Rename the fictional newsletter",
        context: "The current name is hard to search for.",
        then: "The agent renames it to The Quarterly Lantern in the fictional docs only.",
      },
    },
  });
  expect(seeded.status()).toBe(201);

  await page.goto(`/?selected=${id}`);
  await expect(page.getByRole("heading", { name: "Rename the fictional newsletter" })).toBeVisible();
  await expect(page.getByText("The agent renames it to The Quarterly Lantern in the fictional docs only.")).toBeVisible();

  // Nothing scrolls sideways at 390 px. Polled: Firefox can still be laid out at its default 1280 px width
  // for a moment after the first paint.
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

  // Keyboard: Space picks Agree, an arrow key moves to Disagree, then to Talk about it.
  const agree = page.getByRole("radio", { name: /^Agree/ });
  await agree.focus();
  await page.keyboard.press("Space");
  await expect(page.getByText("Answer saved. You can change it until the agent acts on it.")).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("radio", { name: /^Disagree/ })).toBeChecked();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("radio", { name: /^Talk about it/ })).toBeChecked();
  await expect(page.getByText("You want to talk about it. The item stays open; write below.")).toBeVisible();
  const answer = await (await request.get(`/api/decisions/${encodeURIComponent(id)}/answer`)).json();
  expect(answer).toMatchObject({ choice: "talk", locked: false });

  // Talk about it moves focus to the conversation; Ctrl+Enter sends.
  const box = page.getByLabel("Message about this decision");
  await expect(box).toBeFocused();
  await page.keyboard.type("Could we keep the old name as a subtitle?");
  await page.keyboard.press("Control+Enter");
  const conversation = page.getByRole("region", { name: "Conversation", exact: true });
  await expect(conversation.getByText("Could we keep the old name as a subtitle?")).toBeVisible();
  await expect(box).toHaveValue("");

  // Unsent text is saved on the server and comes back after a reload.
  await box.fill("A half-written follow-up");
  await expect(conversation.getByText("Draft saved")).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Message about this decision")).toHaveValue("A half-written follow-up");

  // The standing "Anything else" conversation is there too.
  await expect(page.getByLabel("Message: anything else")).toBeVisible();
});

/**
 * PANT-3298 (consus#231): a pasted screenshot and a picked file wait in the compose box, come back
 * after a reload, and are sent with the message; the image then shows inline and opens full size.
 */
test("a pasted screenshot and a picked file survive a reload and show in the sent message", async ({ page, request }) => {
  // A 1x1 PNG, made up for the test.
  const PNG_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  // The "anything else" thread is shared by every browser project on the one e2e server, so this
  // run's message gets its own text and the checks below look only at it.
  const body = `Here is what I see (${test.info().project.name} ${Date.now()})`;
  await page.goto("/");
  const box = page.getByLabel("Message: anything else");
  await expect(box).toBeVisible();
  const conversation = page.locator(".item-conversation", { has: box });

  // Paste: the browser hands the image over as a file on the paste event.
  await box.focus();
  await box.evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], "image.png", { type: "image/png" }));
    const paste = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
    // Firefox copies clipboardData for an untrusted event and drops the files, so hand it the DataTransfer as-is.
    Object.defineProperty(paste, "clipboardData", { value: dt });
    el.dispatchEvent(paste);
  }, PNG_BASE64);
  // Picker: a PDF.
  await conversation.getByLabel("Choose files to attach").setInputFiles({
    name: "fictional-notes.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.4\n%fictional\n"),
  });

  const waiting = conversation.getByRole("list", { name: "Files to send" });
  await expect(waiting.getByRole("listitem")).toHaveCount(2);
  await expect(waiting.getByText("fictional-notes.pdf")).toBeVisible();
  await expect(waiting.getByText(/^pasted-.*\.png$/)).toBeVisible();
  await box.fill(body);
  await expect(conversation.getByText("Draft saved")).toBeVisible();

  // Closing the tab keeps text and files.
  await page.reload();
  const box2 = page.getByLabel("Message: anything else");
  const conversation2 = page.locator(".item-conversation", { has: box2 });
  await expect(box2).toHaveValue(body);
  await expect(conversation2.getByRole("list", { name: "Files to send" }).getByRole("listitem")).toHaveCount(2);

  await conversation2.getByRole("button", { name: "Send" }).click();
  const message = conversation2.getByRole("list", { name: "Messages" }).getByRole("listitem").filter({ hasText: body });
  await expect(message).toHaveCount(1);
  await expect(conversation2.getByRole("list", { name: "Files to send" })).toHaveCount(0);

  // The image is inline, really loaded, and links to the full-size file.
  const img = message.getByRole("img", { name: /^pasted-.*\.png$/ });
  await expect(img).toBeVisible();
  expect(await img.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(1);
  const href = await img.locator("xpath=ancestor::a[1]").getAttribute("href");
  expect(href).toMatch(/^\/api\/attachments\//);
  const full = await request.get(href!);
  expect(full.headers()["content-type"]).toBe("image/png");
  expect(full.headers()["content-disposition"]).toMatch(/^inline/);
  await expect(message.getByRole("link", { name: "fictional-notes.pdf" })).toBeVisible();

  // An agent reading the thread gets an absolute URL per file.
  const threads = (await (await request.get("/api/threads?itemType=general&itemId=anything-else")).json()) as Array<{
    messages: Array<{ body: string; attachments: Array<{ url: string }> }>;
  }>;
  const sent = threads.flatMap((t) => t.messages).find((m) => m.body === body)!;
  expect(sent.attachments.map((a) => a.url)).toEqual([expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/api\/attachments\//), expect.stringMatching(/^http:\/\//)]);
});
