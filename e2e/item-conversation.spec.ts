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

  // Nothing scrolls sideways at 390 px.
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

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
