import { test, expect } from "@playwright/test";

/**
 * A standalone install (no Pantheon): nothing to sign in to, and a verdict from the web UI is
 * recorded straight away, as before the operator-token guard. All data is fictional.
 */
test("standalone: no sign-in, and a verdict from the UI is recorded directly", async ({ page, request, context }) => {
  expect(await (await request.get("/api/session")).json()).toEqual({ required: false, signedIn: true, expiresAt: null });

  const id = `e2e-standalone-${Date.now()}`;
  const seeded = await request.post("/api/decisions", {
    data: {
      id,
      title: "Pick a fictional office plant",
      source_repo: "demo",
      decision_payload: {
        version: "dostal:decision-request/v1",
        title: "Pick a fictional office plant",
        context: "",
        options: [
          { id: "A", title: "Fern", tradeoffs: "" },
          { id: "B", title: "Cactus", tradeoffs: "" },
        ],
        recommended: "A",
      },
    },
  });
  expect(seeded.status()).toBe(201);

  await page.goto(`/?selected=${id}`);
  await expect(page.getByRole("heading", { name: "Pick a fictional office plant" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Accept", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Recorded: Accepted the recommended option" })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect((await context.cookies()).find((c) => c.name === "consus_operator_session")).toBeUndefined();
});
