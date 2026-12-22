/**
 * CORRECTED against the real dostal:decision-request/v1 spec (found in the
 * pre-existing mdostal/delphi repo's docs/decision-request-format.md) —
 * options A-Z with tradeoffs, a required `recommended` letter.
 */

export interface DecisionOption {
  id: string;
  title: string;
  tradeoffs: string;
}

export interface DecisionDocPointer {
  repo: string;
  path: string;
  ref?: string;
}

export interface ResearchSection {
  title: string;
  body: string;
  sources?: string[];
}

export interface DecisionPayload {
  version: "dostal:decision-request/v1";
  title: string;
  context: string;
  options: DecisionOption[];
  recommended: string;
  diagram?: boolean;
  doc?: DecisionDocPointer;
  research?: ResearchSection[];
}

export interface FeatureOption {
  id: string;
  name: string;
  description: string;
  default?: boolean;
}

export interface FeatureSelectionPayload {
  version: "dostal:feature-selection/v1";
  title: string;
  context: string;
  features: FeatureOption[];
  research?: ResearchSection[];
}

/**
 * dostal:edit-proposal/v1 (s4-edit-and-cba-answer-shapes) — a diff-styled
 * proposed-change view. `original`/`proposed` are plain text; the renderer
 * computes the line diff itself rather than trusting a caller-supplied diff
 * blob.
 */
export interface EditProposalPayload {
  version: "dostal:edit-proposal/v1";
  title: string;
  context: string;
  original: string;
  proposed: string;
  research?: ResearchSection[];
}

/**
 * dostal:cba/v1 (s4-edit-and-cba-answer-shapes) — user-confirmed minimal
 * schema, rendered as a structured comparison table only (NOT a
 * computation/recommendation engine).
 */
export interface CbaOption {
  option: string;
  cost: string;
  benefit: string;
  notes?: string;
}

export interface CbaPayload {
  version: "dostal:cba/v1";
  title: string;
  context: string;
  options: CbaOption[];
  research?: ResearchSection[];
}

/**
 * dostal:free-text/v1 (s5-freetext-rating-ranking-answer-shapes) — an
 * open-ended free-text response.
 */
export interface FreeTextPayload {
  version: "dostal:free-text/v1";
  title: string;
  context: string;
  prompt: string;
  research?: ResearchSection[];
}

/**
 * dostal:rating/v1 (s5-freetext-rating-ranking-answer-shapes) — a
 * numeric/star rating scale. `labels` optionally maps individual scale
 * values to a human-readable label, e.g. `{ 1: "Poor", 5: "Excellent" }`.
 */
export interface RatingScaleConfig {
  min: number;
  max: number;
  labels?: Record<number, string>;
}

export interface RatingPayload {
  version: "dostal:rating/v1";
  title: string;
  context: string;
  prompt: string;
  scale: RatingScaleConfig;
  research?: ResearchSection[];
}

/**
 * dostal:ranking/v1 (s5-freetext-rating-ranking-answer-shapes) — a
 * drag-to-reorder ranking of a fixed item list.
 */
export interface RankingItem {
  id: string;
  label: string;
}

export interface RankingPayload {
  version: "dostal:ranking/v1";
  title: string;
  context: string;
  prompt: string;
  items: RankingItem[];
  research?: ResearchSection[];
}

/**
 * dostal:concept-selection/v1 (s2-concept-selection-answer-shape) —
 * deliberately generalized ("pick one of N named options, each with a
 * visual preview"), not logo-specific, so any future design decision of
 * this shape reuses this payload type instead of a new one being defined.
 * `preview` is a discriminated union on `kind` so a future "image" variant
 * is additive, not a breaking change to this shape.
 *
 * SECURITY: `preview.markup` is raw SVG markup rendered via
 * dangerouslySetInnerHTML by the ConceptSelection renderer. It must only
 * ever come from server/operator-authored content — never end-user input.
 */
export interface ConceptSvgPreview {
  kind: "svg";
  markup: string;
}

export type ConceptPreview = ConceptSvgPreview;

export interface Concept {
  id: string;
  name: string;
  description: string;
  preview: ConceptPreview;
}

export interface ConceptSelectionPayload {
  version: "dostal:concept-selection/v1";
  title: string;
  context: string;
  concepts: Concept[];
  research?: ResearchSection[];
}

/**
 * PANT-3297 (consus#230): a proposal the operator answers with Agree,
 * Disagree or Talk about it. `then` says what happens if they agree, and
 * Agree approves only that. The answer is not a verdict: it goes through
 * PUT /api/decisions/:id/answer, never POST .../verdict.
 */
export interface ProposalPayload {
  version: "dostal:proposal/v1";
  title: string;
  context: string;
  then: string;
  research?: ResearchSection[];
}

/**
 * Every decision_payload shape a real `items` row can carry, in one place.
 * Found live (consus-phase29-brand-decision-review, immediately after
 * shipping the 8th payload type): App.tsx's own `DecisionItem` interface
 * had been typed with just the bare `DecisionPayload` (decision-request/v1)
 * this whole time, even after `feature-selection/v1` through
 * `concept-selection/v1` were added over several phases — so
 * `payload.options.find(...)` compiled fine but threw
 * "Cannot read properties of undefined (reading 'find')" at runtime for
 * every other payload type, the moment one actually reached that render
 * path in a live session (a concept-selection decision, the first of its
 * kind to ever be opened there). Use this type anywhere a decision item's
 * payload is handled generically instead of re-typing the union or
 * (as happened here) silently narrowing it back to one variant.
 */
export type AnyDecisionPayload =
  | DecisionPayload
  | FeatureSelectionPayload
  | EditProposalPayload
  | CbaPayload
  | FreeTextPayload
  | RatingPayload
  | RankingPayload
  | ConceptSelectionPayload
  | ProposalPayload;

export type Verdict =
  | { kind: "accepted" }
  | { kind: "option_chosen"; optionId: string }
  | { kind: "mix"; optionIds: string[]; why: string }
  | { kind: "rejected_iteration_requested"; commentary: string }
  | { kind: "features_selected"; selected: string[] }
  | { kind: "text_response"; text: string }
  | { kind: "rated"; value: number }
  | { kind: "ranked"; order: string[] }
  | { kind: "concept_selected"; conceptId: string };
