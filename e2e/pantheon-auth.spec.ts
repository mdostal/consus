import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { CORE_PORT, OPERATOR_TOKEN } from "./ports";

/**
 * Consus's own web UI under the Pantheon configuration (the "pantheon" project in
 * playwright.config.ts: PANTHEON_OPERATOR_TOKEN set, every relay to a stand-in
 * core-api). The operator routes need the operator token; the UI asks for it
 * once and then answers, records verdicts, decides, closes and relays through a
 * signed session cookie. All data is fictional.
 */

const AS_OPERATOR = { "X-Pantheon-Operator-Token": OPERATOR_TOKEN };
const CORE = `http://127.0.0.1:${CORE_PORT}`;
const SESSION_COOKIE = "consus_operator_session";

interface Hit {
  method: string;
  path: string;
  operatorToken: string | null;
  body: Record<string, unknown> | null;
}

async function coreHits(request: APIRequestContext): Promise<Hit[]> {
  return (await (await request.get(`${CORE}/__hits`)).json()) as Hit[];
}

function decisionPayload(title: string) {
  return {
    version: "dostal:decision-request/v1",
    title,
    context: "A fictional choice for the e2e check.",
    options: [
      { id: "A", title: "Aurora", tradeoffs: "Bright, common." },
      { id: "B", title: "Basalt", tradeoffs: "Sturdy, plain." },
    ],
    recommended: "A",
  };
}

/** Files a decision the way an agent harness would, with the operator token (POST /api/decisions is an operator route). */
async function seedDecision(request: APIRequestContext, id: string, title: string): Promise<void> {
  const res = await request.post("/api/decisions", {
    data: { id, title, source_repo: "demo", decision_payload: decisionPayload(title) },
    headers: AS_OPERATOR,
  });
  expect(res.status(), await res.text()).toBe(201);
}

/** What core-api pushes in: a question ticket (an open route). */
async function seedQuestionTicket(request: APIRequestContext, ticket: string, text: string): Promise<string> {
  const res = await request.post("/api/questions/import", {
    data: { ticket_id: ticket, questions: [{ qid: "q1", text, kind: "free-text" }] },
  });
  expect(res.status(), await res.text()).toBe(201);
  return ((await res.json()) as { survey_id: string }).survey_id;
}

/** fetch from inside the signed-in page, through the app's own fetch wrapper (it adds the CSRF header). */
async function pageFetch(page: Page, url: string, body: unknown): Promise<{ status: number; json: unknown }> {
  return page.evaluate(
    async ([u, b]) => {
      const res = await fetch(u as string, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
      return { status: res.status, json: await res.json().catch(() => null) };
    },
    [url, body] as const,
  );
}

test("signed out: reading works, the operator routes refuse, nothing is relayed", async ({ page, request }) => {
  const id = `e2e-read-${Date.now()}`;
  await seedDecision(request, id, "Pick a fictional mascot");

  expect(await (await request.get("/api/session")).json()).toEqual({ required: true, signedIn: false, expiresAt: null });
  // An agent on the network, without the token: refused, with or without the CSRF header.
  for (const headers of [{}, { "X-Consus-CSRF": "1" }]) {
    const res = await request.post(`/api/decisions/${id}/verdict`, { data: { verdict: { kind: "accepted" } }, headers });
    expect(res.status()).toBe(401);
  }

  await page.goto(`/?selected=${id}`);
  await expect(page.getByRole("heading", { name: "Pick a fictional mascot" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  // Filing it relayed needs-context (it has no material); the refused verdicts relayed nothing.
  const relayed = (await coreHits(request)).filter((h) => h.body?.decisionId === id).map((h) => h.body?.type);
  expect(relayed).toEqual(["consus.decision.needs_context"]);
});

test("the web UI signs in once, then answers, records a verdict, decides, closes and relays", async ({ page, request, context }) => {
  const stamp = Date.now();
  const verdictId = `e2e-verdict-${stamp}`;
  const decideId = `e2e-decide-${stamp}`;
  const closeId = `e2e-close-${stamp}`;
  const ticket = `FICT-${stamp}`;
  await seedDecision(request, verdictId, "Pick a fictional launch name");
  await seedDecision(request, decideId, "Adopt the fictional style guide");
  await seedDecision(request, closeId, "Retire the fictional beta banner");
  const surveyId = await seedQuestionTicket(request, ticket, "What should the fictional newsletter be called?");

  // Verdict: the first click is refused (401), the UI asks for the token, and the click then goes through.
  await page.goto(`/?selected=${verdictId}`);
  await expect(page.getByRole("heading", { name: "Pick a fictional launch name" })).toBeVisible();
  await page.getByRole("button", { name: "Choose Basalt" }).click();
  const dialog = page.getByRole("dialog", { name: "Sign in as the operator" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Operator token").fill("not-the-operator-token");
  await dialog.getByRole("button", { name: "Sign in" }).click();
  await expect(dialog.getByRole("alert")).toContainText("That token was refused");
  await dialog.getByLabel("Operator token").fill(OPERATOR_TOKEN);
  await dialog.getByRole("button", { name: "Sign in" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("status").filter({ hasText: "Recorded: Chose option B" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Signed in as the operator/ })).toBeVisible();

  // The session is an HttpOnly, SameSite=Strict cookie that never holds the token.
  const cookie = (await context.cookies()).find((c) => c.name === SESSION_COOKIE);
  expect(cookie).toMatchObject({ httpOnly: true, sameSite: "Strict", path: "/" });
  expect(cookie?.value).not.toContain(OPERATOR_TOKEN);

  // ...and the verdict was relayed to core-api.
  await expect
    .poll(async () => (await coreHits(request)).find((h) => h.body?.type === "consus.decision.decided" && h.body?.decisionId === verdictId))
    .toMatchObject({ path: "/api/feed/events/webhook", operatorToken: OPERATOR_TOKEN });

  // Relay: a thread message to an agent goes out to core-api.
  // The conversation sits inline on the decision (PANT-3297), no fold to open.
  await page.getByLabel("Message about this decision").fill("Is Basalt free to use as a fictional product name?");
  await page.getByRole("region", { name: "Conversation" }).getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Is Basalt free to use as a fictional product name?").first()).toBeVisible();
  await expect
    .poll(async () => (await coreHits(request)).some((h) => h.path === "/api/consus/threads/events" && JSON.stringify(h.body).includes("Is Basalt free")))
    .toBe(true);

  // Answer: the imported question, in its survey. No second sign-in.
  await page.goto(`/?survey=${surveyId}`);
  // Fill only once the survey itself is up, not a decision shown before it (PANT-3327).
  await expect(page.getByRole("progressbar", { name: "Survey progress" })).toBeVisible();
  await page.getByLabel("What should the fictional newsletter be called?", { exact: true }).fill("The Quarterly Lantern");
  await page.getByRole("button", { name: "Submit" }).click();
  await expect(page.getByText(/Recorded/).first()).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect
    .poll(async () => (await coreHits(request)).map((h) => h.body?.type).filter((t) => typeof t === "string" && t.startsWith("consus.question")))
    .toEqual(expect.arrayContaining(["consus.question.answered", "consus.questions.submitted"]));
  const answered = (await coreHits(request)).find((h) => h.body?.type === "consus.question.answered" && h.body?.ticketId === ticket);
  expect(answered?.body).toMatchObject({ qid: "q1", answer: "The Quarterly Lantern", actor: "operator" });

  // Decide and close: the UI has no button for these (agents and core-api call them), so they go through
  // the signed-in page's own fetch, which is the same session and CSRF path every UI action uses.
  const decided = await pageFetch(page, `/api/items/${decideId}/decide`, { actor: "operator", newStatus: "accepted" });
  expect(decided.status).toBe(200);
  expect(decided.json).toMatchObject({ item: { id: decideId, status: "accepted" } });
  const closed = await pageFetch(page, `/api/items/${closeId}/close`, { actor: "operator", reason: "superseded by the fictional plan" });
  expect(closed.status).toBe(200);
  expect(closed.json).toMatchObject({ kind: "item", closed_item_ids: [closeId] });

  // The cookie alone, without the CSRF header the app adds, is refused (a cross-site form, or a replay).
  const replay = await page.request.post(`/api/items/${closeId}/close`, { data: { actor: "operator", reason: "again" } });
  expect(replay.status()).toBe(403);

  // Sign out: the cookie is cleared and the operator routes refuse again.
  await page.getByRole("button", { name: /^Signed in as the operator/ }).click();
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  expect((await context.cookies()).find((c) => c.name === SESSION_COOKIE)).toBeUndefined();
  const afterSignOut = await page.request.post(`/api/items/${decideId}/decide`, {
    data: { actor: "operator", newStatus: "accepted" },
    headers: { "X-Consus-CSRF": "1" },
  });
  expect(afterSignOut.status()).toBe(401);
});
