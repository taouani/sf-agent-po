// Backlogs: the Product Owner agent's epics and stories, how they read as Markdown and in Jira
// (Atlassian Document Format), the quality check, and how a backlog the agent wrote is masked
// before it is saved. Every function here works on the masked backlog; the real values are put
// back only for the write to Jira (jira.ts).

import type { ContextRepository, Masker, Requirement, SourceDocument } from "@sf-agent-po/core";
import { z } from "zod";
import { BUILD_LAYERS, type LayerId } from "./agents/build-order.js";
import { hash, saveArtifact, type Artifact } from "./artifacts.js";
import { checkRules, languageFinding, type OutputLanguage } from "./checks.js";
import { label, table } from "./design/render.js";
import type { DiagramGraph } from "@sf-agent-po/connectors";

const localId = z
  .string()
  .regex(/^[A-Za-z][\w-]{0,31}$/, "use a short id such as E1 or S1-2")
  .describe("Stable id within this backlog, e.g. E1 for an epic, S1 for a story. Keep it unchanged across versions.");

const jiraKey = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]+-\d+$/, "must be a Jira issue key such as PORT-12")
  .optional()
  .describe("Existing Jira issue this item revises. Leave empty for new items.");

/** Context document ids, as the context tools give them: nothing else (a name, a note) fits. */
const sourceIds = z.array(z.string().regex(/^doc-[0-9a-f]{10}$/, "use a context document id such as doc-1a2b3c4d5e")).optional();

/** The confirmed requirements an item delivers, by their ids (R1, R2...): the traceability links. */
const requirementIds = z
  .array(z.string().regex(/^R[1-9]\d{0,5}$/, "use requirement ids such as R1"))
  .max(40)
  .optional();

const labels = z.array(z.string().regex(/^\S+$/, "Jira labels cannot contain spaces")).optional();

export const PRIORITIES = ["must", "should", "could", "wont"] as const;

/** The Salesforce build order's layers, by id (agents/build-order.ts). */
export const LAYERS = BUILD_LAYERS.map((l) => l.id) as [LayerId, ...LayerId[]];

/** A metadata component a story builds or uses: its API name, or the id the high-level design gives it. */
const componentRefs = z
  .array(z.string().trim().min(1).max(200))
  .max(40)
  .optional();

/**
 * A story this one depends on: its id and why, or its id alone. The object comes first: an
 * answer's object with a missing reason is then told so, not that it should be a string.
 */
export const dependencySchema = z.union([
  z.strictObject({
    id: localId,
    reason: z.string({ message: "give why the story waits for it" }).min(3).max(300).describe('Why, e.g. "creates Renewal_Date__c".'),
  }),
  localId,
]);
export type Dependency = z.infer<typeof dependencySchema>;

export const acceptanceCriterionSchema = z.object({
  given: z.string().min(1),
  when: z.string().min(1),
  then: z.string().min(1),
});

export const storySchema = z.object({
  id: localId,
  type: z
    .enum(["story", "spike", "enabler"])
    .default("story")
    .describe("A spike is a time-boxed investigation that answers an open question. An enabler builds what other stories need (an object and its fields, a permission set group), with no end-user value of its own."),
  layer: z.enum(LAYERS).optional().describe(`The layer of the Salesforce build order the story builds in: ${LAYERS.join(", ")}.`),
  summary: z.string().min(5).max(255),
  persona: z.string().min(2).describe('Who benefits, e.g. "Renewals agent" or "Policyholder".'),
  want: z.string().min(3).describe('The "I want" part of the story.'),
  benefit: z.string().min(3).describe('The "so that" part of the story.'),
  acceptanceCriteria: z.array(acceptanceCriterionSchema).min(1),
  nonFunctional: z.array(z.string()).optional().describe("Security, performance, compliance or other constraints on this story."),
  technicalNotes: z.string().optional().describe("Pointers to the design, e.g. the components involved. Not a full design."),
  priority: z.enum(PRIORITIES).optional().describe("MoSCoW priority."),
  storyPoints: z.number().int().positive().optional(),
  labels,
  builds: componentRefs.describe('Components the story creates or changes, by API name ("Policy__c.Renewal_Date__c", "Policy_Renewal") or design id ("A1").'),
  uses: componentRefs.describe("Components the story relies on and does not change, named as in builds."),
  dependsOn: z
    .array(dependencySchema)
    .optional()
    .describe('Stories that must be done first, because they build what this story uses: "S3", or {"id": "S3", "reason": "creates Renewal_Date__c"}.'),
  requirementIds: requirementIds.describe("Ids of the confirmed requirements this story delivers, such as R1."),
  sourceIds: sourceIds.describe("Context document ids this story comes from."),
  jiraKey,
});

/** A decision the Product Owner took or the inputs record, published with the requirements and open points. */
export const decisionSchema = z.object({
  id: z.string().regex(/^D[1-9]\d{0,3}$/, "use a decision id such as D1"),
  title: z.string().min(3).max(300).describe('What was decided about, e.g. "Renewal reminders channel".'),
  choice: z.string().min(2).max(500).describe("What was decided."),
  reason: z.string().min(3).max(1_000).optional().describe("Why."),
  options: z.array(z.string().min(1).max(500)).max(6).optional().describe("The options considered, the choice among them."),
  owner: z.string().min(1).max(120).optional().describe('The role who took it, e.g. "Business owner".'),
  requirementIds: requirementIds.describe("Ids of the confirmed requirements it concerns, such as R1."),
  sourceIds: sourceIds.describe("Context document ids that record it."),
});

export const epicSchema = z.object({
  id: localId,
  summary: z.string().min(5).max(255),
  outcome: z.string().min(10).describe("The business outcome the epic delivers."),
  successMetrics: z.array(z.string()).optional(),
  scopeNotes: z.string().optional().describe("What is in and out of scope."),
  priority: z.enum(PRIORITIES).optional(),
  labels,
  dependsOn: z.array(localId).optional().describe("Ids of the epics whose stories this epic's stories need: listed before it."),
  requirementIds: requirementIds.describe("Ids of the confirmed requirements the epic's stories deliver, such as R1."),
  sourceIds,
  jiraKey,
  stories: z.array(storySchema),
});

export const backlogSchema = z.object({
  title: z.string().min(3),
  summary: z.string().optional().describe("A short overview for stakeholders."),
  epics: z.array(epicSchema).min(1),
  assumptions: z.array(z.string()).optional(),
  openQuestions: z
    .array(z.object({ question: z.string().min(3), owner: z.string().optional(), sourceIds }))
    .optional(),
  gaps: z
    .array(z.object({ requirementId: z.string().regex(/^R[1-9]\d{0,5}$/, "use a requirement id such as R1"), reason: z.string().min(3) }))
    .optional()
    .describe("Confirmed requirements no story delivers, each with the reason: out of scope, or waiting on an open question."),
  decisions: z
    .array(decisionSchema)
    .max(40)
    .optional()
    .describe("Decisions taken for this backlog (scope, priority, approach, a choice between options), each with its reason."),
  sequence: z
    .array(localId)
    .optional()
    .describe("Set by the server: the story ids in build order, each after the stories it depends on. Leave it out."),
});

export type Backlog = z.infer<typeof backlogSchema>;
export type Epic = z.infer<typeof epicSchema>;
export type Story = z.infer<typeof storySchema>;
export type Decision = z.infer<typeof decisionSchema>;

export function allStories(backlog: Backlog): { epic: Epic; story: Story }[] {
  return backlog.epics.flatMap((epic) => epic.stories.map((story) => ({ epic, story })));
}

/** The ids of the stories a story depends on, once each. */
export function dependencyIds(s: Pick<Story, "dependsOn">): string[] {
  return [...new Set((s.dependsOn ?? []).map((d) => (typeof d === "string" ? d : d.id)))];
}

/** Why a story depends on another, when it says. */
export function dependencyReason(s: Pick<Story, "dependsOn">, id: string): string | undefined {
  for (const d of s.dependsOn ?? []) if (typeof d !== "string" && d.id === id) return d.reason;
  return undefined;
}

export function userStoryText(s: Story): string {
  return `As a ${s.persona}, I want ${s.want}, so that ${s.benefit}.`;
}

/**
 * Calls `f` on every free-text field of a backlog, in a fixed order, and returns the backlog
 * with what it returned. Ids, Jira keys, source ids and dependencies are structure, not text.
 */
export function mapBacklogText(backlog: Backlog, f: (text: string) => string): Backlog {
  const opt = (t: string | undefined) => (t === undefined ? undefined : f(t));
  const list = (l: string[] | undefined) => l?.map(f);
  return {
    ...backlog,
    title: f(backlog.title),
    summary: opt(backlog.summary),
    epics: backlog.epics.map((e) => ({
      ...e,
      summary: f(e.summary),
      outcome: f(e.outcome),
      successMetrics: list(e.successMetrics),
      scopeNotes: opt(e.scopeNotes),
      labels: list(e.labels),
      stories: e.stories.map((s) => ({
        ...s,
        summary: f(s.summary),
        persona: f(s.persona),
        want: f(s.want),
        benefit: f(s.benefit),
        acceptanceCriteria: s.acceptanceCriteria.map((ac) => ({ given: f(ac.given), when: f(ac.when), then: f(ac.then) })),
        nonFunctional: list(s.nonFunctional),
        technicalNotes: opt(s.technicalNotes),
        labels: list(s.labels),
        builds: list(s.builds),
        uses: list(s.uses),
        dependsOn: s.dependsOn?.map((d) => (typeof d === "string" ? d : { ...d, reason: f(d.reason) })),
      })),
    })),
    assumptions: list(backlog.assumptions),
    openQuestions: backlog.openQuestions?.map((q) => ({ ...q, question: f(q.question), owner: opt(q.owner) })),
    gaps: backlog.gaps?.map((g) => ({ ...g, reason: f(g.reason) })),
    decisions: backlog.decisions?.map((d) => ({ ...d, title: f(d.title), choice: f(d.choice), reason: opt(d.reason), options: list(d.options), owner: opt(d.owner) })),
  };
}

/**
 * Masks what the agent wrote in clear in every text field (Masker.maskOutputs, with one run of
 * the detection for all fields but the title), keeping its pseudonyms.
 */
export async function maskBacklog(masker: Masker, context: string, backlog: Backlog): Promise<{ backlog: Backlog; hidden: number }> {
  // The title is masked alone: it names the artifact, so it must not depend on the other fields.
  const title = await masker.maskOutput(context, backlog.title);
  const rest = await maskBacklogFields(masker, context, backlog);
  const hidden = rest.hidden + Object.values(title.report.counts).reduce((a, b) => a + b, 0);
  return { backlog: { ...rest.backlog, title: title.text }, hidden };
}

/** Masks every text field but the title, in one run of the detection. */
export async function maskBacklogFields(masker: Masker, context: string, backlog: Backlog): Promise<{ backlog: Backlog; hidden: number }> {
  const texts: string[] = [];
  mapBacklogText(backlog, (t) => (texts.push(t), t));
  const unique = [...new Set(texts.slice(1))];
  if (!unique.length) return { backlog, hidden: 0 };
  const out = await masker.maskOutputs(context, unique);
  const byText = new Map(unique.map((t, i) => [t, out.texts[i]!]));
  const hidden = Object.values(out.report.counts).reduce((a, b) => a + b, 0);
  let first = true;
  return { backlog: mapBacklogText(backlog, (t) => (first ? ((first = false), t) : byText.get(t)!)), hidden };
}

/**
 * The stories in build order: each after the stories it depends on; among those ready, the
 * earlier epic first, then the earlier layer, then the order written. Won't-have stories are
 * not built; a cycle (an error of the check) is broken at its best-placed story.
 */
export function buildSequence(backlog: Backlog): string[] {
  const live = allStories(backlog).filter(({ epic, story }) => !isWont(epic, story));
  const ids = new Set(live.map(({ story }) => story.id));
  const rank = new Map(
    live.map(({ epic, story }, i) => [story.id, [backlog.epics.indexOf(epic), story.layer ? LAYERS.indexOf(story.layer) : LAYERS.length, i] as const]),
  );
  const before = (a: string, b: string) => {
    const [x, y] = [rank.get(a)!, rank.get(b)!];
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
  };
  const waiting = new Map(live.map(({ story }) => [story.id, new Set(dependencyIds(story).filter((d) => d !== story.id && ids.has(d)))]));
  const out: string[] = [];
  while (waiting.size) {
    const ready = [...waiting].filter(([, deps]) => !deps.size).map(([id]) => id);
    // A cycle (an error of the check) is broken at its best-placed story, so what waits for it still comes after.
    const next = (ready.length ? ready : [...waiting.keys()]).sort(before)[0]!;
    out.push(next);
    waiting.delete(next);
    for (const deps of waiting.values()) deps.delete(next);
  }
  return out;
}

/** Whether a backlog says where its stories stand in the build order: then the server keeps it in that order. */
const hasLayers = (backlog: Backlog) => allStories(backlog).some(({ story }) => story.layer);

/** The backlog with its sequence, and each epic's stories in it (won't-have ones last, as written). */
export function inBuildOrder(backlog: Backlog): Backlog {
  if (!hasLayers(backlog)) {
    // A sequence the backlog no longer supports (given by hand, or kept from a version with layers) is dropped.
    if (!backlog.sequence) return backlog;
    const { sequence: _, ...rest } = backlog;
    return rest;
  }
  const sequence = buildSequence(backlog);
  const at = new Map(sequence.map((id, i) => [id, i]));
  const place = (s: Story) => at.get(s.id) ?? Number.MAX_SAFE_INTEGER;
  return {
    ...backlog,
    epics: backlog.epics.map((e) => ({ ...e, stories: e.stories.map((s, i) => ({ s, i })).sort((a, b) => place(a.s) - place(b.s) || a.i - b.i).map(({ s }) => s) })),
    sequence,
  };
}

/** Saves a masked backlog as a versioned artifact: a new version when its content changed. A backlog with layers is kept in build order. */
export function saveBacklog(contexts: ContextRepository, context: string, given: Backlog): Artifact {
  const backlog = inBuildOrder(given);
  const sourceIds = [...new Set(backlog.epics.flatMap((e) => [...(e.sourceIds ?? []), ...e.stories.flatMap((s) => s.sourceIds ?? [])]))];
  return saveArtifact(contexts, context, {
    kind: "backlog",
    title: backlog.title,
    content: backlogToMarkdown(backlog),
    sourceIds,
    extra: { backlog },
    fingerprint: hash(JSON.stringify(backlog)),
  });
}

const PRIORITY_LABEL: Record<(typeof PRIORITIES)[number], string> = { must: "Must have", should: "Should have", could: "Could have", wont: "Won't have (this time)" };

/** Renders the backlog as Markdown: what the Solution Architect agent reads. */
export function backlogToMarkdown(backlog: Backlog): string {
  const out: string[] = [`# ${backlog.title}`, ""];
  if (backlog.summary) out.push(backlog.summary, "");
  if (backlog.sequence?.length) {
    out.push("## Build order", "", buildOrderTable(backlog), "");
    const graph = backlogDiagrams(backlog)["build-order"];
    if (graph) out.push("What each story waits for, from left to right:", "", mermaidFlow(graph, "build-order"), "");
  }
  for (const epic of backlog.epics) {
    out.push(`## ${epic.id}: ${epic.summary}`, "", `**Outcome:** ${epic.outcome}`, "");
    if (epic.priority) out.push(`**Priority:** ${PRIORITY_LABEL[epic.priority]}`, "");
    if (epic.successMetrics?.length) out.push("**Success metrics:**", ...epic.successMetrics.map((m) => `- ${m}`), "");
    if (epic.scopeNotes) out.push(`**Scope:** ${epic.scopeNotes}`, "");
    if (epic.dependsOn?.length) out.push(`Depends on: ${epic.dependsOn.map((id) => epicName(backlog, id)).join(", ")}`, "");
    if (epic.requirementIds?.length) out.push(`Requirements: ${epic.requirementIds.join(", ")}`, "");
    if (epic.sourceIds?.length) out.push(`Sources: ${epic.sourceIds.join(", ")}`, "");
    for (const s of epic.stories) {
      out.push(`### ${s.id}: ${s.summary}${s.type === "spike" || s.type === "enabler" ? ` (${s.type})` : ""}`, "", userStoryText(s), "");
      const facts = [
        s.layer ? `Layer: ${layerName(s.layer)}` : undefined,
        s.priority ? `Priority: ${PRIORITY_LABEL[s.priority]}` : undefined,
        s.storyPoints ? `Story points: ${s.storyPoints}` : undefined,
        s.requirementIds?.length ? `Requirements: ${s.requirementIds.join(", ")}` : undefined,
        s.sourceIds?.length ? `Sources: ${s.sourceIds.join(", ")}` : undefined,
      ].filter(Boolean);
      if (facts.length) out.push(facts.join(" · "), "");
      if (s.builds?.length) out.push(`**Builds:** ${s.builds.join(", ")}`, "");
      if (s.uses?.length) out.push(`**Uses:** ${s.uses.join(", ")}`, "");
      const deps = dependencyIds(s);
      if (deps.length) out.push("**Depends on**", ...deps.map((id) => `- ${dependencyLine(backlog, s, id)}`), "");
      out.push("**Acceptance criteria**", "");
      s.acceptanceCriteria.forEach((ac, i) => out.push(`${i + 1}. **Given** ${ac.given} **when** ${ac.when} **then** ${ac.then}`));
      out.push("");
      if (s.nonFunctional?.length) out.push("**Non-functional**", ...s.nonFunctional.map((n) => `- ${n}`), "");
      if (s.technicalNotes) out.push(`**Technical notes:** ${s.technicalNotes}`, "");
    }
  }
  if (backlog.decisions?.length) out.push("## Decisions", ...backlog.decisions.map(decisionLine), "");
  if (backlog.assumptions?.length) out.push("## Assumptions", ...backlog.assumptions.map((a) => `- ${a}`), "");
  if (backlog.openQuestions?.length) {
    out.push("## Open questions", ...backlog.openQuestions.map((q) => `- ${q.question}${q.owner ? ` (owner: ${q.owner})` : ""}`), "");
  }
  if (backlog.gaps?.length) out.push("## Requirements not delivered", ...backlog.gaps.map((g) => `- ${g.requirementId}: ${g.reason}`), "");
  return out.join("\n").trimEnd() + "\n";
}

/** Above this many stories, the build order diagram would be too wide to read: the table stays. */
export const MAX_DIAGRAM_STORIES = 60;

/**
 * The backlog's diagrams by the name its Mermaid blocks carry: "build-order", the stories in
 * sequence with an arrow from each to the stories that wait for it, laid out from left to right.
 * Only the stories with a dependency, either way, are drawn.
 */
export function backlogDiagrams(backlog: Backlog): Record<string, DiagramGraph> {
  const where = new Map(allStories(backlog).map(({ story }) => [story.id, story]));
  const sequence = (backlog.sequence ?? []).filter((id) => where.has(id));
  const inSequence = new Set(sequence);
  const edges = sequence.flatMap((id) => dependencyIds(where.get(id)!).filter((d) => inSequence.has(d) && d !== id).map((d) => ({ from: d, to: id })));
  const linked = new Set(edges.flatMap((e) => [e.from, e.to]));
  const nodes = sequence.filter((id) => linked.has(id));
  if (!edges.length || nodes.length > MAX_DIAGRAM_STORIES) return {};
  return {
    "build-order": {
      nodes: nodes.map((id) => {
        const s = where.get(id)!;
        return { id, label: `${id} ${s.summary}`, kind: s.layer === "data-model" || s.layer === "data-migration" ? ("data" as const) : ("salesforce" as const) };
      }),
      edges,
    },
  };
}

/** A diagram as a Mermaid flowchart, its block named so the Confluence page can show it with draw.io. */
function mermaidFlow(graph: DiagramGraph, name: string): string {
  const ids = new Map(graph.nodes.map((n, i) => [n.id, `n${i + 1}`]));
  const lines = ["flowchart LR", ...graph.nodes.map((n) => `  ${ids.get(n.id)}${n.kind === "data" ? "[(" : "["}${label(n.label)}${n.kind === "data" ? ")]" : "]"}`)];
  for (const e of graph.edges) lines.push(`  ${ids.get(e.from)} --> ${ids.get(e.to)}`);
  return `\`\`\`mermaid diagram=${name}\n${lines.join("\n")}\n\`\`\``;
}

/** The stories in build order: what is built when, and what each one waits for. */
export function buildOrderTable(backlog: Backlog): string {
  const where = new Map(allStories(backlog).map(({ epic, story }) => [story.id, { epic, story }]));
  const rows = (backlog.sequence ?? [])
    .filter((id) => where.has(id))
    .map((id, i) => {
      const { epic, story } = where.get(id)!;
      return [i + 1, `${id} ${story.summary}${story.type === "enabler" ? " (enabler)" : ""}`, epic.id, story.layer ? layerName(story.layer) : "", dependencyIds(story).map((d) => { const r = dependencyReason(story, d); return r ? `${d}: ${r}` : d; }).join("; ")];
    });
  return table(["#", "Story", "Epic", "Layer", "Waits for"], rows);
}

/** A layer's name, by its id. */
export const layerName = (id: string) => BUILD_LAYERS.find((l) => l.id === id)?.name ?? id;

/** An epic by its id and summary, or its id alone when the backlog has no such epic. */
const epicName = (backlog: Backlog, id: string) => {
  const e = backlog.epics.find((x) => x.id === id);
  return e ? `${id} (${e.summary})` : id;
};

/** One dependency of a story: the story it waits for, its summary, and why. */
export function dependencyLine(backlog: Backlog, story: Story, id: string): string {
  const dep = allStories(backlog).find(({ story: x }) => x.id === id)?.story;
  const reason = dependencyReason(story, id);
  return `${id}${dep ? ` ${dep.summary}` : ""}${reason ? `: ${reason}` : ""}`;
}

/** One decision as a Markdown list line. */
export function decisionLine(d: Decision): string {
  const facts = [d.owner ? `owner: ${d.owner}` : undefined, d.requirementIds?.length ? `requirements: ${d.requirementIds.join(", ")}` : undefined].filter(Boolean);
  const choice = d.reason ? `${d.choice.trim().replace(/\.+$/, "")}. Reason: ${d.reason}` : d.choice;
  return `- **${d.id} ${d.title}:** ${choice}${facts.length ? ` (${facts.join("; ")})` : ""}`;
}

export interface Finding {
  level: "error" | "warning" | "info";
  where: string;
  message: string;
}

const SCALE = new Set([1, 2, 3, 5, 8, 13]);

/** How a story that uses what another builds, with no dependency on it, reads: an error once a workflow's last epic is written. */
export const MISSING_DEPENDENCY = "but does not depend on it";

/** How a draft's dependency on a story not written yet reads. */
export const NOT_WRITTEN = "which is not a story written so far";

export interface BacklogCheckOptions {
  /** The context's confirmed requirements: an item may cite only these. Left out, requirement ids are not checked. */
  requirements?: readonly Requirement[];
  /**
   * A backlog still being written, in a workflow run: what only the whole backlog shows (an epic
   * with no stories yet, inputs no item cites) is not checked, and a dependency on a story not
   * written yet is a warning.
   */
  draft?: boolean;
}

/** Whether a story is won't have, by its own priority or its epic's: it is not published to Jira. */
const isWont = (epic: Epic, story: Story) => story.priority === "wont" || epic.priority === "wont";

/**
 * Deterministic quality checks on a backlog: structure, INVEST signals, testable acceptance
 * criteria, and traceability back to the inputs, especially security and compliance ones.
 * `contextDocs` are the context's masked documents: what the findings quote is masked.
 * `language` is the context's output language: the word lists are that language's
 * (content/checks), and a backlog written in another one is flagged.
 */
export function checkBacklog(backlog: Backlog, contextDocs: SourceDocument[], language: OutputLanguage = "en", options: BacklogCheckOptions = {}): Finding[] {
  const rules = checkRules(language);
  const findings: Finding[] = [];
  const add = (level: Finding["level"], where: string, message: string) => findings.push({ level, where, message });

  const ids = new Map<string, number>();
  for (const e of backlog.epics) {
    ids.set(e.id, (ids.get(e.id) ?? 0) + 1);
    for (const s of e.stories) ids.set(s.id, (ids.get(s.id) ?? 0) + 1);
  }
  for (const [id, n] of ids) if (n > 1) add("error", id, `Id ${id} is used ${n} times; ids must be unique across epics and stories.`);
  const jiraKeys = new Map<string, string>();
  for (const item of [...backlog.epics, ...allStories(backlog).map(({ story }) => story)]) {
    if (!item.jiraKey) continue;
    const other = jiraKeys.get(item.jiraKey);
    if (other) add("error", item.id, `Jira issue ${item.jiraKey} is also set on ${other}; each item must revise a different issue.`);
    jiraKeys.set(item.jiraKey, item.id);
  }

  const storyIds = new Set(allStories(backlog).map(({ story }) => story.id));
  const wontIds = new Set(allStories(backlog).filter(({ epic, story }) => isWont(epic, story)).map(({ story }) => story.id));
  const docIds = new Set(contextDocs.map((d) => d.id));
  const referenced = new Set<string>();
  const checkSources = (where: string, sourceIds: string[] | undefined) => {
    for (const id of sourceIds ?? []) {
      referenced.add(id);
      if (!docIds.has(id)) add("warning", where, `Source ${id} is not a document in this context.`);
    }
  };
  const requirements = options.requirements && new Map(options.requirements.map((r) => [r.id, r]));
  const checkRequirements = (where: string, ids: string[] | undefined) => {
    if (!requirements) return;
    const unique = [...new Set(ids ?? [])];
    // A requirement's own sources are cited through it.
    for (const id of unique) for (const doc of requirements.get(id)?.sourceIds ?? []) referenced.add(doc);
    const unknown = unique.filter((id) => !requirements.has(id));
    if (unknown.length) add("error", where, `${unknown.join(", ")} ${unknown.length === 1 ? "is not a confirmed requirement" : "are not confirmed requirements"}: cite only the confirmed ids.`);
  };

  for (const epic of backlog.epics) {
    if (!epic.stories.length && !options.draft) add("error", epic.id, "Epic has no stories.");
    checkSources(epic.id, epic.sourceIds);
    checkRequirements(epic.id, epic.requirementIds);
    for (const s of epic.stories) {
      const where = s.id;
      checkSources(where, s.sourceIds);
      checkRequirements(where, s.requirementIds);
      if (!s.sourceIds?.length && !epic.sourceIds?.length && !s.requirementIds?.length) {
        add("warning", where, "No source documents and no requirement: the story cannot be traced to what was asked.");
      }
      if (rules.genericPersona(s.persona)) add("warning", where, `Persona "${s.persona}" is generic; name the role, e.g. "Renewals agent".`);
      if (s.storyPoints !== undefined && !SCALE.has(s.storyPoints)) add("warning", where, `Story points ${s.storyPoints} is not on the 1, 2, 3, 5, 8, 13 scale.`);
      if (s.storyPoints !== undefined && s.storyPoints > 8) add("warning", where, `At ${s.storyPoints} points the story is likely too big for a sprint; consider splitting it.`);
      if (s.acceptanceCriteria.length > 8) add("warning", where, `${s.acceptanceCriteria.length} acceptance criteria suggest the story should be split.`);
      s.acceptanceCriteria.forEach((ac, i) => {
        const vague = `${ac.given} ${ac.when} ${ac.then}`.match(rules.vague);
        if (vague) add("warning", `${where} AC${i + 1}`, `"${vague[0]}" is not testable; state a measurable outcome.`);
      });
      for (const dep of dependencyIds(s)) {
        if (dep === s.id) add("error", where, "A story cannot depend on itself.");
        else if (!storyIds.has(dep))
          options.draft
            ? add("warning", where, `Depends on ${dep}, ${NOT_WRITTEN}: it must be by the time the last epic is written.`)
            : add("error", where, `Depends on ${dep}, which is not a story in this backlog.`);
        else if (s.priority !== "wont" && epic.priority !== "wont" && wontIds.has(dep)) add("warning", where, `Depends on ${dep}, which is won't have and is not published to Jira.`);
      }
      if (epic.priority === "wont" && s.priority && s.priority !== "wont") {
        add("warning", where, `Priority is ${s.priority} but epic ${epic.id} is won't have, so the story is not published to Jira.`);
      }
      if (s.type === "spike" && s.storyPoints && s.storyPoints > 5) add("info", where, "Spikes are usually time-boxed to a few days.");
    }
  }
  checkSources("open questions", backlog.openQuestions?.flatMap((q) => q.sourceIds ?? []));
  const decisionIds = new Set<string>();
  for (const d of backlog.decisions ?? []) {
    if (decisionIds.has(d.id)) add("error", d.id, `Two decisions have the id ${d.id}.`);
    decisionIds.add(d.id);
    checkSources(d.id, d.sourceIds);
    checkRequirements(d.id, d.requirementIds);
  }
  const epicIds = new Set(backlog.epics.map((e) => e.id));
  backlog.epics.forEach((epic, i) => {
    for (const dep of new Set(epic.dependsOn ?? [])) {
      if (dep === epic.id) add("error", epic.id, "An epic cannot depend on itself.");
      else if (!epicIds.has(dep)) add("error", epic.id, `Depends on ${dep}, which is not an epic of this backlog.`);
      else if (backlog.epics.findIndex((e) => e.id === dep) > i) add("warning", epic.id, `Depends on ${dep}, which is listed after it: list the epics in build order.`);
    }
  });
  findings.push(...orderFindings(backlog));
  for (const cycle of dependencyCycles(backlog)) {
    add("error", cycle[0]!, `Circular dependency: ${cycle.join(" depends on ")}. None of these stories can start first.`);
  }

  for (const doc of options.draft ? [] : contextDocs) {
    const isInput = !(doc.metadata as { artifact?: boolean } | undefined)?.artifact && !["metadata", "org"].includes(doc.kind);
    if (!isInput || referenced.has(doc.id)) continue;
    if (rules.sensitive.test(`${doc.title}\n${doc.content}`)) {
      add("warning", doc.id, `"${doc.title}" mentions security or compliance requirements but no epic or story cites it.`);
    } else {
      add("info", doc.id, `"${doc.title}" is not cited by any epic or story.`);
    }
  }

  const written = allStories(backlog).flatMap(({ story: s }) => [s.summary, s.want, s.benefit, ...s.acceptanceCriteria.flatMap((ac) => [ac.given, ac.when, ac.then])]);
  const wrongLanguage = languageFinding([backlog.title, ...backlog.epics.flatMap((e) => [e.summary, e.outcome]), ...written], language, "backlog");
  if (wrongLanguage) findings.push(wrongLanguage);

  if (!options.draft && backlog.openQuestions?.length && !allStories(backlog).some(({ story }) => story.type === "spike")) {
    add("info", "open questions", "There are open questions but no spikes; consider a spike for any question that blocks estimation.");
  }
  return findings;
}

/**
 * The confirmed requirements no story delivers. A won't-have requirement needs no story, and a
 * won't-have story delivers nothing: it is not published.
 */
export function uncoveredRequirements(backlog: Backlog, requirements: readonly Requirement[]): Requirement[] {
  const covered = new Set(allStories(backlog).flatMap(({ epic, story }) => (isWont(epic, story) ? [] : (story.requirementIds ?? []))));
  return requirements.filter((r) => r.status === "confirmed" && r.priority !== "wont" && !covered.has(r.id));
}

/**
 * What the backlog leaves undelivered: a Must requirement as `must` says (an error in a workflow
 * run, a warning on a backlog saved by hand), a Should or Could one as a warning. `gaps` are the
 * requirements the user knows are left out, with the reason: they are not reported.
 */
export function coverageFindings(backlog: Backlog, requirements: readonly Requirement[], must: "error" | "warning", gaps: ReadonlySet<string> = new Set()): Finding[] {
  return uncoveredRequirements(backlog, requirements)
    .filter((r) => !gaps.has(r.id))
    .map((r) =>
      r.priority === "must"
        ? { level: must, where: r.id, message: `Must requirement ${r.id} is delivered by no story: cite it in the stories that deliver it${must === "error" ? ", or give the reason it is left out" : ""}.` }
        : { level: "warning", where: r.id, message: `${r.priority === "should" ? "Should" : "Could"} requirement ${r.id} is delivered by no story.` },
    );
}

/** Type words stories write before a name, by the Metadata API type they mean. */
const TYPE_WORDS: [RegExp, string][] = [
  [/^(?:(?:record-triggered|scheduled|autolaunched|screen)\s+)?flow$/, "flow"],
  [/^(?:apex\s*class|apex|class)$/, "apexclass"],
  [/^(?:apex\s*trigger|trigger)$/, "apextrigger"],
  [/^(?:custom\s*object|object)$/, "customobject"],
  [/^(?:custom\s*field|field)$/, "customfield"],
  [/^permission\s*set\s*group$/, "permissionsetgroup"],
  [/^permission\s*set$/, "permissionset"],
  [/^(?:page\s*)?layout$/, "layout"],
  [/^(?:lightning\s*web\s*component|lwc|lightning\s*component\s*bundle)$/, "lwc"],
  [/^(?:lightning\s*page|flexi\s*page)$/, "flexipage"],
  [/^named\s*credential$/, "namedcredential"],
  [/^report$/, "report"],
  [/^dashboard$/, "dashboard"],
];
const TYPE_PREFIX = /^((?:(?:record-triggered|scheduled|autolaunched|screen)\s+)?flow|apex\s*class|apex\s*trigger|apex|class|trigger|custom\s*object|object|custom\s*field|field|permission\s*set\s*group|permission\s*set|page\s*layout|layout|lightning\s*web\s*component|lightning\s*component\s*bundle|lwc|lightning\s*page|flexi\s*page|named\s*credential|report|dashboard)\s*:?\s+(?=\S)/;

/** A component name as stories write it, for comparing: its type when it gives one, and its name without case or spaces. */
function componentKey(written: string): { type?: string; name: string } {
  let text = written.trim().toLowerCase();
  let type: string | undefined;
  const prefix = TYPE_PREFIX.exec(text);
  const suffix = /\s+\((flow|apex|class|trigger|object|field|lwc)\)$/.exec(text);
  const word = prefix?.[1] ?? suffix?.[1];
  if (word) {
    type = TYPE_WORDS.find(([re]) => re.test(word.replace(/\s+/g, " ")))?.[1];
    text = prefix ? text.slice(prefix[0].length) : text.slice(0, suffix!.index);
  }
  return { type, name: text.replace(/\s+/g, "") };
}

/**
 * Whether two names name the same component: the same name, and the same type when both give
 * one. A field is named with its object (Policy__c.Renewal_Date__c): a name alone is not taken
 * for a field, since a lookup is often named like the object it points to.
 */
export function sameComponent(a: string, b: string): boolean {
  const [x, y] = [componentKey(a), componentKey(b)];
  return !!x.name && x.name === y.name && (!x.type || !y.type || x.type === y.type);
}

/** For each story, the stories it waits for, directly or through others. */
function dependencyClosure(backlog: Backlog): Map<string, Set<string>> {
  const edges = new Map(allStories(backlog).map(({ story }) => [story.id, dependencyIds(story)]));
  const out = new Map<string, Set<string>>();
  for (const id of edges.keys()) {
    const seen = new Set<string>();
    const todo = [...(edges.get(id) ?? [])];
    while (todo.length) {
      const dep = todo.pop()!;
      if (seen.has(dep)) continue;
      seen.add(dep);
      todo.push(...(edges.get(dep) ?? []));
    }
    seen.delete(id);
    out.set(id, seen);
  }
  return out;
}

/**
 * The build order, checked on what the stories say they build and use: a story that uses what
 * another builds depends on it; two stories that build the same component are ordered; a story
 * that waits for a later layer says why. Won't-have stories build nothing: they are not delivered.
 */
export function orderFindings(backlog: Backlog): Finding[] {
  const findings: Finding[] = [];
  const stories = allStories(backlog).filter(({ epic, story }) => !isWont(epic, story)).map(({ story }) => story);
  const closure = dependencyClosure(backlog);
  const waitsFor = (a: Story, b: Story) => closure.get(a.id)?.has(b.id) ?? false;
  const builders = (name: string, not: Story) => stories.filter((y) => y !== not && (y.builds ?? []).some((b) => sameComponent(b, name)));

  for (const x of stories) {
    // Once each, however it is spelled; what the story builds itself is not waited for.
    const uses = (x.uses ?? []).filter((u, i, all) => all.findIndex((v) => sameComponent(v, u)) === i && !(x.builds ?? []).some((b) => sameComponent(b, u)));
    for (const used of uses) {
      const by = builders(used, x);
      if (!by.length || by.some((y) => waitsFor(x, y))) continue;
      const before = by.filter((y) => !waitsFor(y, x));
      findings.push(
        before.length
          ? {
              level: "warning",
              where: x.id,
              message: `${x.id} uses ${used}, which ${before.map((y) => y.id).join(" and ")} ${before.length === 1 ? "builds" : "build"}, ${MISSING_DEPENDENCY}: add {"id": "${before[0]!.id}", "reason": "builds ${used}"} to its dependsOn.`,
            }
          : { level: "warning", where: x.id, message: `${x.id} uses ${used}, which only ${by.map((y) => y.id).join(" and ")} ${by.length === 1 ? "builds" : "build"}, after ${x.id}: build it in ${x.id} or before it.` },
      );
    }
    const layer = x.layer ? LAYERS.indexOf(x.layer) : -1;
    for (const id of dependencyIds(x)) {
      const y = stories.find((s) => s.id === id);
      if (!y?.layer || layer < 0 || LAYERS.indexOf(y.layer) <= layer || dependencyReason(x, id)) continue;
      findings.push({
        level: "warning",
        where: x.id,
        message: `${x.id} (${layerName(x.layer!)}) depends on ${id} (${layerName(y.layer)}), a later layer of the build order: give the reason in its dependsOn, or move the work to the right story.`,
      });
    }
  }
  // Two stories that build the same component, neither waiting for the other.
  const pairs = new Set<string>();
  stories.forEach((a, i) => {
    for (const name of new Set(a.builds ?? [])) {
      for (const b of stories.slice(i + 1)) {
        if (!(b.builds ?? []).some((n) => sameComponent(n, name)) || waitsFor(a, b) || waitsFor(b, a) || pairs.has(`${a.id}>${b.id}`)) continue;
        pairs.add(`${a.id}>${b.id}`);
        findings.push({
          level: "warning",
          where: b.id,
          message: `${a.id} and ${b.id} both build ${name}, and neither depends on the other: make ${b.id} depend on ${a.id}, or build it in one story.`,
        });
      }
    }
  });
  return findings;
}

/** A component the design adds, changes or retires, by the names a story may give it. */
export interface DesignComponent {
  label: string;
  names: string[];
}

/** The design's components that no story (but a won't-have one) builds. */
export function designCoverage(backlog: Backlog, components: readonly DesignComponent[]): Finding[] {
  const built = allStories(backlog)
    .filter(({ epic, story }) => !isWont(epic, story))
    .flatMap(({ story }) => story.builds ?? []);
  return components
    .filter((c) => !c.names.some((n) => built.some((b) => sameComponent(b, n))))
    .map((c) => ({ level: "warning" as const, where: "design", message: `The design's ${c.label} is built by no story: name it in the builds of the story that does, or say in gaps or open questions why it is left out.` }));
}

/** Each dependency cycle between stories, as the ids along it with the first repeated at the end. */
function dependencyCycles(backlog: Backlog): string[][] {
  // Self-dependencies are reported on their own, so they are left out here.
  const edges = new Map(allStories(backlog).map(({ story }) => [story.id, dependencyIds(story).filter((d) => d !== story.id)]));
  const state = new Map<string, "visiting" | "done">();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const visit = (id: string) => {
    if (state.get(id) === "done") return;
    if (state.get(id) === "visiting") {
      cycles.push([...stack.slice(stack.indexOf(id)), id]);
      return;
    }
    state.set(id, "visiting");
    stack.push(id);
    for (const dep of edges.get(id) ?? []) if (edges.has(dep)) visit(dep);
    stack.pop();
    state.set(id, "done");
  };
  for (const id of edges.keys()) visit(id);
  return cycles;
}

export function findingsToText(findings: Finding[]): string {
  if (!findings.length) return "Quality check: no issues found.";
  const order = { error: 0, warning: 1, info: 2 } as const;
  const sorted = [...findings].sort((a, b) => order[a.level] - order[b.level]);
  const counts = (["error", "warning", "info"] as const).map((l) => `${findings.filter((f) => f.level === l).length} ${l}(s)`).join(", ");
  return [`Quality check: ${counts}.`, ...sorted.map((f) => `- ${f.level.toUpperCase()} [${f.where}] ${f.message}`)].join("\n");
}

// Atlassian Document Format, the rich text of Jira Cloud descriptions. Built from the masked
// backlog; the real values go into its text nodes (unmaskAdf), which need no escaping.

export type AdfNode = { type: string; text?: string; content?: AdfNode[]; attrs?: Record<string, unknown>; marks?: { type: string }[]; version?: number };

const txt = (text: string, bold = false): AdfNode => (bold ? { type: "text", text, marks: [{ type: "strong" }] } : { type: "text", text });
const para = (...content: AdfNode[]): AdfNode => ({ type: "paragraph", content: content.filter((c) => c.text !== "") });
const heading = (text: string, level = 3): AdfNode => ({ type: "heading", attrs: { level }, content: [txt(text)] });
const bullets = (items: string[]): AdfNode => ({ type: "bulletList", content: items.map((i) => ({ type: "listItem", content: [para(txt(i))] })) });
const adf = (content: AdfNode[]): AdfNode => ({ type: "doc", version: 1, content });

export function storyDescription(story: Story, backlog: Backlog, sourceTitles: Map<string, string>): AdfNode {
  const content: AdfNode[] = [para(txt(userStoryText(story)))];
  content.push(heading("Acceptance criteria"));
  content.push({
    type: "orderedList",
    content: story.acceptanceCriteria.map((ac) => ({
      type: "listItem",
      content: [para(txt("Given ", true), txt(ac.given), txt(" when ", true), txt(ac.when), txt(" then ", true), txt(ac.then))],
    })),
  });
  if (story.nonFunctional?.length) content.push(heading("Non-functional requirements"), bullets(story.nonFunctional));
  if (story.technicalNotes) content.push(heading("Technical notes"), para(txt(story.technicalNotes)));
  // What the build order says, for a story written with it: a backlog saved before keeps its descriptions, so its issues are not all updated.
  const deps = dependencyIds(story);
  if (story.layer || deps.some((id) => dependencyReason(story, id))) {
    if (deps.length) content.push(heading("Waits for"), bullets(deps.map((id) => dependencyLine(backlog, story, id))));
    if (story.builds?.length) content.push(heading("Builds"), bullets(story.builds));
    if (story.uses?.length) content.push(heading("Uses"), bullets(story.uses));
  }
  const facts = [
    story.layer ? `Layer: ${layerName(story.layer)}` : "",
    story.storyPoints ? `Story points: ${story.storyPoints}` : "",
    story.priority ? `Priority: ${story.priority}` : "",
    story.requirementIds?.length ? `Requirements: ${story.requirementIds.join(", ")}` : "",
  ].filter(Boolean);
  if (facts.length) content.push(para(txt(facts.join(" · "))));
  content.push(...footer(backlog, story.sourceIds, sourceTitles));
  return adf(content);
}

export function epicDescription(epic: Epic, backlog: Backlog, sourceTitles: Map<string, string>): AdfNode {
  const content: AdfNode[] = [heading("Outcome"), para(txt(epic.outcome))];
  if (epic.successMetrics?.length) content.push(heading("Success metrics"), bullets(epic.successMetrics));
  if (epic.scopeNotes) content.push(heading("Scope"), para(txt(epic.scopeNotes)));
  content.push(...footer(backlog, epic.sourceIds, sourceTitles));
  return adf(content);
}

function footer(backlog: Backlog, sourceIds: string[] | undefined, sourceTitles: Map<string, string>): AdfNode[] {
  const out: AdfNode[] = [];
  if (sourceIds?.length) {
    out.push(heading("Sources", 4), bullets(sourceIds.map((id) => (sourceTitles.has(id) ? `${sourceTitles.get(id)} (${id})` : id))));
  }
  out.push({ type: "rule" }, para(txt(`Generated by sf-agent-po from backlog "${backlog.title}".`)));
  return out;
}

/** A copy of an ADF document with `f` applied to every text node. */
export function mapAdfText(node: AdfNode, f: (text: string) => string): AdfNode {
  return {
    ...node,
    ...(node.text !== undefined && { text: f(node.text) }),
    ...(node.content && { content: node.content.map((c) => mapAdfText(c, f)) }),
  };
}
