import { test, expect, type APIRequestContext, type Page } from "@playwright/test";

/**
 * PANT-3299 (consus#232): recording a voice message on an item, with
 * Chromium's fake microphone (a steady beep). Covers stray clicks while
 * recording, a dropped connection, and a tab closed mid-recording. The e2e
 * server sets CONSUS_RECORDING_CUT_SHORT_MS=8000. All data is fictional.
 */
test.use({
  launchOptions: {
    args: [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
      "--disable-gpu",
    ],
  },
  permissions: ["microphone"],
});
test.skip(({ browserName }) => browserName !== "chromium", "the fake microphone flags are Chromium's");
test.describe.configure({ timeout: 90_000 });

interface Message {
  id: number;
  body: string;
  delivery: { status: string } | null;
  recording: { state: string; sent: boolean; parts: number; bytes: number; cutShort: boolean } | null;
}

async function seed(request: APIRequestContext, title: string): Promise<string> {
  const id = `e2e-rec-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const res = await request.post("/api/decisions", {
    data: {
      id,
      title,
      source_repo: "demo",
      decision_payload: {
        version: "dostal:proposal/v1",
        title,
        context: "A fictional item to record a voice message on.",
        then: "Nothing real happens.",
      },
    },
  });
  expect(res.status()).toBe(201);
  return id;
}

async function recordings(request: APIRequestContext, itemId: string): Promise<Message[]> {
  const res = await request.get(`/api/threads?itemType=decision&itemId=${encodeURIComponent(itemId)}`);
  const threads = (await res.json()) as Array<{ messages: Message[] }>;
  return threads.flatMap((t) => t.messages).filter((m) => m.recording);
}

function bar(page: Page) {
  return page.getByRole("region", { name: "Recording" });
}

function savedSeconds(text: string | null): number {
  const m = /Saved up to (\d+):(\d\d)/.exec(text ?? "");
  return m ? Number(m[1]) * 60 + Number(m[2]) : -1;
}

test("stray clicks, typing and filtering do not touch a recording, and a dropped connection loses nothing", async ({ page, request }) => {
  const first = await seed(request, "Pick a fictional meeting room");
  const second = await seed(request, "Pick a fictional lunch place");

  await page.goto(`/?selected=${first}`);
  await page.getByRole("region", { name: "Conversation", exact: true }).getByRole("button", { name: "Record" }).click();
  await expect(bar(page)).toContainText("Recording about Pick a fictional meeting room");
  await expect(bar(page).getByRole("button", { name: "Stop and send" })).toBeVisible();

  // The message exists from the first click, before any sound is saved.
  await expect.poll(async () => (await recordings(request, first)).length).toBe(1);
  const [started] = await recordings(request, first);
  expect(started.recording).toMatchObject({ state: "recording", sent: false });
  expect(started.delivery).toBeNull();

  // Stray input everywhere else: double-clicks, typing, the list filter,
  // opening another item. None of it stops or changes the recording.
  await page.getByRole("heading", { name: "Pick a fictional meeting room" }).dblclick();
  await page.getByLabel("Message about this decision").fill("typing while it records");
  await page.locator("body").dblclick({ position: { x: 5, y: 5 } });
  const filter = page.getByLabel("Show only what still needs an answer");
  await filter.click();
  await filter.click();
  await page.getByRole("option", { name: /Pick a fictional lunch place/ }).click();
  await expect(page.getByRole("heading", { name: "Pick a fictional lunch place" })).toBeVisible();
  await page.keyboard.type("more stray keys");
  await expect(bar(page)).toContainText("Recording about Pick a fictional meeting room");
  // Another item can't start a second recording.
  await expect(
    page.getByRole("region", { name: "Conversation", exact: true }).getByRole("button", { name: "Recording elsewhere" }),
  ).toBeDisabled();

  // Sound reaches the server part by part, about every 5 s.
  await expect.poll(async () => savedSeconds(await bar(page).textContent()), { timeout: 15_000 }).toBeGreaterThanOrEqual(4);
  expect((await recordings(request, first))[0].recording!.parts).toBeGreaterThanOrEqual(1);

  // The connection drops: the bar says so and keeps retrying.
  await page.route("**/api/recordings/*/parts/*", (route) => route.abort("internetdisconnected"));
  await expect(bar(page)).toContainText("Not saving right now", { timeout: 15_000 });
  await expect(bar(page)).toContainText("Keep this page open, it is retrying");
  const duringOutage = (await recordings(request, first))[0].recording!.parts;
  await page.waitForTimeout(6_000); // at least one more part piles up offline

  // It comes back: the queued parts go up in order, and nothing is lost.
  await page.unroute("**/api/recordings/*/parts/*");
  await expect(bar(page)).not.toContainText("Not saving right now", { timeout: 15_000 });
  await expect.poll(async () => (await recordings(request, first))[0].recording!.parts, { timeout: 15_000 }).toBeGreaterThan(duringOutage + 1);

  await bar(page).getByRole("button", { name: "Stop and send" }).click();
  await expect(bar(page)).toBeHidden({ timeout: 20_000 });

  const [sent] = await recordings(request, first);
  expect(sent.recording).toMatchObject({ state: "done", sent: true, cutShort: false });
  expect(sent.recording!.parts).toBeGreaterThanOrEqual(3);
  const audio = await request.get(`/api/recordings/${sent.id}/audio`);
  expect(audio.status()).toBe(200);
  expect((await audio.body()).length).toBe(sent.recording!.bytes);

  // The second item never got a recording, and the first one plays in its conversation.
  expect(await recordings(request, second)).toHaveLength(0);
  await page.getByRole("option", { name: /Pick a fictional meeting room/ }).click();
  const conversation = page.getByRole("region", { name: "Conversation", exact: true });
  await expect(conversation.getByText(/^Voice message, \d+:\d\d$/)).toBeVisible();
  await expect(conversation.locator("audio")).toHaveCount(1);
});

test("a tab closed while recording keeps what was saved; the message plays and says it was cut short", async ({ browser, request }) => {
  const id = await seed(request, "Pick a fictional parking spot");

  const context = await browser.newContext({ permissions: ["microphone"] });
  const page = await context.newPage();
  await page.goto(`/?selected=${id}`);
  await page.getByRole("region", { name: "Conversation", exact: true }).getByRole("button", { name: "Record" }).click();
  await expect(bar(page)).toContainText("Recording about Pick a fictional parking spot");
  await expect.poll(async () => savedSeconds(await bar(page).textContent()), { timeout: 15_000 }).toBeGreaterThanOrEqual(4);
  const savedParts = (await recordings(request, id))[0].recording!.parts;
  expect(savedParts).toBeGreaterThanOrEqual(1);
  await context.close(); // the tab is gone mid-recording, no Stop and send

  const later = await browser.newContext({ permissions: ["microphone"] });
  try {
    const reopened = await later.newPage();
    // After CONSUS_RECORDING_CUT_SHORT_MS without a new part it reads as cut short.
    await expect
      .poll(async () => (await recordings(request, id))[0].recording!.state, { timeout: 20_000, intervals: [1000] })
      .toBe("cut_short");
    await reopened.goto(`/?selected=${id}`);
    const conversation = reopened.getByRole("region", { name: "Conversation", exact: true });
    await expect(conversation.getByText("Cut short. Everything up to then is saved.")).toBeVisible();
    expect((await recordings(request, id))[0].recording!.parts).toBe(savedParts);

    // It plays.
    const audio = conversation.locator("audio");
    await expect(audio).toHaveCount(1);
    await audio.evaluate((el: HTMLAudioElement) => el.play());
    await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.currentTime), { timeout: 10_000 }).toBeGreaterThan(0.5);
    await audio.evaluate((el: HTMLAudioElement) => el.pause());

    // What was saved can still be sent.
    await conversation.getByRole("button", { name: "Send what was saved" }).click();
    await expect(conversation.getByRole("button", { name: "Send what was saved" })).toBeHidden();
    expect((await recordings(request, id))[0].recording).toMatchObject({ sent: true, cutShort: true, parts: savedParts });
  } finally {
    await later.close();
  }
});
