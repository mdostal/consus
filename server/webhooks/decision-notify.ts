/**
 * Operator notification when a decision lands in the queue (PANT-2953,
 * mdostal/consus#143). Without it the Decisions queue is pull-only: an
 * operator finds out a decision needs them only by opening the web UI.
 *
 * One optional URL, CONSUS_DECISION_NOTIFY_WEBHOOK_URL, gets one JSON POST
 * per new decision (POST /api/decisions) and one per imported question
 * ticket (POST /api/questions/import, however many questions it carries).
 * The receiver is whatever the operator points it at: a Slack incoming
 * webhook (the body carries Slack's `text` field), ntfy, a home-grown
 * endpoint. Unset, nothing is sent.
 *
 * Kept apart from CONSUS_EVENTS_WEBHOOK_URL (./events.ts) on purpose: that
 * seam is machine-to-machine (Pantheon core-api maps each event onto its own
 * model, and its health feeds /health's `degraded`); this one is a heads-up
 * for a person. Fire-and-forget, one attempt, never a timer: a failed POST is
 * logged and never delays or fails the request that created the decision.
 *
 * Any auth headers come from the registered OutboundHeaderProvider
 * (./outbound-headers.ts), which only adds them for its own receiver's origin.
 */

import { outboundHeaders, type OutboundHeaderProvider } from "./outbound-headers.js";

/** A single decision was created and is waiting on the operator. */
export interface DecisionCreatedNotification {
  type: "consus.decision.created";
  version: 1;
  decisionId: string;
  title: string;
  sourceRepo: string | null;
  surveyId: string | null;
  /** Opens this decision in the Consus web UI. */
  url: string;
  /** Human-readable one-liner; Slack incoming webhooks post this field. */
  text: string;
}

/** A question ticket was imported: several decisions, one survey, one notification. */
export interface QuestionsImportedNotification {
  type: "consus.questions.imported";
  version: 1;
  ticketId: string;
  identifier: string | null;
  surveyId: string;
  decisionIds: string[];
  /** Opens the survey (all of the ticket's questions) in the Consus web UI. */
  url: string;
  text: string;
}

export type DecisionNotification = DecisionCreatedNotification | QuestionsImportedNotification;

export interface DecisionNotifyOptions {
  webhookUrl: string;
  /** Base URL of the Consus web UI (CONSUS_PUBLIC_URL, else the request's own host). */
  baseUrl: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  /** Overrides the registered provider — test seam. */
  headers?: OutboundHeaderProvider;
}

/** CONSUS_DECISION_NOTIFY_WEBHOOK_URL, trimmed; undefined when unset or empty. Throws on a malformed URL. */
export function decisionNotifyUrlFromEnv(env: { CONSUS_DECISION_NOTIFY_WEBHOOK_URL?: string }): string | undefined {
  const url = env.CONSUS_DECISION_NOTIFY_WEBHOOK_URL?.trim();
  if (!url) return undefined;
  if (!URL.canParse(url)) throw new Error(`CONSUS_DECISION_NOTIFY_WEBHOOK_URL is not a valid URL: ${url}`);
  return url;
}

/** The URL a route falls back to when none was injected. Read per call so tests can clear it. */
export function envDecisionNotifyUrl(): string | undefined {
  return process.env.CONSUS_DECISION_NOTIFY_WEBHOOK_URL?.trim() || undefined;
}

/** The web UI link for a query string on the Decisions view ("/" — web/src/shell/routes.ts). */
function link(baseUrl: string, param: "selected" | "survey", id: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/?${param}=${encodeURIComponent(id)}`;
}

export function decisionCreatedNotification(
  item: { id: string; title: string; sourceRepo: string | null; surveyId: string | null },
  baseUrl: string,
): DecisionCreatedNotification {
  const url = link(baseUrl, "selected", item.id);
  const from = item.sourceRepo ? ` (${item.sourceRepo})` : "";
  return {
    type: "consus.decision.created",
    version: 1,
    decisionId: item.id,
    title: item.title,
    sourceRepo: item.sourceRepo,
    surveyId: item.surveyId,
    url,
    text: `Consus: a decision needs you${from}: ${item.title}\n${url}`,
  };
}

export function questionsImportedNotification(
  ticket: { ticketId: string; identifier: string | null; surveyId: string; decisionIds: string[] },
  baseUrl: string,
): QuestionsImportedNotification {
  const url = link(baseUrl, "survey", ticket.surveyId);
  const n = ticket.decisionIds.length;
  return {
    type: "consus.questions.imported",
    version: 1,
    ticketId: ticket.ticketId,
    identifier: ticket.identifier,
    surveyId: ticket.surveyId,
    decisionIds: ticket.decisionIds,
    url,
    text: `Consus: ${n} question${n === 1 ? "" : "s"} from ${ticket.identifier ?? ticket.ticketId} need${n === 1 ? "s" : ""} you\n${url}`,
  };
}

/** POSTs one notification. Never throws: a non-2xx, timeout or network error comes back as `{ ok: false }`. */
export async function postDecisionNotification(
  body: DecisionNotification,
  { webhookUrl, fetch: doFetch = globalThis.fetch, timeoutMs = 10_000, headers }: Omit<DecisionNotifyOptions, "baseUrl">,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const extra = await outboundHeaders(webhookUrl, headers);
  try {
    const res = await doFetch(webhookUrl, {
      method: "POST",
      headers: { ...extra, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return { ok: false, error: `HTTP ${res.status}${text ? `: ${text.slice(0, 500)}` : ""}` };
    }
    return { ok: true };
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      return { ok: false, error: `webhook did not respond: ${webhookUrl}` };
    }
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Fire-and-forget: starts the POST, logs a failure, returns the promise only so tests can await it. */
export function notifyDecision(
  body: DecisionNotification,
  opts: Omit<DecisionNotifyOptions, "baseUrl">,
): Promise<void> {
  return postDecisionNotification(body, opts).then((sent) => {
    if (!sent.ok) console.error(`[decision-notify] ${body.type} delivery failed`, sent.error);
  });
}
