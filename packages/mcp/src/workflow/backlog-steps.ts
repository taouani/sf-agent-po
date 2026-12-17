// The backlog as steps (phase 4): the epics first, from the confirmed requirements; then the
// stories of each epic in turn, with their acceptance criteria, each epic checked on its own;
// then a last step that puts them together, checks that every Must requirement is delivered by
// a story, and saves the backlog.

import type { Requirement, SourceDocument } from "@sf-agent-po/core";
import { z } from "zod";
import { industryBlock } from "../agents/industries.js";
import { PO_PRACTICES } from "../agents/product-owner.js";
import {
  allStories,
  type Backlog,
  checkBacklog,
  coverageFindings,
  dependencyIds,
  designCoverage,
  type DesignComponent,
  MISSING_DEPENDENCY,
  LAYERS,
  type Epic,
  epicSchema,
  type Finding,
  maskBacklogFields,
  NOT_WRITTEN,
  saveBacklog,
  type Story,
  storySchema,
  uncoveredRequirements,
} from "../backlog.js";
import { contextLanguage } from "../checks.js";
import { maskDeep } from "../design/mask.js";
import { readySources } from "../metadata-tools.js";
import { storedScope } from "../scope-tools.js";
import { requirementsToText } from "../requirements.js";
import { confirmedOf, NO_UNSEEN_COMPONENTS, plural } from "./design-steps.js";
import { INDEXED_TYPES } from "../design/checks.js";
import type { StepDefinition, StepOutcome, StepState } from "./engine.js";

/** One practice of PO_PRACTICES, by its bold heading. */
export function practice(heading: string): string {
  const line = PO_PRACTICES.split("\n").find((l) => l.startsWith(`- **${heading}`));
  if (!line) throw new Error(`No backlog practice "${heading}".`);
  return line;
}

const docLine = (d: SourceDocument) => `- [${d.id}] ${d.kind}: ${d.title}`;
const error = (where: string, message: string): Finding => ({ level: "error", where, message });

type EpicHead = Omit<Epic, "stories">;

const epicHead = z.strictObject((({ stories: _, ...rest }) => rest)(epicSchema.shape));
const epicsAnswer = z.strictObject({ epics: z.array(epicHead).min(1).max(30) });
const storiesAnswer = z.strictObject({
  epicId: epicSchema.shape.id,
  stories: z
    .array(
      z.strictObject({
        ...storySchema.shape,
        // In a workflow run, every story says where it stands in the build order.
        layer: z.enum(LAYERS, { message: `give the story's layer: one of ${LAYERS.join(", ")}` }),
        acceptanceCriteria: z.array(z.strictObject(storySchema.shape.acceptanceCriteria.element.shape)).min(1),
      }),
    )
    .min(1)
    .max(30),
});

type EpicsAnswer = { epics: EpicHead[] };
type StoriesAnswer = { epicId: string; stories: Story[] };
/** What the stories step holds: the stories written so far, by epic id. */
type StoriesSaved = { stories: Record<string, Story[]> };

/** The epics the epics step saved in a run, if it passed. */
export function epicsOf(run: StepState["run"]): EpicHead[] {
  const step = run.steps.find((s) => s.step === "epics");
  return step && (step.status === "passed" || step.status === "warned") ? ((step.answer as EpicsAnswer | undefined)?.epics ?? []) : [];
}

/** The stories written so far, by epic: kept even when the step failed, for the epics that passed. */
export function storiesOf(run: StepState["run"]): Record<string, Story[]> {
  return (run.steps.find((s) => s.step === "stories")?.answer as StoriesSaved | undefined)?.stories ?? {};
}

/** What the context's high-level designs add, change or retire: objects, fields and automations a story should build. */
export function designComponents(s: StepState): DesignComponent[] {
  type Hld = {
    dataModel?: { objects: { name: string; status: string; fields?: { name: string; status: string }[] }[] };
    automation?: { automations: { id: string; name: string; status: string }[] };
  };
  const out: DesignComponent[] = [];
  const seen = new Set<string>();
  const add = (label: string, names: string[]) => {
    if (seen.has(label)) return;
    seen.add(label);
    out.push({ label, names });
  };
  const built = (status: string) => status !== "existing";
  for (const doc of s.kit.contexts.documents(s.context)) {
    const meta = doc.metadata as { artifact?: boolean; artifactType?: string; design?: Hld } | undefined;
    if (doc.kind !== "design" || !meta?.artifact || meta.artifactType !== "high-level" || !meta.design) continue;
    for (const o of meta.design.dataModel?.objects ?? []) {
      if (built(o.status)) add(`${o.status} object ${o.name}`, [o.name]);
      for (const f of (o.fields ?? []).filter((x) => built(x.status))) add(`${f.status} field ${o.name}.${f.name}`, [`${o.name}.${f.name}`]);
    }
    for (const a of (meta.design.automation?.automations ?? []).filter((x) => built(x.status))) add(`${a.status} automation ${a.id} ${a.name}`, [a.id, a.name]);
  }
  return out;
}

/** The first epic with no stories yet: the epics are written in the order the epics step gave them, the build order. */
function nextEpic(epics: readonly EpicHead[], written: Record<string, Story[]>): EpicHead | undefined {
  return epics.find((e) => !written[e.id]);
}

/** The backlog written so far: the epics, each with its stories (none yet for some). */
function draftOf(run: StepState["run"], title = ""): Backlog {
  const stories = storiesOf(run);
  return { title, epics: epicsOf(run).map((e) => ({ ...e, stories: stories[e.id] ?? [] })) };
}

/** The saved backlogs, for the title: a backlog saved under the same title is a new version of it, and keeps its Jira issues. */
function savedBacklogs(s: StepState): string[] {
  const backlogs = s.kit.contexts.documents(s.context).filter((d) => d.kind === "backlog" && (d.metadata as { artifact?: boolean } | undefined)?.artifact);
  return backlogs.length
    ? [
        `Saved backlogs:\n${backlogs.map(docLine).join("\n")}\nTo revise one of them, give it the same title: it is saved as a new version, and publishing updates its Jira issues instead of creating new ones. A new title starts a new backlog.`,
      ]
    : [];
}

/** The backlogs and designs already in the context: the backlog keeps their ids and follows them. */
function earlierWork(s: StepState): string[] {
  const docs = s.kit.contexts.documents(s.context);
  const backlogs = docs.filter((d) => d.kind === "backlog" && (d.metadata as { artifact?: boolean } | undefined)?.artifact);
  const designs = docs.filter((d) => d.kind === "design" && (d.metadata as { artifact?: boolean } | undefined)?.artifact);
  return [
    ...(backlogs.length
      ? [`Saved backlogs (read them with backlog_get, and keep their epic and story ids and Jira keys when you revise one):\n${backlogs.map(docLine).join("\n")}`]
      : []),
    ...(designs.length ? [`Designs (read them with context_read, and follow their decisions):\n${designs.map(docLine).join("\n")}`] : []),
  ];
}

/**
 * The indexed org or project, when there is one: the backlog names what exists and what is new,
 * instead of leaving the org to the design (a design from Confluence never looked at it).
 */
function orgBlock(s: StepState, what: "epics" | "stories"): string[] {
  const sources = s.kit.index ? readySources(s.kit.index) : [];
  if (!sources.length) return [];
  // A scope confirmed in a source no longer indexed is not shown as confirmed.
  const stored = storedScope(s.kit.contexts, s.context);
  const kept = stored && sources.some((x) => x.source === stored.source) ? stored : undefined;
  const scope = kept
    ? `Confirmed scope in ${kept.source}: ${kept.objects.join(", ")} (read it with scope_show).${sources.length > 1 ? ` Pass source "${kept.source}" to the metadata tools.` : ""}`
    : `Indexed: ${sources.map((x) => x.source).join(", ")}.`;
  return [
    what === "epics"
      ? `${scope} Look up what the requirements touch with metadata_search and metadata_component. A field or object the org lacks belongs in the foundation epic, with the access to it and the shared setup (permission sets, integration setup); data migration and go-live work may be an epic of their own.`
      : `${scope} Before writing a story's technical notes, look up the components it changes with metadata_component (metadata_search to find them), and name an existing one by its API name as the index has it. Say "new" only for one that neither the index, an input nor the design shows; for a type the index does not hold (${INDEXED_TYPES.join(", ")} are held), go by the inputs and the design. Where a design says otherwise than the org, follow the design and raise an open question.`,
  ];
}

const requirementsBlock = (confirmed: readonly Requirement[], what: string) =>
  confirmed.length
    ? `Confirmed requirements (cite the ids ${what} delivers; only these):\n${requirementsToText(confirmed)}`
    : "No requirement is confirmed: base the backlog on the inputs, and say so to the user.";

/** The requirements an epic cites that none of its published stories delivers. */
function undelivered(epic: EpicHead, stories: readonly Story[]): Finding[] {
  if (epic.priority === "wont") return [];
  const delivered = new Set(stories.filter((x) => x.priority !== "wont").flatMap((x) => x.requirementIds ?? []));
  return (epic.requirementIds ?? [])
    .filter((id) => !delivered.has(id))
    .map((id) => ({ level: "warning" as const, where: epic.id, message: `${epic.id} cites ${id}, but none of its stories delivers it: cite it in the story that does, or leave it to another epic.` }));
}

/** The stories of an epic listed before a story of the same epic they depend on: the epic's stories go in build order. */
function outOfOrder(stories: readonly Story[]): Finding[] {
  const at = new Map(stories.map((x, i) => [x.id, i]));
  return stories.flatMap((x, i) =>
    dependencyIds(x)
      .filter((dep) => (at.get(dep) ?? -1) > i)
      .map((dep) => ({ level: "warning" as const, where: x.id, message: `${x.id} depends on ${dep}, which is listed after it: list the epic's stories in build order, each after the stories it depends on.` })),
  );
}

/** Warnings and infos about one epic's own items: the rest of the draft was checked when it was written. */
const about = (ids: ReadonlySet<string>) => (f: Finding) => f.level === "error" || f.where === "backlog" || ids.has(f.where.split(" ")[0]!);

export const epicsStep: StepDefinition<EpicsAnswer> = {
  id: "epics",
  title: "Epics",
  shape:
    '{"epics": [{"id": "E2", "summary": "Renewal letters", "outcome": "the business outcome", "successMetrics": ["..."], "scopeNotes": "in and out of scope",\n' +
    '  "priority": "must" | "should" | "could" | "wont", "dependsOn": ["E1 (the epics listed before it whose stories it needs)"], "requirementIds": ["R1"], "sourceIds": ["doc-..."], "jiraKey": "PORT-12 (only to revise an existing issue)"}]}',
  schema: epicsAnswer as z.ZodType<EpicsAnswer>,
  brief(s) {
    const confirmed = confirmedOf(s);
    const docs = s.kit.contexts.documents(s.context);
    return [
      "Group the work into epics, by business outcome, with a foundation epic first when the work adds or changes objects, fields or access. Each epic cites the confirmed requirements its stories will deliver: together, the epics should cover every Must requirement. " +
        "List the epics in build order, each after the epics whose stories it needs: you write their stories in this order at the next step, so a story can depend on the stories already written.",
      ["Epics", "Salesforce build order", "Order", "Salesforce enabler work", "Traceability", "Priorities", "Stable ids"].map(practice).join("\n"),
      ...[industryBlock(s.industry).trim()].filter(Boolean),
      requirementsBlock(confirmed, "each epic"),
      ...earlierWork(s),
      ...orgBlock(s, "epics"),
      `Context documents (read them with context_read):\n${docs.length ? docs.map(docLine).join("\n") : "- none"}`,
      NO_UNSEEN_COMPONENTS,
    ].join("\n\n");
  },
  async submit(answer, s): Promise<StepOutcome> {
    const confirmed = confirmedOf(s);
    const { backlog } = await maskBacklogFields(s.kit.masker, s.context, { title: "", epics: answer.epics.map((e) => ({ ...e, stories: [] })) });
    const findings = checkBacklog(backlog, s.kit.contexts.documents(s.context).filter((d) => d.masked), contextLanguage(s.kit.contexts, s.context), {
      requirements: confirmed,
      draft: true,
    });
    const cited = new Set(backlog.epics.filter((e) => e.priority !== "wont").flatMap((e) => e.requirementIds ?? []));
    for (const r of confirmed.filter((r) => r.priority === "must" && !cited.has(r.id)))
      findings.push({ level: "warning", where: r.id, message: `Must requirement ${r.id} is cited by no epic: add it to the epic whose stories will deliver it.` });
    if (findings.some((f) => f.level === "error")) return { kind: "retry", attempt: true, findings };
    const epics = backlog.epics.map(({ stories: _, ...e }) => e);
    const ids = [...cited].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
    return { kind: "passed", findings, summary: `${plural(epics.length, "epic")}: ${epics.map((e) => e.id).join(", ")}.${ids.length ? ` Cites ${ids.join(", ")}.` : ""}`, saved: { epics } };
  },
};

export const storiesStep: StepDefinition<StoriesAnswer> = {
  id: "stories",
  title: "Stories and acceptance criteria",
  shape:
    `{"epicId": "E1", "stories": [{"id": "S1", "type": "story" | "spike" | "enabler", "layer": ${LAYERS.map((l) => `"${l}"`).join(" | ")}, "summary": "...", "persona": "Renewals agent", "want": "...", "benefit": "...",\n` +
    '  "builds": ["Policy__c.Renewal_Date__c"], "uses": ["Policy__c"], "acceptanceCriteria": [{"given": "...", "when": "...", "then": "..."}], "nonFunctional": ["..."], "technicalNotes": "pointers to the design",\n' +
    '  "priority": "must" | "should" | "could" | "wont", "storyPoints": 3, "labels": ["..."], "dependsOn": [{"id": "S2", "reason": "creates Renewal_Date__c"}], "requirementIds": ["R1"], "sourceIds": ["doc-..."], "jiraKey": "PORT-13 (only to revise an existing issue)"}]}',
  schema: storiesAnswer as z.ZodType<StoriesAnswer>,
  brief(s) {
    const epics = epicsOf(s.run);
    if (!epics.length) return 'The epics step failed, so there is no epic to write stories for. Tell the user, and start the workflow again with restart set to true once they have looked at it. Until then, any answer is sent back.';
    const written = storiesOf(s.run);
    const next = nextEpic(epics, written) ?? epics[epics.length - 1]!;
    const confirmed = confirmedOf(s);
    const cited = confirmed.filter((r) => next.requirementIds?.includes(r.id));
    const done = epics.filter((e) => written[e.id]);
    const later = epics.filter((e) => e !== next && !written[e.id]);
    const docs = s.kit.contexts.documents(s.context);
    return [
      `Write the stories of epic ${next.id}, "${next.summary}", with their acceptance criteria. Outcome: ${next.outcome}${next.scopeNotes ? `\nScope: ${next.scopeNotes}` : ""}`,
      cited.length ? `Requirements this epic cites (each should be delivered by at least one of its stories):\n${requirementsToText(cited)}` : "This epic cites no requirement.",
      done.length
        ? `Stories written so far, in build order (a story of this epic that uses what one of them builds depends on it; submit an epic again, with its epicId, to revise it before the last epic is written):\n${done.map((e) => `- ${e.id}: ${written[e.id]!.map((x) => `${x.id} ${x.summary}${x.builds?.length ? ` (builds ${x.builds.join(", ")})` : ""}`).join("; ")}`).join("\n")}`
        : "No story is written yet.",
      [
        "Submit one epic at a time, in the order of the epics. Story ids must be unique across the backlog.",
        "List this epic's stories in build order, each after the stories it depends on, each dependency with its reason.",
        "A story may depend on a story of an epic not written yet, though it should be rare: it means the epics are out of build order. It is a warning until the last epic is written, when every dependency must name a story of the backlog.",
      ].join(" "),
      ...(later.length ? [`Epics after this one: ${later.map((e) => e.id).join(", ")}.`] : ["This is the last epic: the step passes once its stories pass."]),
      ["Stories", "INVEST", "Salesforce build order", "Order", "Enabler stories", "Definition of Ready", "Acceptance criteria", "Non-functional requirements", "Open questions", "Dependencies", "Traceability", "Design alignment", "Stable ids"].map(practice).join("\n"),
      ...[industryBlock(s.industry).trim()].filter(Boolean),
      requirementsBlock(confirmed, "each story"),
      ...earlierWork(s),
      ...orgBlock(s, "stories"),
      `Context documents (read them with context_read):\n${docs.length ? docs.map(docLine).join("\n") : "- none"}`,
      NO_UNSEEN_COMPONENTS,
    ].join("\n\n");
  },
  async submit(answer, s): Promise<StepOutcome> {
    const epics = epicsOf(s.run);
    const epic = epics.find((e) => e.id === answer.epicId);
    if (!epic)
      return {
        kind: "retry",
        attempt: true,
        findings: [error("epicId", epics.length ? `${answer.epicId} is not an epic of this backlog: use one of ${epics.map((e) => e.id).join(", ")}.` : "The epics step failed, so there is no epic to write stories for.")],
      };
    const before = storiesOf(s.run);
    const first = nextEpic(epics, before);
    // Which epic comes next is not the answer's content: sent back without using an attempt.
    if (first && first.id !== epic.id && !before[epic.id])
      return {
        kind: "retry",
        attempt: false,
        findings: [error("epicId", `Write the epics in build order: ${first.id} comes before ${epic.id}. Submit the stories of ${first.id} first.`)],
      };
    const confirmed = confirmedOf(s);
    const masked = (await maskBacklogFields(s.kit.masker, s.context, { title: "", epics: [{ ...epic, stories: answer.stories }] })).backlog.epics[0]!.stories;
    const written = { ...before, [epic.id]: masked };
    // Every epic, those not written yet with no stories: an id is checked against the epics' too.
    const draft: Backlog = { title: "", epics: epics.map((e) => ({ ...e, stories: written[e.id] ?? [] })) };
    const left = epics.filter((e) => !written[e.id]);
    const checked = checkBacklog(draft, s.kit.contexts.documents(s.context).filter((d) => d.masked), contextLanguage(s.kit.contexts, s.context), {
      requirements: confirmed,
      draft: true,
    });
    // Once the last epic is written, what the draft let wait is due, and the step's findings are the whole backlog's.
    const findings = left.length
      ? checked.filter(about(new Set([epic.id, ...masked.map((x) => x.id)])))
      : [
          ...checked.map((f): Finding =>
            f.message.includes(NOT_WRITTEN)
              ? { ...f, level: "error", message: f.message.replace(/: it must be .*$/, ": every dependency must name a story of the backlog.") }
              : f.message.includes(MISSING_DEPENDENCY)
                ? { ...f, level: "error", message: `${f.message} (Submit epic ${epics.find((e) => written[e.id]?.some((x) => x.id === f.where))?.id ?? epic.id} again with the dependency.)` }
                : f,
          ),
          ...designCoverage(draft, designComponents(s)),
        ];
    for (const e of left.length ? [epic] : epics) findings.push(...undelivered(e, written[e.id] ?? []));
    findings.push(...outOfOrder(masked));
    if (findings.some((f) => f.level === "error")) return { kind: "retry", attempt: true, findings };

    const saved: StoriesSaved = { stories: written };
    const all = Object.values(written).flat();
    if (left.length) {
      const verb = before[epic.id] ? "were revised" : "passed";
      return {
        kind: "progress",
        findings,
        saved,
        fresh: !before[epic.id],
        message: `The stories of ${epic.id} ${verb}: ${plural(masked.length, "story", "stories")} (${masked.map((x) => x.id).join(", ")}). Next: epic ${left[0]!.id}.`,
      };
    }
    return { kind: "passed", findings, summary: `${plural(all.length, "story", "stories")} in ${plural(epics.length, "epic")}.`, saved };
  },
};

const gapSchema = z.strictObject({ requirementId: z.string().regex(/^R[1-9]\d{0,5}$/, "use a requirement id such as R1"), reason: z.string().trim().min(3).max(500) });
const assembleAnswer = z.strictObject({
  title: z.string().trim().min(3).max(200),
  summary: z.string().trim().min(1).max(2_000).optional(),
  assumptions: z.array(z.string().trim().min(1).max(500)).max(30).optional(),
  openQuestions: z
    .array(
      z.strictObject({
        question: z.string().trim().min(3).max(500),
        owner: z.string().trim().min(1).max(120).optional(),
        sourceIds: z.array(z.string().regex(/^doc-[0-9a-f]{10}$/, "use a context document id such as doc-1a2b3c4d5e")).max(10).optional(),
      }),
    )
    .max(30)
    .optional(),
  gaps: z.array(gapSchema).max(60).default([]),
  decisions: z
    .array(
      z.strictObject({
        id: z.string().regex(/^D[1-9]\d{0,3}$/, "use a decision id such as D1"),
        title: z.string().trim().min(3).max(300),
        choice: z.string().trim().min(2).max(500),
        reason: z.string().trim().min(3).max(1_000).optional(),
        options: z.array(z.string().trim().min(1).max(500)).max(6).optional(),
        owner: z.string().trim().min(1).max(120).optional(),
        requirementIds: z.array(z.string().regex(/^R[1-9]\d{0,5}$/, "use a requirement id such as R1")).max(30).optional(),
        sourceIds: z.array(z.string().regex(/^doc-[0-9a-f]{10}$/, "use a context document id such as doc-1a2b3c4d5e")).max(10).optional(),
      }),
    )
    .max(40)
    .optional(),
});
type AssembleAnswer = z.infer<typeof assembleAnswer>;

export const backlogAssembleStep: StepDefinition<AssembleAnswer> = {
  id: "assemble",
  title: "Assemble and save the backlog",
  shape:
    '{"title": "Policy renewals: backlog", "summary": "a short overview for stakeholders", "assumptions": ["..."],\n' +
    ' "openQuestions": [{"question": "...", "owner": "Business owner", "sourceIds": ["doc-..."]}],\n' +
    ' "gaps": [{"requirementId": "R7", "reason": "why no story delivers it: out of scope, or waiting on an open question"}],\n' +
    ' "decisions": [{"id": "D1", "title": "Renewal reminders channel", "choice": "Email only for the first release", "reason": "...", "options": ["Email", "SMS"], "owner": "Business owner", "requirementIds": ["R3"], "sourceIds": ["doc-..."]}]}',
  schema: assembleAnswer as z.ZodType<AssembleAnswer>,
  brief(s) {
    const draft = draftOf(s.run);
    const confirmed = confirmedOf(s);
    const open = uncoveredRequirements(draft, confirmed);
    const empty = draft.epics.filter((e) => !e.stories.length).map((e) => e.id);
    return [
      "Give the backlog its title, a short summary, the assumptions and the open questions, each with the role who should answer it. The server puts the epics and stories together, checks the whole backlog and saves it.",
      "Give the decisions too: what was decided for this backlog (scope cuts, priorities, an approach chosen among options, what the inputs or the user settled), each with its reason, the requirements it concerns and the inputs that record it. Do not repeat the design's decisions: they are published with it.",
      ...savedBacklogs(s),
      practice("Open questions"),
      open.length
        ? `Confirmed requirements no story delivers:\n${requirementsToText(open)}\nFor each Must, give the reason in gaps (out of scope, waiting on an open question...): a Must left out without a reason is sent back. Give the reason for the others too.`
        : "Every confirmed requirement is delivered by a story.",
      ...(empty.length ? [`These epics have no stories, because the stories step failed, and are left out of the backlog: ${empty.join(", ")}. Tell the user.`] : []),
    ].join("\n\n");
  },
  async submit(answer, s): Promise<StepOutcome> {
    const { kit, context, run } = s;
    const confirmed = confirmedOf(s);
    const draft = draftOf(run);
    const epics = draft.epics.filter((e) => e.stories.length);
    if (!epics.length) return { kind: "retry", attempt: true, findings: [error("stories", "No epic has stories, so there is no backlog to save: tell the user the earlier steps failed, and start again with restart set to true.")] };
    // Masked like a saved backlog: the title alone, since it names the artifact.
    const title = (await kit.masker.maskOutput(context, answer.title)).text;
    const rest = await maskDeep(kit.masker, context, { summary: answer.summary, assumptions: answer.assumptions, openQuestions: answer.openQuestions, gaps: answer.gaps, decisions: answer.decisions });
    const backlog: Backlog = {
      title,
      ...(rest.summary ? { summary: rest.summary } : {}),
      epics,
      ...(rest.assumptions?.length ? { assumptions: rest.assumptions } : {}),
      ...(rest.openQuestions?.length ? { openQuestions: rest.openQuestions } : {}),
      ...(rest.decisions?.length ? { decisions: rest.decisions } : {}),
    };
    const known = new Set(confirmed.map((r) => r.id));
    const open = new Set(uncoveredRequirements(backlog, confirmed).map((r) => r.id));
    const findings: Finding[] = [];
    for (const g of rest.gaps) {
      if (!known.has(g.requirementId)) findings.push(error(g.requirementId, `${g.requirementId} is not a confirmed requirement.`));
      else if (!open.has(g.requirementId)) findings.push({ level: "warning", where: g.requirementId, message: `${g.requirementId} is delivered by a story, so it is not a gap: it is left out of the gaps.` });
    }
    const decided = new Set<string>();
    for (const d of rest.decisions ?? []) {
      if (decided.has(d.id)) findings.push(error(d.id, `Two decisions have the id ${d.id}.`));
      decided.add(d.id);
      const unknown = (d.requirementIds ?? []).filter((id) => !known.has(id));
      if (unknown.length) findings.push(error(d.id, `${unknown.join(", ")} ${unknown.length === 1 ? "is not a confirmed requirement" : "are not confirmed requirements"}.`));
    }
    findings.push(...coverageFindings(backlog, confirmed, "error", new Set(rest.gaps.map((g) => g.requirementId))));
    // The epics and stories passed their own steps: what the whole backlog still shows is for the user to see, not for this answer to fix.
    const whole = checkBacklog(backlog, kit.contexts.documents(context).filter((d) => d.masked), contextLanguage(kit.contexts, context), { requirements: confirmed });
    // Decisions come from this answer: their findings are sent back above, not left from an earlier step.
    const fromAnswer = new Set(rest.decisions?.map((d) => d.id));
    findings.push(
      ...whole
        .filter((f) => !(f.level === "error" && fromAnswer.has(f.where)))
        .map((f): Finding => (f.level === "error" ? { ...f, level: "warning", message: `${f.message} (Left from an earlier step: fix it with backlog_save, or run the workflow again.)` } : f)),
    );
    findings.push(...designCoverage(backlog, designComponents(s)));
    for (const e of draft.epics.filter((x) => !x.stories.length)) findings.push({ level: "warning", where: e.id, message: `Epic ${e.id} has no stories (the stories step failed) and is left out of the backlog.` });
    if (findings.some((f) => f.level === "error")) return { kind: "retry", attempt: true, findings };
    // The reasons stay with the backlog, for the user and the traceability matrix.
    const gaps = rest.gaps.filter((g) => open.has(g.requirementId));
    if (gaps.length) backlog.gaps = gaps;
    const doc = saveBacklog(kit.contexts, context, backlog);
    const version = doc.metadata.version;
    const stories = allStories(backlog).length;
    return { kind: "passed", findings, summary: `Saved as ${doc.id}, version ${version}: ${doc.title} (${plural(epics.length, "epic")}, ${plural(stories, "story", "stories")}).`, saved: { artifactId: doc.id, version } };
  },
};

export const backlogSteps: StepDefinition[] = [epicsStep, storiesStep, backlogAssembleStep] as StepDefinition[];
