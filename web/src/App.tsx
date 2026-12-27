import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { marked } from "marked";
import { AnswerControl } from "./features/decisions/answer-shapes/AnswerControl";
import { CommentsPanel } from "./features/comments/CommentsPanel";
import { AgentThreadsSection } from "./features/threads/ThreadsPanel";
import { ItemConversation, type ItemConversationHandle } from "./features/conversation/ItemConversation";
import { RecordingBar } from "./features/recording/RecordingBar";
import { DoneNote, ProposalAnswer, type AnswerChoice } from "./features/conversation/ProposalAnswer";
import { needsAnswer } from "./features/conversation/needsAnswer";
import { docSectionAnchors, diagramNodeAnchors } from "./features/threads/anchors";
import { GlobalView, type KbEntrySummary } from "./features/projects/GlobalView";
import { ProjectView } from "./features/projects/ProjectView";
import { BranchPicker } from "./features/projects/BranchPicker";
import { AddProjectForm } from "./features/projects/AddProjectForm";
import { DocDiffCheck } from "./features/docs/DocDiffCheck";
import { DiagramView, type DiagramEpic } from "./features/projects/DiagramView";
import { ArchitectureDiagramView } from "./features/projects/ArchitectureDiagramView";
import { DiagramPendingCount } from "./features/projects/DiagramChangeset";
import { AuditPanel, type AuditTrailEntry } from "./features/audit/AuditPanel";
import { BacklogBrowser, type BacklogEntry, type KbCollection } from "./features/kb/BacklogBrowser";
import { FeatureBrowser, type Feature, type FeatureDoc } from "./features/docs/FeatureBrowser";
import { FeatureDetailView } from "./features/docs/FeatureDetailView";
import { DocSearch, type DocSearchResult } from "./features/docs/DocSearch";
import { DocRenderer } from "./features/docs/DocRenderer";
import { FullPageDocViewer } from "./features/docs/FullPageDocViewer";
import { useDocProposal } from "./features/docs/useDocProposal";
import { MmdDiagramView } from "./features/diagrams/MmdDiagramView";
import { NewDocForm, type NewDocCreated, type NewDocKind } from "./features/diagrams/NewDocForm";
import { EventsList, type EventRow, type EventStatus } from "./features/events/EventsList";
import { EventProposeComposer } from "./features/events/EventProposeComposer";
import type { AnyDecisionPayload, DecisionPayload, Verdict } from "./features/decisions/answer-shapes/types";
import { useSelectedDecisionId, useSelectedSurveyId } from "./features/decisions/useSelectedDecisionId";
import { ResearchSections } from "./features/decisions/ResearchSections";
import { DecisionListPane, type DecisionListItem, type SurveyListItem } from "./features/decisions/DecisionListPane";
import { SurveyView } from "./features/decisions/SurveyView";
import { AttachmentsPanel } from "./features/decisions/attachments/AttachmentsPanel";
import { ArtifactLinksPanel } from "./features/artifact-links/ArtifactLinksPanel";
import { SendOutPanel } from "./features/send-out/SendOutPanel";
import { NoContextWarning } from "./features/decisions/NoContextWarning";
import { useSkinPreference } from "./theme/useSkinPreference";
import { SkinBackdrop } from "./theme/skins/SkinBackdrop";
import { HarnessWindowDots } from "./theme/skins/HarnessWindowDots";
import { MastheadMark } from "./theme/BrandMark";
import { TABS, useTabRoute, pathForTab, type Tab } from "./shell/routes";
import { Icon } from "./shell/icons";
import { DisplayMenu } from "./shell/DisplayMenu";
import { OperatorSessionButton, OperatorSignInDialog } from "./shell/OperatorSignIn";
import { CommandPalette } from "./features/command-palette/CommandPalette";
import { HarnessConnectBanner } from "./features/harness-connect/HarnessConnectBanner";
import { ClientScopeProvider, useClientScope } from "./features/clients/ClientScope";
import { ProjectClientField } from "./features/clients/ProjectClientField";
import { InboxSection, type InboxEntry } from "./features/clients/InboxSection";
import "./theme/tokens.css";
import "./app.css";
import "./features/decisions/decisions-two-pane.css";
import "./shell/shell.css";
import "./shell/motion.css";
import "./shell/motion-kit.css";

/* ---------------------------------------------------------------- */
/* Types + shared helpers                                           */
/* ---------------------------------------------------------------- */

/** GET /api/docs's response shape — repo -> phase -> doc rows. Used only by
 *  the top-level onboarding gate below (checkOnboarding), which is untouched
 *  by s3's feature-grouped restructure; the per-project/global Docs surfaces
 *  now consume s2's GET /api/docs/features instead (see FeatureBrowser). */
interface GroupedDocs {
  [repo: string]: {
    [phase: string]: Array<{ epic: string | null; file_path: string; content_hash: string; last_scanned_at: string }>;
  };
}

/** GET /api/docs (and its ?project= scoped form) always includes an entry
 *  for every registered repo, even with zero docs indexed — e.g. `{consus:
 *  {}}`, never a bare `{}`. So "any docs at all" means every repo's grouped
 *  phase map is itself empty, not that the top-level object has no keys. */
function docsAreEmpty(grouped: GroupedDocs): boolean {
  return Object.values(grouped).every((byPhase) => Object.keys(byPhase).length === 0);
}

/** s3: GET /api/docs/features's shape once repo has been attached to each
 *  doc client-side (see ProjectDocs/DocsSection) — "empty" means no
 *  features and no overview docs at all.
 *
 * s3 (consus-phase29-brand-decision-review): `brand` is optional here so a
 * caller that hasn't loaded it yet (or a server response predating the
 * brand bucket) doesn't blow this up — treated as empty when absent. */
function featureDataIsEmpty(data: {
  features: Feature[];
  overview: FeatureDoc[];
  brand?: FeatureDoc[];
  diagrams?: FeatureDoc[];
}): boolean {
  return (
    data.features.length === 0 &&
    data.overview.length === 0 &&
    (data.brand?.length ?? 0) === 0 &&
    (data.diagrams?.length ?? 0) === 0
  );
}

/** The doc-browser payload both docs views hold, after `repo` is attached
 *  to every doc client-side. */
interface FeatureData {
  features: Feature[];
  overview: FeatureDoc[];
  brand: FeatureDoc[];
  diagrams: FeatureDoc[];
}

/** phase='brand' (s1's scan tagging, s3's reliable signal) is the one and
 *  only trigger for the new isolated-iframe viewer instead of DocRenderer's
 *  existing marked.parse path — every other phase (planning/epics/overview/
 *  design/null) keeps rendering through DocRenderer completely unchanged. */
function isFullPageDoc(phase: string | null | undefined): boolean {
  return phase === "brand";
}

/** A decision as returned by GET /api/decisions (payload parsed server-side).
 *  decision_payload is null for an item with no fenced decision-request
 *  block — not every item carries one. */
interface DecisionItem {
  id: string;
  type: string;
  title: string;
  status: string;
  source_repo: string | null;
  source_body?: string | null;
  decision_type?: string | null;
  triage_bucket?: string | null;
  decided_at: string | null;
  decision_payload: (AnyDecisionPayload & { previews?: Record<string, string> }) | null;
  /** Live attachments + artifact links (PANT-919); absent on older servers. */
  supporting_material_count?: number;
  /** When Consus sent its needs-context event (PANT-938); null if never. */
  needs_context_requested_at?: string | null;
  survey_id?: string | null;
  /** PANT-3297: the Agree / Disagree / Talk about it answer, if any. */
  answer_choice?: AnswerChoice | null;
  /** PANT-3301: where things stand, as the agent last wrote it. */
  situation?: string | null;
  situation_at?: string | null;
  /** PANT-3301: set when the agent marked the item done, with what happened. */
  outcome?: string | null;
  done_at?: string | null;
  done_by?: string | null;
  /** PANT-3683: changes with the decision's content and state; absent on older servers. */
  revision?: string;
}

/** PANT-3301: the agent's latest note on where an item stands. */
function SituationNote({ text, at }: { text: string; at: string | null | undefined }) {
  return (
    <div className="item-situation">
      <p className="item-situation__meta">Where it stands{at ? ` · updated ${new Date(at).toLocaleString()}` : ""}</p>
      <p className="item-situation__text">{text}</p>
    </div>
  );
}

function verdictLabel(v: Verdict): string {
  switch (v.kind) {
    case "accepted":
      return "Accepted the recommended option";
    case "option_chosen":
      return `Chose option ${v.optionId}`;
    case "mix":
      return `Mixed options ${v.optionIds.join(" + ")} — ${v.why}`;
    case "rejected_iteration_requested":
      return `Requested another round — ${v.commentary}`;
  }
}

/** PANT-3683: send the revision this view was rendered from, and say so
 *  outright when revising a decided item, so a verdict never silently
 *  replaces one recorded elsewhere (another tab, a call, an agent). */
async function postVerdict(
  itemId: string,
  verdict: Verdict,
  guard: { revision?: string; decided: boolean },
): Promise<void> {
  const res = await fetch(`/api/decisions/${encodeURIComponent(itemId)}/verdict`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      verdict,
      actor: "operator",
      ...(guard.revision ? { expected_revision: guard.revision } : {}),
      ...(guard.decided ? { replace: true } : {}),
    }),
  });
  if (res.status === 409) throw new Error("it was answered or changed elsewhere since this page loaded. Reload to see it");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

/* ---------------------------------------------------------------- */
/* Decision surface — the rich renderer (previews + context +       */
/* verdict + discussion). This is the CADEX admin-layout decision's */
/* home, restyled entirely in Consus's own warm theme.              */
/* ---------------------------------------------------------------- */

/** The tick that confirms a verdict: a ring settles, then the tick draws itself. */
function RecordedCheck() {
  return (
    <svg className="recorded-check" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
      <circle className="recorded-check__ring" cx="12" cy="12" r="10" fill="none" stroke="currentColor" strokeWidth="1.8" />
      <path className="recorded-check__tick" d="M7 12.5l3.2 3.2L17 9" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** A decision's secondary material, folded away so the question and the answer stay in view. */
/**
 * On a phone the list stacks above the detail; after a pick (or "Back to the list") bring the other pane into view.
 * Wide screens keep both panes on screen, so nothing moves there.
 */
function revealPane(selector: string): void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
  if (!window.matchMedia("(max-width: 860px)").matches) return;
  const behavior: ScrollBehavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
  window.setTimeout(() => {
    document.querySelector(selector)?.scrollIntoView?.({ behavior, block: "start" });
  }, 0);
}

function Fold({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <details className="dv__fold">
      <summary>
        <h3 className="dv__section-title">{title}</h3>
        {hint ? <span className="dv__fold-count">{hint}</span> : null}
      </summary>
      {children}
    </details>
  );
}

function DecisionView({ item, onDecided }: { item: DecisionItem; onDecided: () => void }) {
  const payload = item.decision_payload;
  const contextHtml = useMemo(
    () => marked.parse(payload?.context ?? "", { async: false }) as string,
    [payload?.context],
  );
  const [recorded, setRecorded] = useState<Verdict | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [auditEntries, setAuditEntries] = useState<AuditTrailEntry[]>([]);
  const conversationRef = useRef<ItemConversationHandle>(null);

  const loadAuditTrail = useCallback(async () => {
    try {
      const res = await fetch(`/api/items/${encodeURIComponent(item.id)}/audit-trail`);
      if (res.ok) setAuditEntries(await res.json());
    } catch {
      /* history is best-effort */
    }
  }, [item.id]);

  useEffect(() => {
    loadAuditTrail();
  }, [loadAuditTrail]);

  async function submitVerdict(verdict: Verdict) {
    setErr(null);
    try {
      await postVerdict(item.id, verdict, { revision: item.revision, decided: isDecided });
      setRecorded(verdict);
      loadAuditTrail();
      onDecided();
    } catch (e) {
      setErr(`Could not record decision: ${(e as Error).message}`);
    }
  }

  // Only dostal:decision-request/v1 payloads carry options/recommended —
  // every other payload type (feature-selection, edit-proposal, cba,
  // free-text, rating, ranking, concept-selection) does not. Narrow on
  // `version` before touching either field; see AnyDecisionPayload's doc
  // comment in types.ts for the crash this replaces.
  const isDecisionRequest = payload?.version === "dostal:decision-request/v1";
  // PANT-3297: a proposal is answered Agree / Disagree / Talk about it, not with a verdict.
  const proposal = payload?.version === "dostal:proposal/v1" ? payload : null;
  const recommendedTitle = isDecisionRequest
    ? payload.options.find((o) => o.id === payload.recommended)?.title
    : undefined;
  const isDecided = Boolean(item.decided_at);
  const done = item.done_at && item.outcome ? { outcome: item.outcome, at: item.done_at, by: item.done_by } : null;

  return (
    <article className={`dv ${isDecided ? "dv--decided" : ""}`}>
      <header className="dv__head">
        <div className="dv__pills">
          <span className={`dv__pill ${isDecided ? "dv__pill--done" : ""}`}>{item.status}</span>
          {item.source_repo ? <span className="dv__pill">{item.source_repo}</span> : null}
          {!payload && item.decision_type ? <span className="dv__pill">{item.decision_type}</span> : null}
          {!payload && item.triage_bucket ? <span className="dv__pill">{item.triage_bucket}</span> : null}
        </div>
        <h2>{item.title}</h2>
      </header>

      <NoContextWarning count={item.supporting_material_count} requestedAt={item.needs_context_requested_at} />

      {item.situation ? <SituationNote text={item.situation} at={item.situation_at} /> : null}

      {item.situation ? null : payload && payload.version === "dostal:free-text/v1" ? null : payload ? (
        <div className="dv__context" dangerouslySetInnerHTML={{ __html: contextHtml }} />
      ) : item.source_body ? (
        <p className="dv__context">{item.source_body}</p>
      ) : null}

      {payload ? <ResearchSections research={payload.research} /> : null}

      {isDecisionRequest && payload.previews ? (
        <section>
          <h3 className="dv__section-title">Previews — the {payload.options.length} directions</h3>
          <div className="dv__gallery">
            {payload.options.map((o) => {
              const url = payload.previews?.[o.id];
              const isRec = o.id === payload.recommended;
              return (
                <figure key={o.id} className={`pv ${isRec ? "pv--rec" : ""}`}>
                  <figcaption className="pv__cap">
                    <span className="pv__badge">{o.id}</span>
                    <span className="pv__title">{o.title}</span>
                    {isRec ? <span className="pv__rec">recommended</span> : null}
                  </figcaption>
                  {url ? (
                    <div className="pv__frame">
                      <iframe title={`Preview ${o.id}`} src={url} loading="lazy" />
                    </div>
                  ) : null}
                  <p className="pv__trade">{o.tradeoffs}</p>
                  {url ? (
                    <a className="pv__open" href={url} target="_blank" rel="noreferrer">
                      Open full wireframe ↗
                    </a>
                  ) : null}
                </figure>
              );
            })}
          </div>
        </section>
      ) : null}

      {proposal ? (
        <section>
          <h3 className="dv__section-title">Your answer</h3>
          <ProposalAnswer
            itemId={item.id}
            then={proposal.then}
            done={done}
            onTalk={() => conversationRef.current?.focus()}
            onChanged={() => {
              loadAuditTrail();
              onDecided();
            }}
          />
        </section>
      ) : done ? (
        <section>
          <h3 className="dv__section-title">Your decision</h3>
          <DoneNote outcome={done.outcome} at={done.at} by={done.by} />
        </section>
      ) : (
      <section>
        <h3 className="dv__section-title">Your decision</h3>
        {isDecided && !recorded ? (
          <p className="dv__decided-note">
            Decided {new Date(item.decided_at as string).toLocaleString()}. You can revise the call below — a new
            verdict re-records it.
          </p>
        ) : null}
        {payload && payload.version !== "dostal:proposal/v1" ? (
          <>
            <p className="dv__hint">
              {isDecisionRequest ? (
                <>
                  Recommended: <b>{payload.recommended}</b> — {recommendedTitle}. Click <b>Choose</b> under an
                  option to pick it, <b>Accept</b> to take the recommendation, <b>Mix</b> to combine, or{" "}
                  <b>Reject</b> to send it back with notes.
                </>
              ) : (
                "Answer below."
              )}
            </p>
            {recorded ? (
              <div className="dv__recorded" role="status"><RecordedCheck />Recorded: {verdictLabel(recorded)}</div>
            ) : (
              <AnswerControl payload={payload} onVerdict={submitVerdict} />
            )}
          </>
        ) : (
          <>
            <p className="dv__hint">
              No structured decision-request on this item. Accept to mark it reviewed, or write in the conversation below.
            </p>
            {recorded ? (
              <div className="dv__recorded" role="status"><RecordedCheck />Recorded: {verdictLabel(recorded)}</div>
            ) : (
              <button type="button" onClick={() => submitVerdict({ kind: "accepted" })}>
                Accept
              </button>
            )}
          </>
        )}
        {err ? <p className="dv__err">{err}</p> : null}
      </section>
      )}

      <section className="dv__conversation" aria-label="Conversation">
        <h3 className="dv__section-title">Conversation</h3>
        <ItemConversation
          ref={conversationRef}
          itemType="decision"
          itemId={item.id}
          itemName={item.title}
          onAgentMessage={onDecided}
          label="Message about this decision"
          emptyText="No messages yet. Ask a question or say what you think; the agent replies here."
        />
      </section>

      <Fold title="Notes" hint="your own notes on this decision">
        <CommentsPanel itemId={item.id} />
      </Fold>

      <Fold title="Attachments" hint="files and wireframes">
        <AttachmentsPanel itemId={item.id} />
      </Fold>

      <Fold title="Artifact links" hint="sources and references">
        <ArtifactLinksPanel itemId={item.id} />
      </Fold>

      <Fold title="History" hint={`${auditEntries.length} ${auditEntries.length === 1 ? "change" : "changes"}`}>
        <AuditPanel entries={auditEntries} />
      </Fold>
    </article>
  );
}

/* ---------------------------------------------------------------- */
/* Section: Decisions (the "Needs you" queue + Decided history)     */
/* ---------------------------------------------------------------- */

function DecisionsSection({
  decisions: allDecisions,
  reload,
}: {
  decisions: DecisionItem[] | null;
  reload: () => void;
}) {
  // Hooks run unconditionally, before the `!decisions` early return below,
  // so the hook order stays stable across the loading -> loaded transition.
  const [selectedId, select] = useSelectedDecisionId();
  const [surveys, setSurveys] = useState<SurveyListItem[] | null>(null);
  // consus#211: `?survey=<id>` opens a survey directly, like `?selected=`.
  const [selectedSurveyId, setSelectedSurveyId] = useSelectedSurveyId();
  // The survey just created via the "New survey" form, whose view should take
  // keyboard focus when it mounts (PANT-812). Cleared by any other selection.
  const [justCreatedSurveyId, setJustCreatedSurveyId] = useState<string | null>(null);
  // PANT-960: only the selected client's repos (all of them under "All clients").
  const { inScope } = useClientScope();
  // PANT-3297: "Show only what still needs an answer".
  const [onlyNeedsAnswer, setOnlyNeedsAnswer] = useState(false);

  const loadSurveys = useCallback(() => {
    fetch("/api/surveys")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(setSurveys)
      .catch(() => {
        // best-effort — surveys degrade gracefully to an empty list if the
        // endpoint is unavailable (e.g. pre-S5 deployment)
        setSurveys([]);
      });
  }, []);

  useEffect(() => {
    loadSurveys();
  }, [loadSurveys]);

  if (!allDecisions) return <p className="state">Loading decisions…</p>;

  const decisions = allDecisions.filter((d) => inScope(d.source_repo));
  const open = decisions.filter((d) => !d.decided_at);
  const decided = decisions.filter((d) => d.decided_at);

  // Fallback applies identically whether ?selected= is absent or names an
  // id not in the fetched set: first open, else first decided, else null.
  // This is derived on every render, not written back to the URL — only an
  // explicit row click (via `select`) ever rewrites ?selected=.
  const effectiveId =
    selectedId !== null && decisions.some((d) => d.id === selectedId)
      ? selectedId
      : (open[0]?.id ?? decided[0]?.id ?? null);

  const selected = effectiveId !== null ? (decisions.find((d) => d.id === effectiveId) ?? null) : null;

  function handleSelectSurvey(id: string) {
    revealPane(".decisions-two-pane__detail");
    setJustCreatedSurveyId(null);
    // Also drops ?selected=, so the right pane shows SurveyView and not a
    // stale DecisionView, and the URL names just this survey.
    setSelectedSurveyId(id);
  }

  function handleSelectDecision(id: string) {
    revealPane(".decisions-two-pane__detail");
    setJustCreatedSurveyId(null);
    setSelectedSurveyId(null);
    select(id);
  }

  function handleSurveyCreated(survey: { id: string; title: string }) {
    loadSurveys();
    handleSelectSurvey(survey.id);
    setJustCreatedSurveyId(survey.id);
  }

  const selectedSurvey = selectedSurveyId !== null
    ? (surveys ?? []).find((s) => s.id === selectedSurveyId) ?? null
    : null;

  const showSurveyView = selectedSurveyId !== null && selectedSurvey !== null;
  // PANT-3327: until /api/surveys answers, `?survey=` can't be resolved. Showing
  // the fallback decision meanwhile let the operator type into it (often the
  // survey's own newest question), then SurveyView replaced it and the text was lost.
  const surveyLoading = selectedSurveyId !== null && surveys === null;

  return (
    <div>
      <div className="consus__section-lead">
        <h1>Decisions</h1>
        <p>The go / no-go queue — a question, a recommendation, and a real verdict for each.</p>
        <ul className="summary-strip" aria-label="Queue summary">
          <li>
            <b>{open.length}</b>
            waiting on you
          </li>
          <li>
            <b>{decided.length}</b>
            decided
          </li>
          <li>
            <b>{new Set(decisions.map((d) => d.source_repo).filter(Boolean)).size}</b>
            projects
          </li>
        </ul>
      </div>

      <div className="decisions-two-pane">
        <div className="decisions-two-pane__list">
          <label className="needs-answer-filter">
            <input type="checkbox" checked={onlyNeedsAnswer} onChange={(e) => setOnlyNeedsAnswer(e.target.checked)} />
            Show only what still needs an answer
          </label>
          <DecisionListPane
            items={
              onlyNeedsAnswer
                ? // The open decision stays listed, so answering it never pulls it out from under you.
                  decisions.filter((d) => needsAnswer(d) || (!showSurveyView && d.id === effectiveId))
                : decisions
            }
            selectedId={showSurveyView ? null : effectiveId}
            onSelect={handleSelectDecision}
            surveys={surveys ?? []}
            selectedSurveyId={selectedSurveyId}
            onSelectSurvey={handleSelectSurvey}
            onSurveyCreated={handleSurveyCreated}
          />
        </div>
        <div className="decisions-two-pane__detail">
          <button type="button" className="decisions-two-pane__back" onClick={() => revealPane(".decisions-two-pane__list")}>
            ← Back to the list
          </button>
          {showSurveyView ? (
            <SurveyView
              key={selectedSurveyId}
              surveyId={selectedSurveyId}
              surveyTitle={selectedSurvey.title}
              focusHeadingOnMount={selectedSurveyId === justCreatedSurveyId}
              onVerdictRecorded={() => {
                reload();
                loadSurveys();
              }}
            />
          ) : surveyLoading ? (
            <p className="state">Loading survey…</p>
          ) : selected ? (
            <DecisionView key={selected.id} item={selected} onDecided={reload} />
          ) : (
            <div className="empty">
              <strong>Select a decision to see its details</strong>
              Choose a decision from the list on the left.
            </div>
          )}
        </div>
      </div>

      <section className="anything-else" aria-labelledby="anything-else-title">
        <h2 id="anything-else-title" className="dv__section-title">Anything else</h2>
        <p className="anything-else__lead">For anything that fits no decision above. It stays here; the agent replies in it.</p>
        <ItemConversation
          itemType="general"
          itemId="anything-else"
          label="Message: anything else"
          itemName="Anything else"
          emptyText="Nothing here yet."
        />
      </section>
    </div>
  );
}

/* ---------------------------------------------------------------- */
/* s4 (consus-phase24-branch-level-surfacing): branch-scoped decisions,   */
/* mounted only when a branch other than "(default)" is picked.           */
/* ---------------------------------------------------------------- */

/**
 * Branch-scoped decisions list for the currently-selected project/branch —
 * a new, additive surface inside the per-project view, deliberately kept
 * separate from DecisionsSection above (the "Decisions" tab's own
 * DecisionListPane/DecisionView wiring) so that global view is byte-for-
 * byte untouched by this story (see design-discussion.md's zero-regression
 * invariant).
 *
 * "Scan-on-select": selecting a branch fires the ref-aware ingest (s2's
 * `POST /api/projects/:project/ingest?ref=<branch>`) before loading its
 * decisions, so the branch's decision-request docs actually get scanned
 * into `items` without a separate manual operator step — one of the two
 * valid options the story left as an implementer judgment call. An ingest
 * failure surfaces as a visible warning but does not block the (possibly
 * still-empty) decisions list load that follows.
 */
function ProjectBranchDecisions({ repo, branch }: { repo: string; branch: string }) {
  const [items, setItems] = useState<DecisionListItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ingestWarning, setIngestWarning] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setItems(null);
    setError(null);
    setIngestWarning(null);

    (async () => {
      try {
        const res = await fetch(
          `/api/projects/${encodeURIComponent(repo)}/ingest?ref=${encodeURIComponent(branch)}`,
          { method: "POST" },
        );
        if (!res.ok) {
          const body = await res.json().catch(() => ({}) as { error?: string });
          if (!cancelled) setIngestWarning(body.error ?? `HTTP ${res.status}`);
        }
      } catch (e) {
        if (!cancelled) setIngestWarning((e as Error).message);
      }

      try {
        const res = await fetch(`/api/decisions?all=1&branch=${encodeURIComponent(branch)}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = await res.json();
        if (!cancelled) setItems(body);
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [repo, branch]);

  return (
    <div className="project-branch-decisions">
      <h3 className="dv__section-title">Decisions on {branch}</h3>
      {ingestWarning ? (
        <p className="dv__warn">Could not scan "{branch}" for decisions: {ingestWarning}</p>
      ) : null}
      {error ? <p className="dv__err">Could not load decisions for {branch}: {error}</p> : null}
      {!items && !error ? <p className="state">Loading decisions on {branch}…</p> : null}
      {items && items.length === 0 ? (
        <div className="empty">
          <strong>No decisions on this branch</strong>
          Nothing with a decision-request block was found scanning "{branch}".
        </div>
      ) : null}
      {items && items.length > 0 ? <DecisionListPane items={items} selectedId={null} onSelect={() => {}} /> : null}
    </div>
  );
}

/* ---------------------------------------------------------------- */
/* Section: Projects (cross-project + per-project KB views)         */
/* ---------------------------------------------------------------- */

function ProjectsSection({
  initialProject = null,
  decisions = null,
}: {
  initialProject?: string | null;
  decisions?: DecisionItem[] | null;
}) {
  const [docCounts, setDocCounts] = useState<Record<string, number>>({});
  useEffect(() => {
    fetch("/api/docs")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((grouped: Record<string, Record<string, unknown[]>>) => {
        const counts: Record<string, number> = {};
        for (const [name, phases] of Object.entries(grouped ?? {})) {
          counts[name] = Object.values(phases ?? {}).reduce((n, docs) => n + (Array.isArray(docs) ? docs.length : 0), 0);
        }
        setDocCounts(counts);
      })
      .catch(() => {
        /* the cards just omit the doc count */
      });
  }, []);
  const [entries, setEntries] = useState<KbEntrySummary[] | null>(null);
  const [allProjects, setProjects] = useState<string[] | null>(null);
  // PANT-960: the header client switcher scopes which projects are listed.
  const { inScope, projectClients, reload: reloadClients } = useClientScope();
  // s1 (consus-phase25-project-registration-ux): GET /api/projects's new
  // `paths` map — name -> absolute repo path. Defaults to {} rather than
  // null so a lookup before the first load resolves (never renders a
  // stale/undefined path field), matching `paths[project]` being
  // undefined for a project this map hasn't heard of yet.
  const [paths, setPaths] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  // PANT-960: an inbox entry opens straight onto its project.
  const [project, setProject] = useState<string | null>(initialProject);
  const [refreshToken, setRefreshToken] = useState(0);
  const [ingesting, setIngesting] = useState(false);
  const [ingestError, setIngestError] = useState<string | null>(null);
  const [addingProject, setAddingProject] = useState(false);
  const [addProjectError, setAddProjectError] = useState<string | null>(null);
  // s4 (consus-phase24-branch-level-surfacing): null = "(default)" = no
  // branch filter, today's exact unfiltered behavior. Reset to null on
  // every project switch below — a branch name picked for one project has
  // no meaning for another. Never read/written unless the operator opens
  // this picker; nothing about the default (project === null / branch ===
  // null) render path below changes because this state exists.
  const [branch, setBranch] = useState<string | null>(null);
  // s2 (consus-phase18): the two diagram kinds (epic/story cascade,
  // architecture) each report their own pending-change count so this
  // section can show one accurate global "N pending changes" total
  // alongside each diagram's own per-tab dirty dot — see design-
  // discussion.md decision #3.
  const [cascadePendingChanges, setCascadePendingChanges] = useState(0);
  const [architecturePendingChanges, setArchitecturePendingChanges] = useState(0);

  const loadEntries = useCallback(() => {
    fetch("/api/kb-entries")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(setEntries)
      .catch((e) => setError(e.message));
  }, []);

  useEffect(() => {
    loadEntries();
  }, [loadEntries]);

  const loadProjects = useCallback(() => {
    return fetch("/api/projects")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((body) => {
        setProjects(body.projects);
        // paths is additive server-side (s1) — default to {} for any
        // caller/mock that still returns the pre-s1 `{ projects }` shape.
        setPaths(body.paths ?? {});
      })
      .catch((e) => setError(e.message));
  }, []);

  useEffect(() => {
    loadProjects();
  }, [loadProjects]);

  const projects = useMemo(() => allProjects?.filter((p) => inScope(p)) ?? null, [allProjects, inScope]);

  // Switching to a client that doesn't own the open project drops back to
  // that client's overview instead of showing a project outside the scope.
  useEffect(() => {
    if (project !== null && projects !== null && !projects.includes(project)) {
      setProject(null);
      setBranch(null);
    }
  }, [project, projects]);

  async function registerProject(name: string, path: string) {
    setAddingProject(true);
    setAddProjectError(null);
    try {
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, path }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}) as { error?: string });
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      await loadProjects();
      reloadClients();
      loadEntries();
      setProject(name);
      setBranch(null);
      setRefreshToken((t) => t + 1);
    } catch (e) {
      setAddProjectError((e as Error).message);
    } finally {
      setAddingProject(false);
    }
  }

  async function ingestRepo(repoName: string) {
    setIngesting(true);
    setIngestError(null);
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(repoName)}/ingest`, { method: "POST" });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}) as { error?: string });
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      loadEntries();
      setRefreshToken((t) => t + 1);
    } catch (e) {
      setIngestError((e as Error).message);
    } finally {
      setIngesting(false);
    }
  }

  if (error) return <p className="state state--err">Could not load projects: {error}</p>;
  if (!entries || !projects) return <p className="state">Loading projects…</p>;

  return (
    <div>
      <div className="consus__section-lead">
        <h1>Projects</h1>
        <p>Every registered project — scope to one to see its diagrams, docs, and KB entries, or see the shape of things across all.</p>
      </div>

      <details className="add-project-fold" open={projects.length === 0 || Boolean(addProjectError) || undefined}>
        <summary>
          <span aria-hidden="true">+</span> Add a project
        </summary>
        <AddProjectForm onSubmit={registerProject} submitting={addingProject} error={addProjectError} />
      </details>

      {projects.length === 0 ? (
        <div className="empty">
          <strong>No projects registered</strong>
          Add a project above by name and repo path — it's scanned immediately and persisted to
          .pHive/consus-projects.json.
        </div>
      ) : (
        <>
          <div className="consus__nav" data-testid="project-nav" style={{ marginBottom: 18, marginLeft: 0 }}>
            <button
              className={`consus__nav-btn ${project === null ? "consus__nav-btn--active" : ""}`}
              onClick={() => {
                setProject(null);
                setBranch(null);
              }}
            >
              All projects
            </button>
            {projects.map((p) => (
              <button
                key={p}
                className={`consus__nav-btn ${project === p ? "consus__nav-btn--active" : ""}`}
                onClick={() => {
                  setProject(p);
                  setBranch(null);
                }}
              >
                {p}
              </button>
            ))}
          </div>
          {project === null ? (
            <ProjectCards
              projects={projects}
              clients={projectClients}
              decisions={decisions ?? []}
              entries={entries}
              docCounts={docCounts}
              onOpen={(p) => {
                setProject(p);
                setBranch(null);
              }}
            />
          ) : null}
          {project === null ? (
            entries.length === 0 ? (
              <div className="empty">
                <strong>No KB entries yet</strong>
                Approved decisions and CBAs become durable, versioned KB entries here — grouped by project. Select a
                project above to see its docs and diagrams even before anything's been approved.
              </div>
            ) : (
              <GlobalView entries={entries.filter((e) => inScope(e.source_repo))} onSelect={() => {}} />
            )
          ) : (
            <>
              <div className="project-actions">
                {paths[project] ? <ProjectPathField path={paths[project]} /> : null}
                <ProjectClientField
                  project={project}
                  client={projectClients[project] ?? null}
                  onSaved={() => reloadClients()}
                />
                <button type="button" onClick={() => ingestRepo(project)} disabled={ingesting}>
                  {ingesting ? "Ingesting…" : "Ingest repo"}
                </button>
                {ingestError ? <p className="dv__err">{ingestError}</p> : null}
                <BranchPicker project={project} value={branch} onChange={setBranch} />
              </div>
              <ProjectView
                project={project}
                entries={entries.filter((e) => (e.source_repo ?? "unassigned") === project)}
                onSelect={() => {}}
              />
              {branch ? <ProjectBranchDecisions repo={project} branch={branch} /> : null}
              <DiagramPendingCount count={cascadePendingChanges + architecturePendingChanges} />
              <ProjectDiagram repo={project} refreshToken={refreshToken} onPendingChangesChange={setCascadePendingChanges} />
              <ProjectArchitectureDiagram
                repo={project}
                refreshToken={refreshToken}
                onPendingChangesChange={setArchitecturePendingChanges}
              />
              <ProjectDocs repo={project} refreshToken={refreshToken} branch={branch} />
            </>
          )}
        </>
      )}
    </div>
  );
}

/** The overview of every in-scope project: who it is for, and what is waiting in it. */
function ProjectCards({
  projects,
  clients,
  decisions,
  entries,
  docCounts,
  onOpen,
}: {
  projects: string[];
  clients: Record<string, string | null>;
  decisions: DecisionItem[];
  entries: KbEntrySummary[];
  docCounts: Record<string, number>;
  onOpen: (project: string) => void;
}) {
  return (
    <ul className="project-cards" aria-label="Projects">
      {projects.map((p) => {
        const open = decisions.filter((d) => d.source_repo === p && !d.decided_at).length;
        const kb = entries.filter((e) => e.source_repo === p).length;
        return (
          <li key={p}>
            <button type="button" className="project-card" onClick={() => onOpen(p)}>
              <span className="project-card__name">{p}</span>
              <span className="project-card__client">{clients[p] ?? "No client"}</span>
              <span className="project-card__stats">
                <span>
                  <b>{open}</b> open {open === 1 ? "decision" : "decisions"}
                </span>
                {docCounts[p] !== undefined ? (
                  <span>
                    <b>{docCounts[p]}</b> docs
                  </span>
                ) : null}
                <span>
                  <b>{kb}</b> KB
                </span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * s1 (consus-phase25-project-registration-ux): the selected project's
 * registered repo path, shown as a labeled field rather than bare text —
 * grill finding U1 flagged that a stray line of plain text next to a
 * project name would read as un-intentional, the same gap already found
 * in the add-project form. Follows DiagramMetadataStrip.tsx's Field
 * helper convention: the label lives in its own <span>, and the value is
 * folded into the *same* direct-text-node expression as the em dash
 * (`` ` — ${path}` ``) rather than a bare adjacent text node, so this
 * field's own wrapping <div> never exact-text-matches the path alone.
 * Purely informational chrome — styled with existing --consus-* tokens
 * only (app.css), no per-skin structural fork: DiagramMetadataStrip's
 * three-way skin fork is reserved for content that genuinely differs per
 * skin, which a repo path does not.
 *
 * Labeled "Project path" rather than "Repo path" — AddProjectForm.tsx
 * already uses "Repo path" as its own field label for the add-project
 * input, always rendered above this section regardless of selection;
 * reusing that exact text here would make the two genuinely different
 * fields (one an editable input for registering a new project, this one
 * read-only metadata for the one already selected) indistinguishable to
 * both a screen reader and an exact-text query.
 */
function ProjectPathField({ path }: { path: string }) {
  return (
    <div className="project-path-field" data-testid="project-path-field">
      <span className="project-path-field__label">Project path</span>
      {` — ${path}`}
    </div>
  );
}

/** Same `diagram:${repo}` item-id convention server/routes/diagrams.ts's
 *  own diagramItemIdFor uses (s2, consus-phase18) — reconstructed
 *  client-side rather than duplicating a server import, since the
 *  architecture endpoint's response has no itemId field of its own (see
 *  ProjectArchitectureDiagram below). Safe because ProjectDiagram's own
 *  GET /api/diagrams fetch (always rendered alongside this one, see
 *  ProjectsSection) already upserts that exact item row on every load. */
function diagramItemIdFor(repo: string): string {
  return `diagram:${repo}`;
}

/**
 * s4: fetches a repo's epic/story diagram and wires the propose-a-change
 * action through POST /api/proposals (s3) — fire, then poll once for a
 * result so "pending" doesn't hang silently forever in the UI. s2
 * (consus-phase18) adds onPendingChangesChange, forwarded straight through
 * to DiagramView so ProjectsSection can show a global pending-changes count
 * alongside this diagram's own per-tab dirty dot.
 */
function ProjectDiagram({
  repo,
  refreshToken,
  onPendingChangesChange,
}: {
  repo: string;
  refreshToken?: number;
  onPendingChangesChange?: (count: number) => void;
}) {
  const [data, setData] = useState<{ itemId: string; epics: DiagramEpic[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingProposalId, setPendingProposalId] = useState<string | null>(null);
  const [auditEntries, setAuditEntries] = useState<AuditTrailEntry[]>([]);

  const loadAuditTrail = useCallback((itemId: string) => {
    fetch(`/api/items/${encodeURIComponent(itemId)}/audit-trail`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(setAuditEntries)
      .catch(() => {
        /* history is best-effort */
      });
  }, []);

  useEffect(() => {
    setData(null);
    fetch(`/api/diagrams?repo=${encodeURIComponent(repo)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((body) => {
        setData(body);
        loadAuditTrail(body.itemId);
      })
      .catch((e) => setError(e.message));
  }, [repo, refreshToken, loadAuditTrail]);

  const proposeChange = useCallback(
    ({ diff, description }: { diff: string; description: string }) => {
      if (!data) return;
      fetch("/api/proposals", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          itemId: data.itemId,
          targetType: "diagram",
          diff,
          description,
          requestedBy: "operator",
        }),
      })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((proposal) => {
          setPendingProposalId(proposal.status === "pending" ? proposal.id : null);
          loadAuditTrail(data.itemId);
        })
        .catch((e) => setError(e.message));
    },
    [data, loadAuditTrail],
  );

  if (error) return <p className="state state--err">Could not load the diagram: {error}</p>;
  if (!data) return <p className="state">Loading diagram…</p>;

  return (
    <>
      <SendOutPanel
        target={{ type: "diagram", repo, kinds: ["cascade"] }}
        onProposalCreated={() => loadAuditTrail(data.itemId)}
      />
      <DiagramView
        repo={repo}
        epics={data.epics}
        pendingProposal={pendingProposalId !== null}
        onProposeChange={proposeChange}
        auditEntries={auditEntries}
        onPendingChangesChange={onPendingChangesChange}
      />
      <AgentThreadsSection itemType="diagram" itemId={data.itemId} anchors={diagramNodeAnchors(data.epics)} />
    </>
  );
}

/**
 * consus-phase17-architecture-diagram-endpoint: fetches a repo's real
 * directory-structure architecture diagram (a second, independent diagram
 * kind from the epic/story cascade above) and renders it via
 * ArchitectureDiagramView. s2 (consus-phase18) adds real propose-a-change
 * wiring here too (this endpoint's own response still has no itemId of its
 * own, so diagramItemIdFor() above reconstructs the same id
 * GET /api/diagrams already upserts) plus onPendingChangesChange, the same
 * contract ProjectDiagram uses.
 */
function ProjectArchitectureDiagram({
  repo,
  refreshToken,
  onPendingChangesChange,
}: {
  repo: string;
  refreshToken?: number;
  onPendingChangesChange?: (count: number) => void;
}) {
  const [data, setData] = useState<{ topLevel: string; fullComponent: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingProposalId, setPendingProposalId] = useState<string | null>(null);

  useEffect(() => {
    setData(null);
    setError(null);
    fetch(`/api/diagrams/${encodeURIComponent(repo)}/architecture`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(setData)
      .catch((e) => setError(e.message));
  }, [repo, refreshToken]);

  const proposeChange = useCallback(
    ({ diff, description }: { diff: string; description: string }) => {
      fetch("/api/proposals", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          itemId: diagramItemIdFor(repo),
          targetType: "diagram",
          diff,
          description,
          requestedBy: "operator",
        }),
      })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((proposal) => {
          setPendingProposalId(proposal.status === "pending" ? proposal.id : null);
        })
        .catch((e) => setError(e.message));
    },
    [repo],
  );

  if (error) return <p className="state state--err">Could not load the architecture diagram: {error}</p>;
  if (!data) return <p className="state">Loading architecture diagram…</p>;

  return (
    <>
      <SendOutPanel target={{ type: "diagram", repo, kinds: ["architecture", "architecture-full"] }} />
      <ArchitectureDiagramView
      repo={repo}
      topLevel={data.topLevel}
      fullComponent={data.fullComponent}
      onProposeChange={proposeChange}
      pendingProposal={pendingProposalId !== null}
      onPendingChangesChange={onPendingChangesChange}
    />
    </>
  );
}

/**
 * s2 (phase6): this project's generated docs, alongside its diagram + KB
 * entries — folding the previously-separate global Docs tab's data into
 * the per-project view too. Read-only here (no propose-change wiring);
 * the global Docs tab remains the full-featured surface for that.
 *
 * s3 (consus-phase27-feature-doc-review-ui): now sourced from s2's GET
 * /api/docs/features (feature list + Overview section) instead of the flat
 * DocBrowser tree — always scoped to this one `repo`, so `repo` is attached
 * to every doc client-side (the endpoint's response is repo-agnostic per
 * doc; see FeatureBrowser.tsx). Clicking a feature opens FeatureDetailView,
 * which stays read-only same as before — no onProposeChange wired in.
 *
 * PANT-965: an opened doc is now editable here too (useDocProposal — the
 * same POST /api/proposals flow as the global Docs tab), `.mmd` diagrams
 * open in MmdDiagramView, and "New doc" / "New diagram" open NewDocForm,
 * which fires a new-file proposal for this repo.
 */
function ProjectDocs({
  repo,
  refreshToken,
  branch,
}: {
  repo: string;
  refreshToken?: number;
  /** s4 (consus-phase24-branch-level-surfacing): when set (a branch other
   *  than "(default)" is picked), every open doc gains a "view diff vs
   *  default branch" action (DocDiffCheck). null (the default) leaves this
   *  component's behavior byte-identical to before this story. */
  branch?: string | null;
}) {
  const [featureData, setFeatureData] = useState<FeatureData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedFeature, setSelectedFeature] = useState<Feature | null>(null);
  const [openDoc, setOpenDoc] = useState<
    { format: "md" | "html" | "mmd"; content: string; path: string; phase: string | null; itemId: string } | null
  >(null);
  const [newDocKind, setNewDocKind] = useState<NewDocKind | null>(null);
  const [created, setCreated] = useState<NewDocCreated | null>(null);
  const docProposal = useDocProposal(openDoc?.itemId ?? null);

  useEffect(() => {
    setFeatureData(null);
    setSelectedFeature(null);
    setOpenDoc(null);
    setNewDocKind(null);
    setCreated(null);
    fetch(`/api/docs/features?project=${encodeURIComponent(repo)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(
        (body: {
          features: Array<Omit<Feature, "docs"> & { docs: Omit<FeatureDoc, "repo">[] }>;
          overview: Omit<FeatureDoc, "repo">[];
          brand?: Omit<FeatureDoc, "repo">[];
          diagrams?: Omit<FeatureDoc, "repo">[];
        }) => {
          setFeatureData({
            features: body.features.map((f) => ({ ...f, docs: f.docs.map((d) => ({ ...d, repo })) })),
            overview: body.overview.map((d) => ({ ...d, repo })),
            brand: (body.brand ?? []).map((d) => ({ ...d, repo })),
            diagrams: (body.diagrams ?? []).map((d) => ({ ...d, repo })),
          });
        },
      )
      .catch((e) => setError(e.message));
  }, [repo, refreshToken]);

  async function open(docRepo: string, filePath: string) {
    const res = await fetch(
      `/api/docs/content?repo=${encodeURIComponent(docRepo)}&path=${encodeURIComponent(filePath)}`,
    );
    if (res.ok) {
      const data = await res.json();
      setOpenDoc({
        format: data.format,
        content: data.content,
        path: filePath,
        phase: data.phase ?? null,
        itemId: data.itemId,
      });
    }
  }

  if (error) return <p className="state state--err">Could not load docs: {error}</p>;
  if (!featureData) return <p className="state">Loading docs…</p>;

  const empty = featureDataIsEmpty(featureData);

  if (openDoc) {
    // s3 (consus-phase29-brand-decision-review): phase='brand' docs render
    // through the isolated-iframe FullPageDocViewer instead of DocRenderer
    // — DocRenderer's own rendering path is otherwise untouched below.
    if (isFullPageDoc(openDoc.phase)) {
      return (
        <div>
          <button className="doc-back" onClick={() => setOpenDoc(null)}>
            ← Back to docs
          </button>
          <SendOutPanel target={{ type: "doc", repo, path: openDoc.path }} />
          <FullPageDocViewer content={openDoc.content} title={openDoc.path} />
        </div>
      );
    }
    return (
      <div>
        <button className="doc-back" onClick={() => setOpenDoc(null)}>
          ← Back to docs
        </button>
        <SendOutPanel target={{ type: "doc", repo, path: openDoc.path }} />
        {branch ? <DocDiffCheck repo={repo} path={openDoc.path} branch={branch} /> : null}
        {openDoc.format === "mmd" ? (
          <MmdDiagramView
            path={openDoc.path}
            content={openDoc.content}
            onProposeChange={docProposal.proposeChange}
            pendingProposal={docProposal.pendingProposal}
            proposalFailureReason={docProposal.proposalFailureReason}
            auditEntries={docProposal.auditEntries}
          />
        ) : (
          <DocRenderer
            format={openDoc.format}
            content={openDoc.content}
            onProposeChange={docProposal.proposeChange}
            pendingProposal={docProposal.pendingProposal}
            proposalFailureReason={docProposal.proposalFailureReason}
            auditEntries={docProposal.auditEntries}
          />
        )}
      </div>
    );
  }

  if (newDocKind) {
    return (
      <NewDocForm
        repo={repo}
        kind={newDocKind}
        onCancel={() => setNewDocKind(null)}
        onCreated={(result) => {
          setCreated(result);
          setNewDocKind(null);
        }}
      />
    );
  }

  if (selectedFeature) {
    return (
      <FeatureDetailView
        epic={selectedFeature.epic}
        docs={selectedFeature.docs}
        branch={branch}
        onBack={() => setSelectedFeature(null)}
      />
    );
  }

  return (
    <div>
      <h3 className="dv__section-title">Docs</h3>
      <div className="new-doc-actions">
        <button type="button" onClick={() => setNewDocKind("doc")}>
          New doc
        </button>
        <button type="button" onClick={() => setNewDocKind("diagram")}>
          New diagram
        </button>
      </div>
      {created ? (
        <p className="state" role="status" data-testid="new-doc-created">
          {created.proposal.status === "pending"
            ? `Proposed new file ${created.path} — waiting for the harness to create it.`
            : `Proposal for ${created.path} failed: ${created.proposal.failure_reason ?? "unknown error"}`}
        </p>
      ) : null}
      {empty ? (
        <div className="empty">
          <strong>No docs indexed yet</strong>
          Click "Ingest repo" above to pull this project's generated docs into Consus.
        </div>
      ) : (
        <FeatureBrowser
          features={featureData.features}
          overview={featureData.overview}
          brand={featureData.brand}
          diagrams={featureData.diagrams}
          onSelectFeature={setSelectedFeature}
          onOpenDoc={open}
        />
      )}
    </div>
  );
}

/* ---------------------------------------------------------------- */
/* Section: KB backlog (search across all entries)                  */
/* ---------------------------------------------------------------- */

interface KbVersion {
  id: number;
  content: string;
  author: string;
  created_at: string;
  state: string;
}

/** One KB entry: its current published text, rendered, and the version trail beneath it. */
function KbEntryDetail({ entry }: { entry: BacklogEntry }) {
  const [versions, setVersions] = useState<KbVersion[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setVersions(null);
    setFailed(false);
    fetch(`/api/kb-entries/${encodeURIComponent(entry.id)}/versions`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(setVersions)
      .catch(() => setFailed(true));
  }, [entry.id]);

  const current = versions && versions.length > 0 ? versions[versions.length - 1] : null;
  const html = useMemo(() => (current ? (marked.parse(current.content, { async: false }) as string) : ""), [current]);

  return (
    <section className="kb-detail" aria-labelledby="kb-detail-title" aria-live="polite">
      <h2 id="kb-detail-title">{entry.title}</h2>
      <p className="kb-detail__meta">
        {[entry.collection, entry.source_repo, entry.created_at?.slice(0, 10)].filter(Boolean).join(" · ")}
      </p>
      {failed ? <p className="state state--err">Could not load this entry's versions.</p> : null}
      {!failed && versions === null ? <p className="state">Loading…</p> : null}
      {current ? <div className="kb-detail__body doc-renderer" dangerouslySetInnerHTML={{ __html: html }} /> : null}
      {versions && versions.length > 1 ? (
        <ol className="kb-detail__versions" aria-label="Version history">
          {[...versions].reverse().map((v, i) => (
            <li key={v.id}>
              {i === 0 ? "Current" : `v${versions.length - i}`} · {v.author} · {v.created_at.slice(0, 10)}
            </li>
          ))}
        </ol>
      ) : null}
    </section>
  );
}

function KbSection() {
  const [entries, setEntries] = useState<BacklogEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [collection, setCollection] = useState<KbCollection | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const load = useCallback((nextQuery: string, nextCollection: KbCollection | null) => {
    const params = new URLSearchParams();
    if (nextQuery) params.set("q", nextQuery);
    if (nextCollection) params.set("collection", nextCollection);
    const url = params.toString() ? `/api/kb-entries?${params.toString()}` : "/api/kb-entries";
    fetch(url)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(setEntries)
      .catch((e) => setError(e.message));
  }, []);

  useEffect(() => {
    load(query, collection);
  }, [load, query, collection]);

  const selected = entries?.find((e) => e.id === selectedId) ?? null;

  return (
    <div>
      <div className="consus__section-lead">
        <h1>Knowledge base</h1>
        <p>Browse and search every KB entry — the durable, versioned record of what's been decided.</p>
      </div>
      {error ? <p className="state state--err">Could not load the KB: {error}</p> : null}
      <div className="kb-layout">
        <div>
          <BacklogBrowser
            entries={entries ?? []}
            onSearch={setQuery}
            onSelect={setSelectedId}
            activeCollection={collection}
            onSelectCollection={setCollection}
            selectedId={selectedId}
          />
          {entries && entries.length === 0 ? (
            <div className="empty">
              <strong>{query || collection ? "Nothing matches" : "The backlog is empty"}</strong>
              {query || collection
                ? "Try a different word, or clear the collection filter."
                : "Once decisions are promoted to the KB store, they're searchable here with full version history."}
            </div>
          ) : null}
        </div>
        {selected ? (
          <KbEntryDetail key={selected.id} entry={selected} />
        ) : (
          <div className="empty">
            <strong>Pick an entry to read it</strong>
            Each entry keeps every published version, newest first.
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- */
/* Section: Docs (browse repo -> epic -> phase, render in-app)      */
/* ---------------------------------------------------------------- */

function DocsSection() {
  // s3 (consus-phase27-feature-doc-review-ui): s2's GET /api/docs/features
  // is per-doc repo-agnostic — a doc's repo is only implied by the
  // `?project=` scope of the request that fetched it (see
  // server/routes/docs.ts). This global (cross-repo) tab has no single repo
  // to scope by, so it fetches the registered project list (the same GET
  // /api/projects pattern EventsSection already uses for its project
  // filter) and issues one /api/docs/features?project=<p> call per repo,
  // merging the results client-side while attaching `repo` to every doc —
  // never a single unscoped /api/docs/features call, which would lose
  // repo association entirely and make content-fetching ambiguous.
  const [allProjects, setProjects] = useState<string[] | null>(null);
  // PANT-960: only the selected client's repos.
  const { inScope } = useClientScope();
  const projects = useMemo(() => allProjects?.filter((p) => inScope(p)) ?? null, [allProjects, inScope]);
  const [featureData, setFeatureData] = useState<FeatureData | null>(null);
  const [selectedFeature, setSelectedFeature] = useState<Feature | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openDoc, setOpenDoc] = useState<
    { format: "md" | "html" | "mmd"; content: string; path: string; repo: string; itemId: string; phase: string | null } | null
  >(null);
  const [pendingProposalId, setPendingProposalId] = useState<string | null>(null);
  const [proposalFailureReason, setProposalFailureReason] = useState<string | null>(null);
  const [auditEntries, setAuditEntries] = useState<AuditTrailEntry[]>([]);

  // p14-6: search state — searchResults null means no search performed yet
  // (or the query was cleared), so the feature browser stays the default
  // view; [] means searched with zero matches.
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<DocSearchResult[] | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/projects")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((body: { projects: string[] }) => setProjects(body.projects))
      .catch((e) => setError(e.message));
  }, []);

  useEffect(() => {
    if (!projects) return;
    if (projects.length === 0) {
      setFeatureData({ features: [], overview: [], brand: [], diagrams: [] });
      return;
    }

    type RawFeatureResponse = {
      features: Array<{ epic: string; docCount: number; docs: Omit<FeatureDoc, "repo">[] }>;
      overview: Omit<FeatureDoc, "repo">[];
      brand?: Omit<FeatureDoc, "repo">[];
      diagrams?: Omit<FeatureDoc, "repo">[];
    };

    Promise.all(
      projects.map((project) =>
        fetch(`/api/docs/features?project=${encodeURIComponent(project)}`)
          .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
          .then((body: RawFeatureResponse) => ({ project, body })),
      ),
    )
      .then((results) => {
        const byEpic = new Map<string, Feature>();
        const overview: FeatureDoc[] = [];
        const brand: FeatureDoc[] = [];
        const diagrams: FeatureDoc[] = [];
        for (const { project, body } of results) {
          for (const f of body.features) {
            const docs = f.docs.map((d) => ({ ...d, repo: project }));
            const existing = byEpic.get(f.epic);
            if (existing) {
              existing.docCount += f.docCount;
              existing.docs.push(...docs);
            } else {
              byEpic.set(f.epic, { epic: f.epic, docCount: f.docCount, docs });
            }
          }
          overview.push(...body.overview.map((d) => ({ ...d, repo: project })));
          brand.push(...(body.brand ?? []).map((d) => ({ ...d, repo: project })));
          diagrams.push(...(body.diagrams ?? []).map((d) => ({ ...d, repo: project })));
        }
        const features = Array.from(byEpic.values()).sort((a, b) => a.epic.localeCompare(b.epic));
        setFeatureData({ features, overview, brand, diagrams });
      })
      .catch((e) => setError(e.message));
  }, [projects]);

  function handleSearch(query: string) {
    setSearchQuery(query);
    setSearchError(null);
    if (!query) {
      // An empty query never hits the network — just drop back to the tree.
      setSearchResults(null);
      return;
    }
    fetch(`/api/docs/search?q=${encodeURIComponent(query)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((body: { query: string; results: DocSearchResult[] }) => setSearchResults(body.results))
      .catch((e) => setSearchError(e.message));
  }

  const loadAuditTrail = useCallback((itemId: string) => {
    fetch(`/api/items/${encodeURIComponent(itemId)}/audit-trail`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(setAuditEntries)
      .catch(() => {
        /* history is best-effort */
      });
  }, []);

  async function open(repo: string, filePath: string) {
    const res = await fetch(`/api/docs/content?repo=${encodeURIComponent(repo)}&path=${encodeURIComponent(filePath)}`);
    if (res.ok) {
      const data = await res.json();
      setPendingProposalId(null);
      setProposalFailureReason(null);
      setOpenDoc({
        format: data.format,
        content: data.content,
        path: filePath,
        repo,
        itemId: data.itemId,
        phase: data.phase ?? null,
      });
      loadAuditTrail(data.itemId);
    }
  }

  const proposeChange = useCallback(
    ({ diff, description }: { diff: string; description: string }) => {
      if (!openDoc) return;
      fetch("/api/proposals", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          itemId: openDoc.itemId,
          targetType: "doc",
          diff,
          description,
          requestedBy: "operator",
        }),
      })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((proposal) => {
          if (proposal.status === "pending") {
            setPendingProposalId(proposal.id);
            setProposalFailureReason(null);
          } else {
            setPendingProposalId(null);
            setProposalFailureReason(proposal.failure_reason ?? null);
          }
          loadAuditTrail(openDoc.itemId);
        })
        .catch((e) => setProposalFailureReason(e.message));
    },
    [openDoc, loadAuditTrail],
  );

  if (error) return <p className="state state--err">Could not load docs: {error}</p>;
  if (!featureData) return <p className="state">Loading docs…</p>;

  const empty = featureDataIsEmpty(featureData);

  if (openDoc) {
    // s3 (consus-phase29-brand-decision-review): phase='brand' docs render
    // through the isolated-iframe FullPageDocViewer instead of DocRenderer
    // — DocRenderer's own rendering path (and its propose-change wiring)
    // is otherwise untouched below.
    if (isFullPageDoc(openDoc.phase)) {
      return (
        <div>
          <div className="consus__section-lead">
            <button className="doc-back" onClick={() => setOpenDoc(null)}>
              ← Back to docs
            </button>
          </div>
          <SendOutPanel
            target={{ type: "doc", repo: openDoc.repo, path: openDoc.path }}
            onProposalCreated={() => loadAuditTrail(openDoc.itemId)}
          />
          <FullPageDocViewer content={openDoc.content} title={openDoc.path} />
          <AgentThreadsSection itemType="doc" itemId={openDoc.itemId} />
        </div>
      );
    }
    return (
      <div>
        <div className="consus__section-lead">
          <button className="doc-back" onClick={() => setOpenDoc(null)}>
            ← Back to docs
          </button>
        </div>
        <SendOutPanel
          target={{ type: "doc", repo: openDoc.repo, path: openDoc.path }}
          onProposalCreated={() => loadAuditTrail(openDoc.itemId)}
        />
        {openDoc.format === "mmd" ? (
          <MmdDiagramView
            path={openDoc.path}
            content={openDoc.content}
            onProposeChange={proposeChange}
            pendingProposal={pendingProposalId !== null}
            proposalFailureReason={proposalFailureReason}
            auditEntries={auditEntries}
          />
        ) : (
          <DocRenderer
            format={openDoc.format}
            content={openDoc.content}
            onProposeChange={proposeChange}
            pendingProposal={pendingProposalId !== null}
            proposalFailureReason={proposalFailureReason}
            auditEntries={auditEntries}
          />
        )}
        <AgentThreadsSection
          itemType="doc"
          itemId={openDoc.itemId}
          anchors={openDoc.format === "md" ? docSectionAnchors(openDoc.content) : []}
        />
      </div>
    );
  }

  if (selectedFeature) {
    return <FeatureDetailView epic={selectedFeature.epic} docs={selectedFeature.docs} onBack={() => setSelectedFeature(null)} />;
  }

  return (
    <div>
      <div className="consus__section-lead">
        <h1>Docs</h1>
        <p>Generated briefs, PRDs, architecture, and plans — browsed by feature, rendered in-app.</p>
      </div>
      <DocSearch
        onSearch={handleSearch}
        results={searchResults?.filter((r) => inScope(r.repo)) ?? null}
        onOpen={open}
        error={searchError}
      />
      {searchResults === null ? (
        empty ? (
          <div className="empty">
            <strong>No docs indexed yet</strong>
            The doc scanner indexes each configured repo's <code>.pHive/planning</code> and <code>docs/</code>
            output. Run a scan or add a project to populate this.
          </div>
        ) : (
          <FeatureBrowser
            features={featureData.features}
            overview={featureData.overview}
            brand={featureData.brand}
            diagrams={featureData.diagrams}
            onSelectFeature={setSelectedFeature}
            onOpenDoc={open}
          />
        )
      ) : null}
    </div>
  );
}

/* ---------------------------------------------------------------- */
/* Section: Events (p14-5) — the UI over p14-3's event routes       */
/* ---------------------------------------------------------------- */

type EventSort = "detected_at" | "status" | "project";
type EventOrder = "asc" | "desc";
type EventViewMode = "active" | "archived";

const EVENT_STATUSES: EventStatus[] = ["new", "in_progress", "done", "dismissed"];

/**
 * p14-5: EventsSection owns the current project/status/sort/order filter
 * state, the active-vs-archived view mode, the fetched event list, the
 * scan-all trigger + its in-flight/error state, and which event (if any)
 * has its propose-composer open — matching ProjectsSection/DocsSection's
 * shape (local fetch state, a useCallback load function, filter-driven
 * re-fetch via useEffect). Filters default to unset (null) so the initial
 * load hits GET /api/events with no query params at all — a value only
 * joins the querystring once the operator has actually picked it.
 */
function EventsSection() {
  const [allEvents, setEvents] = useState<EventRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [allProjects, setProjects] = useState<string[] | null>(null);
  // PANT-960: only the selected client's repos, in the filter and the list.
  const { inScope } = useClientScope();
  const projects = useMemo(() => allProjects?.filter((p) => inScope(p)) ?? null, [allProjects, inScope]);
  const events = useMemo(() => allEvents?.filter((ev) => inScope(ev.project)) ?? null, [allEvents, inScope]);

  const [project, setProject] = useState<string | null>(null);
  const [status, setStatus] = useState<EventStatus | null>(null);
  const [sort, setSort] = useState<EventSort | null>(null);
  const [order, setOrder] = useState<EventOrder | null>(null);
  const [viewMode, setViewMode] = useState<EventViewMode>("active");
  // A project filter left over from another client would hide every event.
  useEffect(() => {
    if (project !== null && projects !== null && !projects.includes(project)) setProject(null);
  }, [project, projects]);

  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanWarning, setScanWarning] = useState<string | null>(null);

  const [statusError, setStatusError] = useState<string | null>(null);

  const [proposingEvent, setProposingEvent] = useState<EventRow | null>(null);
  const [proposeError, setProposeError] = useState<string | null>(null);

  // Reuses the existing GET /api/projects fetch pattern already in
  // ProjectsSection — a second independent fetch, matching how DocsSection
  // and ProjectsSection already each fetch overlapping data with no shared
  // cache (this story's own accepted low-severity risk).
  useEffect(() => {
    fetch("/api/projects")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((body) => setProjects(body.projects))
      .catch(() => {
        // best-effort — the project filter just degrades to "All projects
        // only" if this fails; it must never block the events list itself.
      });
  }, []);

  const load = useCallback(() => {
    setError(null);
    const params = new URLSearchParams();
    if (project) params.set("project", project);
    if (status) params.set("status", status);
    if (sort) params.set("sort", sort);
    if (order) params.set("order", order);
    const base = viewMode === "archived" ? "/api/events/history" : "/api/events";
    const qs = params.toString();

    fetch(qs ? `${base}?${qs}` : base)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(setEvents)
      .catch((e) => setError(e.message));
  }, [project, status, sort, order, viewMode]);

  useEffect(() => {
    load();
  }, [load]);

  async function handleStatusChange(id: string, nextStatus: EventStatus) {
    setStatusError(null);
    try {
      const res = await fetch(`/api/events/${encodeURIComponent(id)}/status`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: nextStatus }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}) as { error?: string });
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      const updated: EventRow = await res.json();
      // The row's own state updates in place with no full re-fetch required
      // — unless the status change moved it out of the view currently
      // showing (active -> archived, or archived -> active), in which case
      // it's optimistically removed so the operator doesn't have to
      // manually refresh to see it leave the queue.
      setEvents((prev) => {
        if (!prev) return prev;
        const stillBelongs = viewMode === "archived" ? updated.archived_at !== null : updated.archived_at === null;
        if (!stillBelongs) {
          return prev.filter((e) => e.id !== id);
        }
        return prev.map((e) => (e.id === id ? updated : e));
      });
    } catch (e) {
      setStatusError((e as Error).message);
    }
  }

  async function scanAll() {
    setScanning(true);
    setScanError(null);
    setScanWarning(null);
    try {
      const res = await fetch("/api/projects/scan-all", { method: "POST" });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}) as { error?: string });
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      const body: { results: Array<{ project: string; ok: boolean; error?: string }> } = await res.json();
      const failures = body.results.filter((r) => !r.ok);
      if (failures.length > 0) {
        setScanWarning(
          `Some projects failed to scan: ${failures
            .map((f) => `${f.project} (${f.error ?? "unknown error"})`)
            .join(", ")}`,
        );
      }
      load();
    } catch (e) {
      setScanError((e as Error).message);
    } finally {
      setScanning(false);
    }
  }

  function openPropose(event: EventRow) {
    setProposeError(null);
    setProposingEvent(event);
  }

  async function submitPropose(description: string) {
    if (!proposingEvent) return;
    setProposeError(null);
    try {
      const res = await fetch(`/api/events/${encodeURIComponent(proposingEvent.id)}/propose`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ description, requestedBy: "operator" }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}) as { error?: string });
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      setProposingEvent(null);
      load();
    } catch (e) {
      setProposeError((e as Error).message);
    }
  }

  if (error) return <p className="state state--err">Could not load events: {error}</p>;

  return (
    <div>
      <div className="consus__section-lead">
        <h1>Events</h1>
        <p>Detected doc changes and decisions needing review — scan a project, or wait for one to land here.</p>
      </div>

      <div className="project-actions">
        <button type="button" onClick={scanAll} disabled={scanning}>
          {scanning ? "Scanning…" : "Scan all projects"}
        </button>
        {scanError ? <p className="dv__err">{scanError}</p> : null}
        {scanWarning ? <p className="dv__warn">{scanWarning}</p> : null}
      </div>

      <div className="consus__nav" style={{ marginBottom: 18, marginLeft: 0 }}>
        <button
          className={`consus__nav-btn ${viewMode === "active" ? "consus__nav-btn--active" : ""}`}
          onClick={() => setViewMode("active")}
        >
          Active
        </button>
        <button
          className={`consus__nav-btn ${viewMode === "archived" ? "consus__nav-btn--active" : ""}`}
          onClick={() => setViewMode("archived")}
        >
          Archived
        </button>
      </div>

      <div className="events-filters">
        <label>
          Project
          <select
            aria-label="Filter by project"
            value={project ?? ""}
            onChange={(e) => setProject(e.target.value || null)}
          >
            <option value="">All projects</option>
            {(projects ?? []).map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </label>
        <label>
          Status
          <select
            aria-label="Filter by status"
            value={status ?? ""}
            onChange={(e) => setStatus((e.target.value || null) as EventStatus | null)}
          >
            <option value="">All statuses</option>
            {EVENT_STATUSES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <label>
          Sort by
          <select
            aria-label="Sort by"
            value={sort ?? ""}
            onChange={(e) => setSort((e.target.value || null) as EventSort | null)}
          >
            <option value="">Default (detected_at)</option>
            <option value="detected_at">Detected at</option>
            <option value="status">Status</option>
            <option value="project">Project</option>
          </select>
        </label>
        <label>
          Order
          <select
            aria-label="Sort order"
            value={order ?? ""}
            onChange={(e) => setOrder((e.target.value || null) as EventOrder | null)}
          >
            <option value="">Default (desc)</option>
            <option value="asc">Ascending</option>
            <option value="desc">Descending</option>
          </select>
        </label>
      </div>

      {statusError ? <p className="dv__err">{statusError}</p> : null}

      {events === null ? (
        <p className="state">Loading events…</p>
      ) : (
        <EventsList events={events} viewMode={viewMode} onStatusChange={handleStatusChange} onPropose={openPropose} />
      )}

      {proposingEvent ? (
        <EventProposeComposer
          event={proposingEvent}
          onCancel={() => {
            setProposingEvent(null);
            setProposeError(null);
          }}
          onSubmit={submitPropose}
          error={proposeError}
        />
      ) : null}
    </div>
  );
}

/* ---------------------------------------------------------------- */
/* First-run onboarding (s3, phase6)                                */
/* ---------------------------------------------------------------- */

/**
 * s3 (phase6): shown instead of the normal tab shell when there's nothing
 * ingested anywhere yet (no docs, no KB entries, no decisions) — a fresh
 * install otherwise just shows empty tabs with no explanation.
 */
/**
 * consus-phase28 follow-up: this screen originally assumed exactly one
 * project always exists — a repo-local, self-hosted-Consus dev-mode
 * assumption baked in before consus-phase25-project-registration-ux added
 * real multi-project registration. In that older world,
 * loadProjectRegistry()'s fallback self-registered `{ consus: cwd() }`, so
 * a hardcoded POST /api/projects/consus/ingest button was always valid.
 * The packaged desktop app (consus-phase26-desktop-app) starts with a
 * genuinely empty project registry — no "consus" project exists at all —
 * so that button 404'd with no recourse: a real dead-end first-run screen,
 * confirmed live against a fresh install (empty registry, hardcoded ingest
 * target both present, the actual bug).
 *
 * Fixed by branching on whether any project is registered yet:
 *  - Zero projects: this is a fresh install (or a repo with none
 *    registered) — offer real project registration (AddProjectForm, which
 *    already supports typing a path, picking a zero-config discovered
 *    candidate, or browsing the filesystem interactively) rather than
 *    assuming a project named "consus" exists.
 *  - Exactly one project already registered (the original self-hosted
 *    dev-mode shape) but its docs/KB are still empty: keep the one-click
 *    ingest flow, now targeting that project's real name instead of a
 *    hardcoded literal.
 */
function OnboardingScreen({
  projects,
  onIngested,
}: {
  projects: string[];
  onIngested: () => void;
}) {
  const [ingesting, setIngesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [addingProject, setAddingProject] = useState(false);
  const [addProjectError, setAddProjectError] = useState<string | null>(null);

  async function ingest(projectName: string) {
    setIngesting(true);
    setError(null);
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(projectName)}/ingest`, { method: "POST" });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}) as { error?: string });
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      onIngested();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setIngesting(false);
    }
  }

  async function registerProject(name: string, path: string) {
    setAddingProject(true);
    setAddProjectError(null);
    try {
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, path }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}) as { error?: string });
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      onIngested();
    } catch (e) {
      setAddProjectError((e as Error).message);
    } finally {
      setAddingProject(false);
    }
  }

  return (
    <div className="onboarding">
      <span className="onboarding__mark">
        <MastheadMark size={36} />
      </span>
      <h1>Consus</h1>
      <p className="onboarding__lede">
        A knowledgebase, graph, and file editor for any repo's decisions, docs, and architecture —
        plus a surface to work through them with an agent harness.
      </p>

      {projects.length === 0 ? (
        <section className="onboarding__step">
          <h2>Point Consus at a repo</h2>
          <p>
            No project is registered yet. Name it and point it at a repo path on disk — typed
            directly, picked from a zero-config discovered candidate, or found by browsing the
            filesystem — and it's scanned immediately.
          </p>
          <AddProjectForm onSubmit={registerProject} submitting={addingProject} error={addProjectError} />
        </section>
      ) : (
        <section className="onboarding__step">
          <h2>Ingest repo</h2>
          <p>Pull {projects[0]}'s generated docs, architecture, and diagrams into Consus's own store.</p>
          <button type="button" onClick={() => ingest(projects[0])} disabled={ingesting}>
            {ingesting ? "Ingesting…" : "Ingest repo to create initial knowledge base"}
          </button>
          {error ? <p className="dv__err">{error}</p> : null}
        </section>
      )}

      <section className="onboarding__step">
        <h2>Install into harness</h2>
        <p>
          Run <code>npm run agent:init</code> to install Consus's agent-facing skill into both
          Claude Code (<code>~/.claude/skills/</code>) and Codex CLI (<code>~/.codex/skills/</code>,
          or <code>$CODEX_HOME/skills/</code> when set) — any Claude Code or Codex CLI session on
          this machine can then read Consus's open-decision queue and submit verdicts directly. An
          operator with only one harness installed sees that one updated and the other reported as
          not detected, not an error; pass <code>--harness claude</code> or{" "}
          <code>--harness codex</code> to install into just one. See{" "}
          <code>skills/consus/SKILL.md</code> for the full contract. Idempotent, safe to re-run
          any time (<code>npm run agent:status</code> checks without installing).
        </p>
      </section>

      <section className="onboarding__step">
        <h2>Interact with plugin-hive</h2>
        <p>
          Deeper integration with plugin-hive's own planning and execution loop is on the
          roadmap — for now, Consus stands entirely on its own.
        </p>
      </section>
    </div>
  );
}

/* ---------------------------------------------------------------- */
/* App shell                                                        */
/* ---------------------------------------------------------------- */

/** PANT-960: the client scope (header switcher) wraps the whole app so every
 *  section reads the same selected client. */
export function App() {
  return (
    <ClientScopeProvider>
      <AppContent />
      {/* Under Pantheon: asks for the operator token once, on the first refused action (shell/operatorSession.ts). */}
      <OperatorSignInDialog />
      {/* PANT-3299: one recording at a time, outside every list so nothing else on the page can stop it. */}
      <RecordingBar />
    </ClientScopeProvider>
  );
}

/** Points `?selected=` at a decision before the Decisions tab mounts, which
 *  is where useSelectedDecisionId reads it. */
function selectDecisionInUrl(id: string): void {
  const params = new URLSearchParams(window.location.search);
  params.set("selected", id);
  // A leftover ?survey= would win over the decision.
  params.delete("survey");
  window.history.replaceState(window.history.state, "", `${window.location.pathname}?${params.toString()}${window.location.hash}`);
}

function AppContent() {
  const [tab, setTab] = useTabRoute();
  // PANT-960: the project an inbox entry jumped to, opened by ProjectsSection.
  const [projectFocus, setProjectFocus] = useState<string | null>(null);
  const { inScope, setClient } = useClientScope();
  const [decisions, setDecisions] = useState<DecisionItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [onboardingCheck, setOnboardingCheck] = useState<{ docsEmpty: boolean; kbEmpty: boolean } | null>(null);
  const [onboardingProjects, setOnboardingProjects] = useState<string[]>([]);
  // s1 (consus-phase18): resolves/persists the operator's skin choice and
  // applies [data-skin] to the document root — mounted once, here, so the
  // skin backdrop/chrome below and the picker in the masthead always agree.
  const { skin } = useSkinPreference();

  const reload = useCallback(() => {
    fetch("/api/decisions?all=1")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(setDecisions)
      .catch((e) => setError(e.message));
  }, []);

  const checkOnboarding = useCallback(() => {
    Promise.all([
      fetch("/api/docs").then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))),
      fetch("/api/kb-entries").then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))),
      // consus-phase28 follow-up: the onboarding screen needs to know
      // whether ANY project is registered at all — a genuinely empty
      // registry (a fresh desktop-app install) needs a real "register a
      // project" flow, not the single-project self-host assumption the
      // rest of this check was originally built around.
      fetch("/api/projects").then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))),
    ])
      .then(([docs, kbEntries, projectsBody]) => {
        setOnboardingCheck({
          docsEmpty: docsAreEmpty(docs as GroupedDocs),
          kbEmpty: Array.isArray(kbEntries) ? kbEntries.length === 0 : true,
        });
        setOnboardingProjects((projectsBody as { projects: string[] }).projects ?? []);
      })
      .catch(() => {
        // best-effort — a failed check must never block the app; assume not first-run
        setOnboardingCheck({ docsEmpty: false, kbEmpty: false });
      });
  }, []);

  useEffect(() => {
    reload();
    checkOnboarding();
  }, [reload, checkOnboarding]);

  const openCount = decisions?.filter((d) => !d.decided_at && inScope(d.source_repo)).length ?? 0;

  function selectTab(next: Tab) {
    setProjectFocus(null);
    setTab(next);
  }

  // Opening an inbox entry switches to its client (or "All clients" when it
  // has none, which is the only scope that shows it), then to the item.
  function openInboxEntry(entry: InboxEntry) {
    setClient(entry.client);
    if (entry.isDecision) {
      selectDecisionInUrl(entry.itemId);
      selectTab("decisions");
    } else if (entry.repo) {
      setTab("projects");
      setProjectFocus(entry.repo);
    }
  }

  const isFirstRun =
    onboardingCheck !== null &&
    decisions !== null &&
    onboardingCheck.docsEmpty &&
    onboardingCheck.kbEmpty &&
    decisions.length === 0;

  const navActions = useMemo(
    () =>
      TABS.map((t) => ({
        id: `go:${t.id}`,
        label: `Go to ${t.label}`,
        run: () => {
          setProjectFocus(null);
          setTab(t.id);
        },
      })),
    [setTab],
  );
  const booting = !error && (onboardingCheck === null || decisions === null);

  if (!booting && isFirstRun) {
    return (
      <div className="consus">
        <SkinBackdrop skin={skin} />
        <OnboardingScreen
          projects={onboardingProjects}
          onIngested={() => {
            reload();
            checkOnboarding();
          }}
        />
      </div>
    );
  }

  return (
    <div className="consus">
      <SkinBackdrop skin={skin} />
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="consus__masthead">
        <a
          className="consus__brand"
          href={pathForTab("decisions")}
          aria-label="Consus, go to Decisions"
          onClick={(e) => {
            e.preventDefault();
            selectTab("decisions");
          }}
        >
          {skin === "harness" ? <HarnessWindowDots /> : null}
          <span className="consus__brand-mark">
            <MastheadMark size={30} />
          </span>
          <span className="consus__brand-name">Consus</span>
          <span className="consus__brand-sub">decisions &amp; knowledge</span>
        </a>
        <nav className="consus__nav" aria-label="Sections">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              className={`consus__nav-btn ${tab === t.id ? "consus__nav-btn--active" : ""}`}
              aria-current={tab === t.id ? "page" : undefined}
              onClick={() => selectTab(t.id)}
            >
              <Icon name={t.id} />
              <span className="consus__nav-label">{t.label}</span>
              {t.id === "decisions" && openCount > 0 ? (
                <span key={openCount} className="consus__nav-count" aria-label={`${openCount} open`}>
                  {openCount}
                </span>
              ) : null}
            </button>
          ))}
        </nav>
        <div className="consus__tools">
          {/* s4 (consus-phase18): universal across all skins, mounted once here so ⌘K/Ctrl+K works
              regardless of which tab or skin is active. */}
          <CommandPalette extraActions={navActions} />
          <OperatorSessionButton />
          <DisplayMenu />
        </div>
      </header>

      {/* s1 (consus-phase19): visible on every tab regardless of which is active. */}
      <HarnessConnectBanner />

      <main id="main" tabIndex={-1} className="consus__main">
        {error ? (
          <div className="empty empty--error" role="alert">
            <strong>Could not load decisions</strong>
            {error}. Check that the Consus server is running, then{" "}
            <button type="button" onClick={() => window.location.reload()}>
              try again
            </button>
            .
          </div>
        ) : null}
        {booting ? <ShellSkeleton /> : null}
        {!booting ? (
          <div key={tab} className="view-enter">
            {tab === "decisions" ? <DecisionsSection decisions={decisions} reload={reload} /> : null}
            {tab === "inbox" ? <InboxSection onOpen={openInboxEntry} /> : null}
            {tab === "projects" ? (
              <ProjectsSection key={projectFocus ?? ""} initialProject={projectFocus} decisions={decisions} />
            ) : null}
            {tab === "kb" ? <KbSection /> : null}
            {tab === "docs" ? <DocsSection /> : null}
            {tab === "events" ? <EventsSection /> : null}
          </div>
        ) : null}
      </main>
    </div>
  );
}

/** Painted instead of a bare "Loading…" so the masthead and nav are there from the first frame. */
function ShellSkeleton() {
  return (
    <div className="skeleton" role="status" aria-live="polite" aria-busy="true">
      <span className="visually-hidden">Loading Consus…</span>
      <div className="skeleton__bar skeleton__bar--title" />
      <div className="skeleton__bar skeleton__bar--line" />
      <div className="skeleton__grid">
        <div className="skeleton__card" />
        <div className="skeleton__card skeleton__card--wide" />
      </div>
    </div>
  );
}
