// The Product Owner's backlogs: saved masked like designs, checked, and published to Jira
// with the real values put back only for the write, once the user approved, on the approval
// page, every issue as it will be written. What the tools return holds pseudonyms only, and
// what Jira holds now (summaries, labels, the project's name) is shown on the page only.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { adfToText, AtlassianError, type AtlassianClient, type CreateField, type IssueState } from "@sf-agent-po/connectors";
import { z } from "zod";
import { requestDigest, type PublishRequest } from "./approval/server.js";
import { type Artifact, type ArtifactMeta, getArtifact, hash, type JiraMapping, updateArtifactMeta } from "./artifacts.js";
import {
  allStories,
  type AdfNode,
  type Backlog,
  backlogSchema,
  checkBacklog,
  coverageFindings,
  type Epic,
  epicDescription,
  findingsToText,
  mapAdfText,
  maskBacklog,
  saveBacklog,
  dependencyIds,
  LAYERS,
  type Story,
  storyDescription,
} from "./backlog.js";
import { atlassianCall, decisionComment, type PublishKit } from "./publish.js";
import { contextLanguage } from "./checks.js";
import type { DetailedDesign } from "./design/detailed-schema.js";
import { planSubtasks, type SubtaskMode } from "./subtasks.js";

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

type BacklogMeta = ArtifactMeta & { backlog?: Backlog };

/** Fields a project requires on create, by level, as the user gave them: kept per project in the context. */
type LevelFields = Partial<Record<"epic" | "story" | "subtask", Record<string, unknown>>>;

/** Fields that may be set on create: custom fields and the standard ones a project may require. People (assignee, reporter) are not: they would be kept. */
const SETTABLE_FIELD = /^(customfield_\d+|components|fixVersions|versions|priority|duedate|environment|security)$/;
/** A value naming a person, which is never kept. */
const namesPerson = (value: unknown): boolean =>
  Array.isArray(value) ? value.some(namesPerson) : !!value && typeof value === "object" && Object.entries(value).some(([k, v]) => /^(accountId|emailAddress|username)$/.test(k) || namesPerson(v));
const levelFields = z
  .record(z.string().regex(SETTABLE_FIELD, "must be a custom field id such as customfield_10100, or components, fixVersions, versions, priority, duedate, environment or security"), z.unknown())
  .refine((o) => Object.keys(o).length <= 20, "at most 20 fields")
  .refine((o) => !namesPerson(o), "must not name a person (accountId, emailAddress, username): set people in Jira, with a default or an automation");
const fieldsArg = z
  .object({ epic: levelFields.optional(), story: levelFields.optional(), subtask: levelFields.optional() })
  .strict()
  .describe(
    'Fields the project requires when an issue is created, by level, in Jira\'s REST format: {"epic": {"customfield_10011": "{summary}"}, "story": {"customfield_10100": {"value": "CRM Team"}, "components": [{"name": "Salesforce"}]}}. ' +
      'Find them with jira_fields. "{summary}" stands for the issue\'s summary. Set only on create. Kept for the project once a publish with them went through, so later publishes reuse them; a level given replaces that level only. ' +
      'Pass a level as {} to forget it, or {} to forget them all (with the next publish that has something to write).',
  );

/** The fields kept for a project in a context. */
function savedFields(contexts: PublishKit["contexts"], context: string, projectKey: string): LevelFields | undefined {
  const all = contexts.get(context)?.settings.jiraFields as Record<string, LevelFields> | undefined;
  const kept = all?.[projectKey];
  return kept && typeof kept === "object" ? kept : undefined;
}

/** The story points field kept for a project in a context. */
function savedPointsField(contexts: PublishKit["contexts"], context: string, projectKey: string): string | undefined {
  const all = contexts.get(context)?.settings.jiraStoryPointsField as Record<string, unknown> | undefined;
  const kept = all?.[projectKey];
  return typeof kept === "string" && /^customfield_\d+$/.test(kept) ? kept : undefined;
}

type MappingEntry = JiraMapping["items"][string];

/** A Jira document without what is not text or format: the ids its editor generates (localId), attributes left empty, and the order of keys. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([k]) => k !== "localId")
      .map(([k, v]) => [k, canonical(v)] as const)
      .filter(([k, v]) => k !== "attrs" || Object.keys((v ?? {}) as object).length > 0)
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
}

/** What publishing writes of an issue, as Jira holds it: its summary and description, hashed. */
export const contentHash = (state: Pick<IssueState, "summary" | "description">) => hash(JSON.stringify({ summary: state.summary, description: canonical(state.description ?? null) }));

/**
 * How an edit made in Jira was told: "content" (summary, description or story points), "moved" to
 * another epic, "timestamp" (published before next.24: any change counts, a comment too), or
 * "unknown" (Jira could not be read back after our last write).
 */
type JiraEdit = "content" | "moved" | "timestamp" | "unknown";

/** What a publish would write of an issue besides its text: only what is written can be lost. */
type Writes = { pointsField?: string; points?: unknown; move?: boolean };

/** Whether the issue holds an edit made in Jira since our last write that writing it again would replace. */
export function editedSince(entry: MappingEntry, state: IssueState, writes: Writes = {}): JiraEdit | undefined {
  if (!entry.content) return !entry.updated ? "unknown" : entry.updated !== state.updated ? "timestamp" : undefined;
  if (contentHash(state) !== entry.content) return "content";
  if (writes.points !== undefined && state.points !== writes.points) {
    // Never written to this field: any value there is the team's.
    const before = entry.pointsField === writes.pointsField ? entry.points : undefined;
    if (state.points !== before) return "content";
  }
  return writes.move && (state.parentKey ?? "") !== (entry.parent ?? "") ? "moved" : undefined;
}

/** Records what Jira holds of an issue now, as the baseline the next publish compares with. */
function setBaseline(entry: MappingEntry, state: IssueState, writes: Writes): void {
  entry.updated = state.updated;
  entry.content = contentHash(state);
  entry.parent = state.parentKey;
  entry.pointsField = writes.points !== undefined ? writes.pointsField : undefined;
  entry.points = writes.points !== undefined ? state.points : undefined;
}

/** A field value with each string masked, so what is kept holds no personal data in clear. */
async function maskLeaves(value: unknown, mask: (t: string) => Promise<string>): Promise<unknown> {
  if (typeof value === "string") return mask(value);
  if (Array.isArray(value)) return Promise.all(value.map((v) => maskLeaves(v, mask)));
  if (value && typeof value === "object") return Object.fromEntries(await Promise.all(Object.entries(value).map(async ([k, v]) => [k, await maskLeaves(v, mask)] as const)));
  return value;
}

/** A field value with each string's pseudonyms put back, and "{summary}" made the issue's summary. */
function fieldValue(value: unknown, reveal: (t: string) => string, summary: string): unknown {
  if (typeof value === "string") return reveal(value).split("{summary}").join(summary);
  if (Array.isArray(value)) return value.map((v) => fieldValue(v, reveal, summary));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fieldValue(v, reveal, summary)]));
  return value;
}

type JiraTarget = {
  context: string;
  artifactId: string;
  projectKey: string;
  epicIssueType: string;
  storyIssueType: string;
  storyPointsField?: string;
  fields?: LevelFields;
  subtasks: boolean;
  subtaskMode: SubtaskMode;
  detailedDesignId?: string;
  subtaskIssueType?: string;
  epics?: string[];
  overwrite?: string[];
};

/** One epic or story, masked, and what publishing does with it. */
interface PlannedItem {
  id: string;
  level: "epic" | "story" | "subtask";
  /** The masked summary. */
  summary: string;
  /** "skip" is for won't-have items, which stay out of Jira; "keep" for issues edited in Jira, left as they are there. */
  action: "create" | "update" | "unchanged" | "skip" | "keep";
  skipReason?: string;
  key?: string;
  /** Hash of the masked fields and labels sent, so a change to anything else never forces an update. */
  hash: string;
  /** Masked: summary, description (ADF) and, when asked, story points. */
  fields: { summary: string; description: AdfNode } & Record<string, unknown>;
  /** Masked labels. */
  labels: string[];
  epicId?: string;
  /** A sub-task's story id. */
  parentId?: string;
  /** The issue as it is in Jira now (in clear: for the approval page only). */
  current?: IssueState;
  /** Whether someone edited the issue in Jira since our last write, and how that was told. */
  editedInJira?: JiraEdit;
  /** A kept story that the backlog would move to another epic. */
  wouldMove?: { from?: string; to?: string };
  /** The issue this item was published to no longer exists, so it is created again. */
  recreate?: boolean;
  /** A story that changes epic in Jira: `to` is the epic's key, or undefined when the epic is created in this run. */
  move?: { from?: string; to?: string };
}

const EDIT_NOTE: Record<JiraEdit, string> = {
  content: "edited in Jira since the last publish",
  moved: "moved to another epic in Jira since the last publish",
  timestamp: "changed in Jira since the last publish (published before next.24, so a comment or a status change counts too)",
  unknown: "maybe edited in Jira: it could not be read back after the last publish",
};

/** Labels the publisher sets itself; replaced on every update. */
const MANAGED_LABEL = new RegExp(`^(sf-agent-po|spike|moscow-.+|layer-(?:${LAYERS.join("|")}))$`);

/** On update, keeps labels added in Jira and replaces the ones this backlog set before. */
export function mergeLabels(current: string[], previous: string[] | undefined, ours: string[]): string[] {
  const ownedBefore = new Set(previous ?? []);
  return [...new Set([...current.filter((l) => !MANAGED_LABEL.test(l) && !ownedBefore.has(l)), ...ours])];
}

/** Runs `fn` over `items` with at most `limit` calls in flight, keeping the order of results. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** The labels publishing sets on an epic or story. */
/**
 * The order issues are written in: the epics, then the stories in build order (the backlog's
 * sequence), each followed by its sub-tasks. Jira ranks a new issue last, so a first publish puts
 * the stories on the board in build order; issues already there keep the rank the team gave them.
 * A backlog with no sequence keeps the order it has.
 */
export function writeOrder<T extends { id: string; level: PlannedItem["level"]; parentId?: string }>(items: readonly T[], backlog: Pick<Backlog, "sequence">): T[] {
  if (!backlog.sequence?.length) return [...items];
  const at = new Map(backlog.sequence.map((id, i) => [id, i]));
  // Epics first; then each story at its place in the sequence, its sub-tasks right after it; ties as listed.
  const key = (x: T, i: number): number[] => {
    if (x.level === "epic") return [0, 0, 0, i];
    const story = x.level === "subtask" ? (x.parentId ?? "") : x.id;
    return [1, at.get(story) ?? Number.MAX_SAFE_INTEGER, x.level === "subtask" ? 1 : 0, i];
  };
  const compare = (a: number[], b: number[]) => {
    for (let n = 0; n < a.length; n++) if (a[n] !== b[n]) return a[n]! - b[n]!;
    return 0;
  };
  return items
    .map((x, i) => ({ x, k: key(x, i) }))
    .sort((a, b) => compare(a.k, b.k))
    .map(({ x }) => x);
}

/** A story's labels in Jira: a spike and an enabler also carry their type. */
export const storyLabels = (story: Story): string[] =>
  labelsFor(story, [...(story.type === "spike" || story.type === "enabler" ? [story.type] : []), ...(story.layer ? [`layer-${story.layer}`] : [])]);

export const labelsFor = (item: Epic | Story, extra: string[] = []) => [...new Set(["sf-agent-po", ...(item.labels ?? []), ...(item.priority ? [`moscow-${item.priority}`] : []), ...extra])];

/** A story's fields as publishing sends them, masked. */
export function storyFields(story: Story, backlog: Backlog, titles: Map<string, string>, storyPointsField?: string): PlannedItem["fields"] {
  return {
    summary: story.summary,
    description: storyDescription(story, backlog, titles),
    // Points are only ever set, never cleared, so an estimate made in Jira survives a backlog without one.
    ...(storyPointsField && story.storyPoints ? { [storyPointsField]: story.storyPoints } : {}),
  };
}

/** The story points a publish writes for an item, if any, and where. */
const writesOf = (item: Pick<PlannedItem, "fields">, pointsField: string | undefined): Writes => {
  const points = pointsField ? item.fields[pointsField] : undefined;
  return points === undefined ? {} : { pointsField, points };
};

/** What publishing records of what it sent, to see whether an item changed since. */
export const itemHash = (fields: PlannedItem["fields"], labels: string[]) => hash(JSON.stringify({ ...fields, labels }));

/** Jira's limit on a summary, which a real value can take the summary past. */
const SUMMARY_MAX = 255;
export const oneLine = (s: string) => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length <= SUMMARY_MAX ? flat : flat.slice(0, SUMMARY_MAX).replace(/[\uD800-\uDBFF]$/, "");
};

/**
 * A publish that stopped part-way. `done` lists what was written, from masked fields: it is
 * added to the error after the message is masked, so its pseudonyms stay as they are.
 */
export class PartialPublishError extends Error {
  constructor(
    message: string,
    readonly done: string,
  ) {
    super(message);
  }
}

const jira = <T>(what: string, run: () => Promise<T>) => atlassianCall("Jira", what, run);

export function registerBacklogTools(server: McpServer, kit: PublishKit): void {
  const { contexts, masker, guard, contextName, lock } = kit;
  /** The context's masked documents: the only ones the check and the descriptions may quote. */
  const maskedDocs = (context: string) => contexts.documents(context).filter((d) => d.masked);

  /**
   * The quality check, with the context's confirmed requirements when the server keeps them: an
   * item may cite only those. A backlog that cites some is told which ones no story delivers; one
   * that cites none (from before requirements, or of part of the work) is not.
   */
  const quality = (context: string, backlog: Backlog) => {
    const confirmed = kit.requirements?.list(context).filter((r) => r.status === "confirmed");
    const findings = checkBacklog(backlog, maskedDocs(context), contextLanguage(contexts, context), confirmed ? { requirements: confirmed } : {});
    const cites = backlog.epics.some((e) => e.requirementIds?.length || e.stories.some((s) => s.requirementIds?.length));
    return confirmed && cites ? [...findings, ...coverageFindings(backlog, confirmed, "warning")] : findings;
  };

  const loadBacklog = (context: string, artifactId: string) => {
    const doc = getArtifact(contexts, context, artifactId);
    const meta = doc.metadata as BacklogMeta;
    if (doc.kind !== "backlog" || !meta.backlog) throw new Error(`${artifactId} is not a backlog artifact.`);
    return { doc, meta, backlog: meta.backlog };
  };

  server.registerTool(
    "backlog_save",
    {
      title: "Save backlog",
      description:
        "Saves a backlog of epics and user stories as a versioned artifact in the requirement context and runs the quality check. " +
        "Saving again with the same title creates a new version; keep epic and story ids stable so Jira issues are updated rather than duplicated. " +
        "Keep the pseudonyms from the inputs (such as [PERSON_1]) as they are: their real values are put back when the user approves a publish. " +
        "Personal data written in clear is masked when the backlog is saved.",
      inputSchema: { context: contextName, backlog: backlogSchema },
    },
    guard(async ({ context, backlog: written }: { context: string; backlog: Backlog }) => {
      const { backlog, hidden } = await maskBacklog(masker, context, written);
      const doc = saveBacklog(contexts, context, backlog);
      const meta = doc.metadata;
      const stories = backlog.epics.reduce((n, e) => n + e.stories.length, 0);
      const note = hidden ? ` ${hidden} value(s) written in clear were masked; use the pseudonyms in later versions.` : "";
      return text(
        `Saved backlog "${doc.title}" as ${doc.id}, version ${meta.version} (${backlog.epics.length} epics, ${stories} stories, status ${meta.status}).${note}\n\n` +
          findingsToText(quality(context, backlog)),
      );
    }),
  );

  server.registerTool(
    "backlog_get",
    {
      title: "Get backlog",
      description: "Returns a saved backlog as JSON, in the shape backlog_save expects, so it can be revised with its ids intact.",
      inputSchema: { context: contextName, artifactId: z.string() },
      annotations: { readOnlyHint: true },
    },
    guard(async ({ context, artifactId }: { context: string; artifactId: string }) => {
      const { meta, backlog } = loadBacklog(context, artifactId);
      const published = meta.jira
        ? `\n\nPublished to Jira project ${meta.jira.projectKey}: ${Object.entries(meta.jira.items)
            .map(([id, i]) => `${id}=${i.key}`)
            .join(", ")}`
        : "";
      return text(`${JSON.stringify(backlog, null, 2)}${published}`);
    }),
  );

  server.registerTool(
    "backlog_check",
    {
      title: "Check backlog quality",
      description: "Runs the backlog quality check: structure, INVEST signals, testable acceptance criteria, and traceability to the context inputs.",
      inputSchema: { context: contextName, artifactId: z.string() },
      annotations: { readOnlyHint: true },
    },
    guard(async ({ context, artifactId }: { context: string; artifactId: string }) => {
      const { backlog } = loadBacklog(context, artifactId);
      return text(findingsToText(quality(context, backlog)));
    }),
  );

  /** Works out every create, update and skip, from the masked backlog and what Jira holds now. */
  const plan = async (args: JiraTarget, doc: Artifact, meta: BacklogMeta, backlog: Backlog, client: AtlassianClient) => {
    const errors = checkBacklog(backlog, []).filter((f) => f.level === "error");
    if (errors.length) throw new Error(`Fix the backlog errors before publishing:\n${findingsToText(errors)}`);
    if (meta.jira && meta.jira.projectKey !== args.projectKey) {
      throw new Error(`This backlog was published to Jira project ${meta.jira.projectKey}. Publish to that project, or save the backlog under a new title for ${args.projectKey}.`);
    }
    // Only the epics named, with their stories and sub-tasks: the rest of the backlog is not read from Jira, shown or written.
    const scope = args.epics?.length ? new Set(args.epics) : undefined;
    const unknownEpics = (args.epics ?? []).filter((id) => !backlog.epics.some((e) => e.id === id));
    if (unknownEpics.length) throw new Error(`This backlog has no epic ${unknownEpics.join(", ")}. Its epics: ${backlog.epics.map((e) => e.id).join(", ")}.`);
    const epicOf = new Map(backlog.epics.flatMap((e) => [[e.id, e.id] as const, ...e.stories.map((s) => [s.id, e.id] as const)]));
    /** An epic, story or sub-task (its id starts with its story's) of an epic left out. Ids no longer in the backlog are not. */
    const outOfScope = (id: string) => {
      const epic = epicOf.get(id.split(":")[0]!);
      return !!scope && !!epic && !scope.has(epic);
    };
    const project = await jira("return the project", () => client.getProject(args.projectKey));
    for (const type of [args.epicIssueType, args.storyIssueType]) {
      if (!project.issueTypes.includes(type)) throw new Error(`Project ${args.projectKey} has no issue type "${type}". Available: ${project.issueTypes.join(", ")}.`);
    }

    const titles = new Map(maskedDocs(args.context).map((d) => [d.id, d.title]));
    const mapping: JiraMapping = structuredClone(meta.jira) ?? { projectKey: args.projectKey, items: {}, links: [] };

    const items: PlannedItem[] = [];
    const add = (item: Epic | Story, level: PlannedItem["level"], skipReason: string | undefined, fields: PlannedItem["fields"], labels: string[], epicId?: string) => {
      const known = mapping.items[item.id];
      if (!known && item.jiraKey && !item.jiraKey.startsWith(`${args.projectKey}-`)) throw new Error(`${item.id} revises ${item.jiraKey}, which is not in project ${args.projectKey}.`);
      items.push({
        id: item.id,
        level,
        summary: item.summary,
        action: skipReason ? "skip" : "create",
        skipReason,
        key: known?.key ?? item.jiraKey,
        hash: itemHash(fields, labels),
        fields,
        labels,
        epicId,
      });
    };
    for (const epic of backlog.epics) {
      const epicSkipped = epic.priority === "wont";
      add(epic, "epic", epicSkipped ? "won't have" : undefined, { summary: epic.summary, description: epicDescription(epic, backlog, titles) }, labelsFor(epic));
      for (const story of epic.stories) {
        const skipReason = epicSkipped ? `its epic ${epic.id} is won't have` : story.priority === "wont" ? "won't have" : undefined;
        const fields = storyFields(story, backlog, titles, args.storyPointsField);
        add(story, "story", skipReason, fields, storyLabels(story), epic.id);
      }
    }

    // Sub-tasks from the detailed design that builds this backlog: one per component change (under the first story that needs it, or each story it cites, by mode).
    const notes: string[] = [];
    const found = args.subtasks ? designFor(args.context, doc.id, args.detailedDesignId) : undefined;
    const design = found?.chosen;
    if (found?.note) notes.push(found.note);
    let subtaskType: string | undefined;
    let unmatched: string[] = [];
    let plannedTasks = 0;
    let elsewhereTasks = 0;
    if (design) {
      const types = project.subtaskTypes ?? [];
      if (args.subtaskIssueType && !types.includes(args.subtaskIssueType))
        throw new Error(`Project ${args.projectKey} has no sub-task issue type "${args.subtaskIssueType}". Available: ${types.join(", ") || "none"}.`);
      subtaskType = args.subtaskIssueType ?? types.find((t) => /^sub-?task$/i.test(t.replace(/\s+/g, ""))) ?? types[0];
      const storyItems = new Map(items.filter((i) => i.level === "story").map((i) => [i.id, i]));
      const planned = planSubtasks(backlog, design.design, design.doc.title, (story) => mapping.items[story.id]?.key ?? story.jiraKey, {
        mode: args.subtaskMode,
        skipped: (story) => storyItems.get(story.id)?.action === "skip",
        known: (id) => !!mapping.items[id],
        previous: (id) => !!mapping.subtasks?.includes(id),
      });
      unmatched = planned.unmatched;
      plannedTasks = planned.subtasks.length;
      if (!subtaskType) notes.push(`Project ${args.projectKey} has no sub-task issue type, so the ${planned.subtasks.length} sub-task(s) of the detailed design ${design.doc.id} are left out; the stories are published.`);
      else if (!planned.subtasks.length) notes.push(`The detailed design ${design.doc.id} gives no sub-task to these stories: its deployment list cites none of them.`);
      else {
        const byStory = new Map<string, PlannedItem[]>();
        for (const t of planned.subtasks) {
          const story = storyItems.get(t.storyId)!;
          const fields = { summary: t.summary, description: t.description };
          const labels = ["sf-agent-po"];
          const known = mapping.items[t.id];
          const item: PlannedItem = {
            id: t.id,
            level: "subtask",
            summary: t.summary,
            action: story.action === "skip" ? "skip" : "create",
            ...(story.action === "skip" ? { skipReason: `its story ${story.id} is not published` } : {}),
            ...(known ? { key: known.key } : {}),
            hash: hash(JSON.stringify({ ...fields, labels })),
            fields,
            labels,
            parentId: story.id,
          };
          byStory.set(story.id, [...(byStory.get(story.id) ?? []), item]);
        }
        // Each story's sub-tasks right after it: created once their story exists, and shown under it.
        items.splice(0, items.length, ...items.flatMap((i) => [i, ...(i.level === "story" ? (byStory.get(i.id) ?? []) : [])]));
        // A change these epics need that goes under a story of an epic left out (the first that needs it) waits for that epic's publish.
        const elsewhere = planned.subtasks.filter((t) => outOfScope(t.storyId) && !mapping.items[t.id] && storyItems.get(t.storyId)?.action !== "skip" && t.alsoFor.some((id) => !outOfScope(id)));
        elsewhereTasks = elsewhere.length;
        if (elsewhere.length)
          notes.push(
            `${elsewhere.length} sub-task(s) these epics also need go under a story of an epic left out, the first story that needs the change: ${elsewhere.map((t) => `${t.summary} (under ${t.storyId})`).join("; ")}. Publish epic ${[...new Set(elsewhere.map((t) => epicOf.get(t.storyId)))].join(", ")} to add them.`,
          );
      }
    }
    // Stories of the epics left out that a whole publish would skip (won't have): not linked to either.
    const skippedOutside = new Set(items.filter((i) => i.action === "skip" && outOfScope(i.id)).map((i) => i.id));
    if (scope) {
      items.splice(0, items.length, ...items.filter((i) => !outOfScope(i.id)));
      if (design && subtaskType && plannedTasks && !elsewhereTasks && !items.some((i) => i.level === "subtask")) notes.push(`The detailed design ${design.doc.id} gives no sub-task to the stories of epic ${args.epics!.join(", ")}.`);
    }

    // Two items writing to one issue would overwrite each other on every publish.
    // Issues of the epics left out are owned too, so an item of these epics cannot take one over.
    const owners = new Map(Object.entries(mapping.items).flatMap(([id, e]) => (outOfScope(id) ? [[e.key, id] as const] : [])));
    for (const item of items) {
      if (!item.key) continue;
      const other = owners.get(item.key);
      if (other) throw new Error(`${other} and ${item.id} both point at ${item.key} (through jiraKey or an earlier publish). Give the new item its own id, or remove its jiraKey.`);
      owners.set(item.key, item.id);
    }

    // Every issue this publish would touch: it may have been deleted, edited in Jira, or moved to another epic.
    const keyed = items.filter((i) => i.key && i.action !== "skip");
    const states = await mapLimit(keyed, 8, (i) =>
      client.getIssueState(i.key!, args.storyPointsField).catch((err) => {
        if (err instanceof AtlassianError && err.status === 404) return undefined;
        if (err instanceof AtlassianError) throw new Error(`Jira did not return ${i.key} (HTTP ${err.status}). Nothing was written.`);
        throw err;
      }),
    );
    keyed.forEach((item, n) => {
      const known = mapping.items[item.id];
      const state = states[n];
      if (!state) {
        if (!known) throw new Error(`${item.id} revises ${item.key}, which does not exist or is not visible. Fix its jiraKey or remove it.`);
        Object.assign(item, { action: "create", key: undefined, recreate: true });
        return;
      }
      item.current = state;
      item.action = known && known.hash === item.hash ? "unchanged" : "update";
    });

    // A sub-task still in Jira while its story is created again is left where it is, and a new one goes under the new story.
    const strays: string[] = [];
    for (const item of items) {
      if (item.level !== "subtask" || !item.current) continue;
      const story = items.find((i) => i.id === item.parentId)!;
      if (story.action === "create") {
        strays.push(`${item.id} (${item.key})`);
        Object.assign(item, { action: "create", key: undefined, current: undefined });
      }
    }

    // A story already in Jira moves when its epic is created in this run, or when it sits under another epic in Jira.
    const byId = new Map(items.map((i) => [i.id, i]));
    for (const item of items) {
      if (item.level !== "story" || !item.current) continue;
      const epic = byId.get(item.epicId!)!;
      const to = epic.action === "create" ? undefined : epic.key;
      if (to && item.current.parentKey === to) continue;
      item.move = { from: item.current.parentKey, to };
      item.action = "update";
    }

    // An issue edited in Jira since the last publish is left as it is there, unless the user named it to be replaced.
    const overwrite = new Set(args.overwrite ?? []);
    const notInPublish = [...overwrite].filter((id) => !byId.has(id));
    if (notInPublish.length)
      throw new Error(
        `overwrite names ${notInPublish.join(", ")}, which ${notInPublish.length > 1 ? "are" : "is"} not in this publish${scope ? ` (epic ${args.epics!.join(", ")} only)` : ""}. Name epic, story or sub-task ids of this backlog.`,
      );
    const sent = kit.feedback?.sent(args.context, doc.id);
    const flat = (t: string) => t.replace(/\s+/g, " ").trim();
    const real = (t: string) => flat(masker.unmask(args.context, t).text);
    /** Whether Jira still holds a story as it was last sent, for one with no content to compare with. */
    const asSent = (item: PlannedItem, state: IssueState) => {
      const was = item.level === "story" ? sent?.get(item.id) : undefined;
      if (!was || was.truncated || was.issueKey !== item.key || item.move) return false;
      const { points, pointsField } = writesOf(item, args.storyPointsField);
      const samePoints = points === undefined || state.points === points || state.points === (was.pointsField === pointsField ? was.points : undefined);
      return samePoints && real(was.summary) === flat(state.summary) && real(was.text) === flat(adfToText(state.description));
    };
    for (const item of items) {
      const known = mapping.items[item.id];
      if (!known || !item.current || item.action === "skip") continue;
      // An epic deleted in Jira leaves its stories without one: not a move the team made.
      const orphaned = !item.current.parentKey && !!item.epicId && !!byId.get(item.epicId)?.recreate;
      const writes = { ...writesOf(item, args.storyPointsField), move: !!item.move && !orphaned };
      const edit = editedSince(known, item.current, writes);
      if (edit && (edit === "content" || edit === "moved" || !asSent(item, item.current))) item.editedInJira = edit;
      // No content kept, and not edited since: what Jira holds is what was written.
      else if (!known.content) setBaseline(known, item.current, writes);
      if (!item.editedInJira) continue;
      if (overwrite.has(item.id)) item.action = "update";
      else if (item.action === "update") {
        if (item.move) item.wouldMove = item.move;
        delete item.move;
        item.action = "keep";
      }
    }

    // Dependency links between stories that do not exist yet. Won't-have stories are not in Jira to link.
    // A story of an epic left out is linked to only once it is in Jira; links between two of them wait for their own publish.
    const published = (id: string) => (byId.has(id) ? byId.get(id)!.action !== "skip" : outOfScope(id) && !skippedOutside.has(id) && !!mapping.items[id]);
    const keyOf = (id: string) => (byId.has(id) ? byId.get(id)!.key : mapping.items[id]?.key);
    const wanted = backlog.epics
      .flatMap((e) => e.stories)
      .flatMap((s) => dependencyIds(s).map((blocker) => ({ blocker, blocked: s.id })))
      .filter(({ blocker, blocked }) => (byId.has(blocker) || byId.has(blocked)) && published(blocker) && published(blocked));
    // Such a story is read from Jira: one deleted there is created again by its epic's publish, and one edited there keeps its warning for it.
    const outside = [...new Set(wanted.flatMap((l) => [l.blocker, l.blocked]).filter((id) => !byId.has(id)))];
    const outsideStates = await mapLimit(outside, 8, (id) => {
      const key = mapping.items[id]!.key;
      return client.getIssueState(key, args.storyPointsField).catch((err) => {
        if (err instanceof AtlassianError && err.status === 404) return undefined;
        if (err instanceof AtlassianError) throw new Error(`Jira did not return ${key} (HTTP ${err.status}). Nothing was written.`);
        throw err;
      });
    });
    const missing = outside.filter((_, n) => !outsideStates[n]);
    const editedOutside = new Set(outside.filter((id, n) => !!outsideStates[n] && !!editedSince(mapping.items[id]!, outsideStates[n]!)));
    if (missing.length)
      notes.push(
        `Not linked, as their issue is no longer in Jira: ${missing.map((id) => `${id} (${mapping.items[id]!.key})`).join(", ")}. Publish epic ${[...new Set(missing.map((id) => epicOf.get(id)))].join(", ")} to create them again; the links are added then.`,
      );
    const links = wanted
      .filter(({ blocker, blocked }) => !missing.includes(blocker) && !missing.includes(blocked))
      .filter(({ blocker, blocked }) => {
        const [a, b] = [keyOf(blocker), keyOf(blocked)];
        return !(a && b && mapping.links.includes(`${a}>${b}`));
      });

    // Issues published from ids no longer in the backlog, or sub-tasks not planned this time, are left alone.
    // Only those still open: one closed or deleted in Jira is dealt with, so it is not listed again on every publish.
    const left = Object.entries(mapping.items).filter(([id]) => !byId.has(id) && !outOfScope(id));
    const open = left.length
      ? await client.getStories(left.map(([, i]) => i.key)).then(
          (found) => (key: string) => !!found.get(key) && found.get(key)!.status !== "done",
          () => () => true, // best effort: listed when Jira cannot say
        )
      : () => true;
    const gone = left.filter(([, i]) => open(i.key));
    const orphans = gone.filter(([id]) => !id.includes(":")).map(([id, i]) => `${id} (${i.key})`);
    const unplanned = [...gone.filter(([id]) => id.includes(":")).map(([id, i]) => `${id} (${i.key})`), ...strays];
    return { project, mapping, items, links, orphans, unplanned, notes, unmatched, subtaskType, design: design?.doc, outOfScope, editedOutside };
  };

  /**
   * The detailed design whose deployment list gives the sub-tasks: the one named, or the newest
   * that builds this backlog. `note` tells the model which one, and what was left out.
   */
  const designFor = (context: string, backlogId: string, id?: string) => {
    const designs = maskedDocs(context).filter((d) => d.kind === "design" && (d.metadata as ArtifactMeta).artifact && (d.metadata as ArtifactMeta).artifactType === "detailed");
    const json = (d: (typeof designs)[number]) => (d.metadata as { design?: DetailedDesign }).design;
    if (id) {
      const doc = designs.find((d) => d.id === id);
      if (!doc) throw new Error(`${id} is not a detailed design in context "${context}".`);
      const design = json(doc);
      if (!design) throw new Error(`${id} was not written by the detailed design workflow, so it has no deployment list to make sub-tasks from.`);
      const other = design.scope?.backlogId && design.scope.backlogId !== backlogId ? ` Its stories come from another backlog (${design.scope.backlogId}): only the ones that are also in this backlog get sub-tasks.` : "";
      return { chosen: { doc, design }, note: `Sub-tasks come from the detailed design ${doc.id}.${other}` };
    }
    const linked = designs
      .filter((d) => json(d)?.scope?.backlogId === backlogId)
      .sort((a, b) => String((b.metadata as ArtifactMeta).savedAt ?? b.updatedAt).localeCompare(String((a.metadata as ArtifactMeta).savedAt ?? a.updatedAt)));
    if (!linked.length) {
      const any = designs.some((d) => json(d));
      return { chosen: undefined, note: any ? "No detailed design names this backlog in its scope, so no sub-task was planned: pass detailedDesignId to take them from one." : undefined };
    }
    const [doc, ...others] = linked;
    return {
      chosen: { doc: doc!, design: json(doc!)! },
      note: `Sub-tasks come from the detailed design ${doc!.id}, the newest that builds this backlog.${others.length ? ` Also building it, and left out: ${others.map((d) => d.id).join(", ")} (pass detailedDesignId to use one of them).` : ""}`,
    };
  };

  server.registerTool(
    "jira_fields",
    {
      title: "Required Jira fields",
      description:
        "Lists the fields a Jira project requires when an epic, a story or a sub-task is created, with the values Jira allows, and the fields that may hold story points. " +
        "Ask the user which value to use for each, then pass them to jira_publish as fields. Names and values are masked.",
      inputSchema: {
        context: contextName,
        projectKey: z.string().regex(/^[A-Z][A-Z0-9_]+$/, "must be a Jira project key such as PORT"),
        issueTypes: z.array(z.string().min(1)).min(1).max(5).default(["Epic", "Story"]).describe("The issue types to look at, as jira_publish names them (epicIssueType, storyIssueType, subtaskIssueType)."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard(async ({ context, projectKey, issueTypes }: { context: string; projectKey: string; issueTypes: string[] }) => {
      if (!kit.atlassian) throw new Error("Jira is not set up for this server.");
      const client = kit.atlassian();
      // Set by jira_publish itself, or by Jira.
      const own = new Set(["summary", "description", "project", "issuetype", "parent", "labels"]);
      const sections: string[] = [];
      for (const type of issueTypes) {
        const fields: CreateField[] = await client.createFields(projectKey, type).catch((err) => {
          if (err instanceof AtlassianError) throw new Error(`Jira refused to list the fields of ${type} in ${projectKey} (HTTP ${err.status}).${err.detail?.length ? ` Jira says: ${err.detail.join("; ")}` : ""}`);
          throw err;
        });
        const required = fields.filter((f) => f.required && !f.hasDefault && !own.has(f.id));
        const points = fields.filter((f) => /story ?points?|points? d'histoire|estimation/i.test(f.name) && f.type === "number");
        const lines = required.map((f) => {
          const values = f.allowed.length ? `; allowed: ${f.allowed.map((v) => (v.id ? `${v.name} (id ${v.id})` : v.name)).join(", ")}${f.allowedCount > f.allowed.length ? `, and ${f.allowedCount - f.allowed.length} more` : ""}` : "";
          const epicName = /^epic name$/i.test(f.name) ? ' (pass "{summary}" to use the epic\'s summary)' : "";
          const person = /\buser\b/.test(f.type) ? " (a person: give it a default in Jira, or set it there; jira_publish does not keep people)" : "";
          return `- ${f.id} "${f.name}" (${f.type})${epicName}${person}${values}`;
        });
        sections.push(
          [
            `${type}: ${required.length ? `${required.length} required field(s) Jira does not fill itself:` : "no required field beyond what jira_publish sets."}`,
            ...lines,
            ...(points.length ? [`Story points field: ${points.map((f) => `${f.id} "${f.name}"`).join(", ")} (pass it as storyPointsField).`] : []),
          ].join("\n"),
        );
      }
      // Jira's text is input, masked as such: a name that looks like a pseudonym is not taken for one.
      const masked = await masker.mask(context, sections.join("\n\n"));
      return text(
        `${masked.text}\n\n` +
          'Pass the values as fields to jira_publish, by level, in Jira\'s format: an option as {"value": "name"} or {"id": "10001"}, several as [{"name": "..."}]. Ask the user for any value you cannot tell.',
      );
    }),
  );

  server.registerTool(
    "jira_publish",
    {
      title: "Publish to Jira",
      description:
        "Creates and updates Jira epics and stories from a backlog artifact, and links dependent stories. The user sees every issue exactly as it will be written, " +
        "with the real values, in their browser, and Jira is written only if they approve it there; the call waits for them. " +
        "Updating replaces the summary and description of issues published before; labels added in Jira, status, assignee and comments are kept. " +
        "An issue whose summary, description, story points or epic were edited in Jira since the last publish is left as it is there, unless its id is in overwrite. " +
        "Publishing again updates the same issues.",
      inputSchema: {
        context: contextName,
        artifactId: z.string().describe("Id of the backlog artifact."),
        projectKey: z.string().regex(/^[A-Z][A-Z0-9_]+$/, "must be a Jira project key such as PORT"),
        epicIssueType: z.string().default("Epic"),
        storyIssueType: z.string().default("Story").describe('Used for stories, spikes and enablers (spikes also get the label "spike", enablers "enabler").'),
        storyPointsField: z
          .union([z.string().regex(/^customfield_\d+$/), z.literal("")])
          .optional()
          .describe(
            "Custom field id for story points in this Jira site, e.g. customfield_10016. Kept for the project once a publish with it went through, so later publishes reuse it. " +
              'Left out: the one kept for the project, or else points only appear in the description. "" stops setting story points and forgets the kept one.',
          ),
        subtasks: z
          .boolean()
          .default(true)
          .describe("Add the sub-tasks of the deployment list of the detailed design that builds this backlog."),
        subtaskMode: z
          .enum(["per-change", "per-story"])
          .default("per-change")
          .describe(
            '"per-change": one sub-task per component change, under the first story that needs it, naming the other stories. "per-story": one under every story the change cites. Sub-tasks already in Jira that a mode no longer plans are left as they are.',
          ),
        detailedDesignId: z.string().optional().describe("The detailed design to take the sub-tasks from. Left out: the newest one whose stories come from this backlog."),
        subtaskIssueType: z.string().optional().describe("The sub-task issue type. Left out: the project's own, read from Jira."),
        fields: fieldsArg.optional(),
        epics: z
          .array(z.string().min(1))
          .min(1)
          .optional()
          .describe(
            'Publish only these epics (ids such as "E4") with their stories and sub-tasks; the other epics are not read from Jira, shown or written. Left out: the whole backlog.',
          ),
        overwrite: z
          .array(z.string().min(1))
          .min(1)
          .optional()
          .describe(
            "Ids of epics, stories or sub-tasks (as this tool reported them) edited in Jira since the last publish whose Jira edits the user wants replaced by this backlog's version. " +
              "Left out, every issue edited in Jira is left as it is there. Pass only ids the user named, after telling them what is lost.",
          ),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    guard((input: JiraTarget, call) =>
      lock.run(`${input.context}:${input.artifactId}`, async () => {
        const { context } = input;
        // The story points field: given now, or kept for the project; "" sets none.
        const givenPoints = input.storyPointsField;
        const keptPoints = savedPointsField(contexts, context, input.projectKey);
        const args: JiraTarget = { ...input, storyPointsField: givenPoints === "" ? undefined : (givenPoints ?? keptPoints) };
        /** Keeps the field given (or forgets it, given ""), once Jira took it or the user approved. */
        let pointsKept = givenPoints === undefined || givenPoints === (keptPoints ?? "");
        const keepPoints = () => {
          if (pointsKept) return;
          pointsKept = true;
          contexts.updateSettings(context, (current) => {
            const projects = { ...((current.jiraStoryPointsField as Record<string, string> | undefined) ?? {}) };
            if (givenPoints) projects[args.projectKey] = givenPoints;
            else delete projects[args.projectKey];
            return { ...current, jiraStoryPointsField: projects };
          });
        };
        const { doc, meta, backlog } = loadBacklog(context, args.artifactId);
        if (!kit.atlassian) throw new Error("Jira is not set up for this server.");
        const client = kit.atlassian();
        const { project, mapping, items, links, orphans, unplanned, notes, unmatched, subtaskType, design, outOfScope, editedOutside } = await plan(args, doc, meta, backlog, client);
        const scoped = !!args.epics?.length;
        const only = scoped ? ` (epic ${args.epics!.join(", ")} only)` : "";
        // Saved with the mapping once the publish goes through (never on a rejection): where each change went this time. Those of epics left out stay.
        const plannedTasks = items.filter((i) => i.level === "subtask" && i.action !== "skip").map((i) => i.id);
        if (plannedTasks.length) mapping.subtasks = [...(mapping.subtasks ?? []).filter(outOfScope), ...plannedTasks];
        // What stays in Jira untouched, masked: the model tells the user which issues to close, as this tool never deletes.
        const keptItems = items.filter((i) => i.action === "keep");
        const notEdited = (args.overwrite ?? []).filter((id) => !items.find((i) => i.id === id)?.editedInJira);
        const leftInJira = [
          ...(keptItems.length
            ? [
                `Edited in Jira since the last publish, so left as they are there and not written: ${keptItems.map((i) => `${i.id} (${i.key}${i.editedInJira === "content" ? "" : `, ${EDIT_NOTE[i.editedInJira!]}`})`).join(", ")}. ` +
                  `Tell the user; to replace their Jira edits with this backlog's version, publish again with overwrite: ${JSON.stringify(keptItems.map((i) => i.id))}, only if the user asks for it.`,
              ]
            : []),
          ...(notEdited.length ? [`overwrite named ${notEdited.join(", ")}, not edited in Jira since the last publish: published as usual.`] : []),
          ...(orphans.length ? [`No longer in this backlog, left as they are in Jira: ${orphans.join(", ")}.`] : []),
          ...(unplanned.length ? [`Sub-tasks not planned in this publish, left as they are in Jira: ${unplanned.join(", ")}. Tell the user to close them in Jira if the work is covered elsewhere.`] : []),
        ];
        const noteText = notes.length || leftInJira.length ? `\n\n${[...notes, ...leftInJira].join("\n")}` : "";
        const version = doc.metadata.version;
        // The report credits the stories to the model label set when they were published.
        const publishedModel = () => {
          const m = contexts.get(context)?.settings.model;
          return typeof m === "string" && m.trim() ? m.trim() : undefined;
        };
        // Part of the backlog published: its status and published version stay those of the last whole publish.
        const markPublished = () =>
          updateArtifactMeta(contexts, context, doc, (m) =>
            scoped
              ? { jira: { ...mapping, ...(!mapping.model && publishedModel() && { model: publishedModel() }) } }
              : {
                  // Saved again while this ran: the new version is still unpublished.
                  status: m.version === version ? "published" : "changed",
                  jira: { ...mapping, publishedVersion: version, ...(publishedModel() && { model: publishedModel() }) },
                },
          );

        // A story as sent, masked, for the Jira diff to compare with.
        const sentStories = kit.feedback ? new Map(allStories(backlog).map(({ story }) => [story.id, story])) : undefined;
        const keepSent = (planned: PlannedItem[]) => {
          const stories = planned.flatMap((item) => {
            const story = item.level === "story" ? sentStories?.get(item.id) : undefined;
            const key = mapping.items[item.id]?.key;
            if (!story || !key) return [];
            const points = args.storyPointsField ? item.fields[args.storyPointsField] : undefined;
            return [
              {
                context,
                artifact: doc.id,
                item: item.id,
                artifactVersion: version,
                issueKey: key,
                summary: item.fields.summary,
                text: adfToText(item.fields.description),
                criteria: story.acceptanceCriteria.length,
                ...(typeof points === "number" && args.storyPointsField && { points, pointsField: args.storyPointsField }),
              },
            ];
          });
          kit.feedback?.saveSent(stories);
        };
        // Stories left unchanged are as they were sent (their hash matches): kept too, when they were not before.
        const keepUnchanged = () => {
          const keptBefore = kit.feedback?.sent(context, doc.id);
          keepSent(items.filter((i) => i.action === "unchanged" && !keptBefore?.has(i.id)));
        };
        const count = (a: PlannedItem["action"]) => items.filter((i) => i.action === a).length;
        const skipped = count("skip");
        const skippedItems = items.filter((i) => i.action === "skip" && i.level !== "subtask").length;
        const skippedTasks = skipped - skippedItems;
        const skippedNote =
          skippedItems || skippedTasks
            ? `\n\nSkipped ${[skippedItems ? `${skippedItems} won't-have item(s)` : "", skippedTasks ? `${skippedTasks} sub-task(s) of stories not published` : ""].filter(Boolean).join(" and ")}; they stay in the backlog only.`
            : "";
        if (!count("create") && !count("update") && !links.length) {
          // Nothing of it was ever in Jira (all won't have): nothing is recorded either.
          if (Object.keys(mapping.items).length) {
            keepUnchanged();
            markPublished();
            keepPoints();
          }
          const upToDate = keptItems.length ? `nothing else in Jira project ${args.projectKey} differs from this backlog${only}` : `Jira project ${args.projectKey} is already up to date${only}`;
          return text(`Nothing to publish: ${upToDate}.${skippedNote}${noteText}`);
        }

        // The real values, for the page and the write. Secrets and unknown pseudonyms stay masked.
        const kept = new Set<string>();
        const revealed = new Map<string, { type: string; value: string }>();
        const reveal = (t: string) => {
          const out = masker.unmask(context, t);
          out.kept.forEach((k) => kept.add(k));
          out.revealed.forEach((r) => revealed.set(`${r.type}\0${r.value}`, r));
          return out.text;
        };
        const label = (l: string) => reveal(l).replace(/\s+/g, "_");
        const written = new Map(
          items.map((i) => [
            i.id,
            {
              fields: { ...i.fields, summary: oneLine(reveal(i.fields.summary)), description: mapAdfText(i.fields.description, reveal) } as PlannedItem["fields"],
              labels: [...new Set(i.labels.map(label))],
            },
          ]),
        );
        const title = reveal(backlog.title);

        // The page: every issue as it will be written, and what Jira holds now.
        const issueType = (i: PlannedItem) => (i.level === "epic" ? args.epicIssueType : i.level === "subtask" ? subtaskType! : args.storyIssueType);
        const describe = (i: PlannedItem) => {
          const w = written.get(i.id)!;
          if (i.action === "skip") return `skipped, ${i.skipReason}${i.key ? `; ${i.key} is left as it is in Jira` : ""}`;
          if (i.action === "create") return `create ${issueType(i)}${i.recreate ? ` (its earlier issue ${mapping.items[i.id]!.key} was deleted)` : ""}`;
          if (i.action === "unchanged") return `unchanged ${i.key}`;
          if (i.action === "keep") {
            const how = EDIT_NOTE[i.editedInJira!];
            const moving = i.wouldMove ? `; it stays under ${i.wouldMove.from ? `epic ${i.wouldMove.from}` : "no epic"}` : "";
            return `left as it is, ${how}: ${i.key} is not written${moving} (to replace it, name ${i.id} in overwrite)`;
          }
          const notes = [
            i.current && i.current.summary !== w.fields.summary ? `its summary is now "${i.current.summary}"` : undefined,
            i.move ? `moves from ${i.move.from ? `epic ${i.move.from}` : "no epic"} to ${i.move.to ?? `the new epic ${i.epicId}`}` : undefined,
            i.editedInJira ? `WARNING: ${EDIT_NOTE[i.editedInJira]}, and named in overwrite: those edits will be replaced` : undefined,
            i.editedInJira && args.storyPointsField && i.current?.points !== undefined && w.fields[args.storyPointsField] !== undefined && i.current.points !== w.fields[args.storyPointsField]
              ? `Jira has ${i.current.points} story points`
              : undefined,
            i.level === "subtask" && i.current?.parentKey && i.current.parentKey !== mapping.items[i.parentId!]?.key ? `Jira shows it under ${i.current.parentKey}, where it stays` : undefined,
          ].filter(Boolean);
          return `update ${i.key}${notes.length ? `; ${notes.join("; ")}` : ""}`;
        };
        const indent = (s: string, by: string) => s.replace(/^/gm, by);
        const lines = items.flatMap((i) => {
          const w = written.get(i.id)!;
          const pad = i.level === "story" ? "    " : i.level === "subtask" ? "        " : "";
          // A sub-task's id repeats its summary: the summary is enough.
          const head = `${pad}${i.level === "subtask" ? "" : `${i.id} · `}${w.fields.summary}: ${describe(i)}`;
          if (i.action === "skip" || i.action === "unchanged" || i.action === "keep") return [head];
          const points = args.storyPointsField && w.fields[args.storyPointsField] !== undefined ? [`Story points (${args.storyPointsField}): ${String(w.fields[args.storyPointsField])}`] : [];
          const labels = i.action === "update" ? mergeLabels(i.current?.labels ?? [], mapping.items[i.id]?.labels?.map(label), w.labels) : w.labels;
          const body = [`Labels: ${labels.join(", ")}`, ...points, "", adfToText(w.fields.description).trim()].join("\n");
          return [head, indent(body, `${pad}  | `), ""];
        });
        // Fields the project requires on create: given now, or kept from an earlier publish.
        // A level given replaces that level of what is kept; {} given forgets them all.
        const given = args.fields;
        const forgetAll = !!given && !Object.keys(given).length;
        const extra: LevelFields = forgetAll ? {} : { ...savedFields(contexts, context, args.projectKey), ...given };
        const extraFor = (i: PlannedItem, summary: string) => {
          const set = extra[i.level];
          return set ? (fieldValue(set, reveal, summary) as Record<string, unknown>) : {};
        };
        const levelName = { epic: args.epicIssueType, story: args.storyIssueType, subtask: subtaskType ?? "Sub-task" } as const;
        const extraLines = (["epic", "story", "subtask"] as const).flatMap((level) => {
          const set = extra[level];
          if (!set || !Object.keys(set).length) return [];
          const shown = fieldValue(set, reveal, "<the issue's summary>") as Record<string, unknown>;
          return [`Set when ${levelName[level]} issues are created: ${Object.entries(shown).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(", ")}`];
        });
        const req: PublishRequest = {
          kind: "publish",
          target:
            `Jira project ${project.key} (${project.name}): ${count("create")} to create, ${count("update")} to update, ${count("unchanged")} unchanged, ` +
            `${skipped} skipped, ${count("keep") ? `${count("keep")} left as edited in Jira, ` : ""}${links.length} dependency link(s) to add` +
            (scoped ? `. Only epic ${args.epics!.join(", ")}, its stories and their sub-tasks: the other epics are left out` : "") +
            (count("update") ? ". Updating replaces the summary and description of those issues, and story points when set; labels added in Jira, status, assignee and comments are kept" : ""),
          title,
          body: [
            ...(extraLines.length ? [...extraLines, ""] : []),
            ...(design && subtaskType ? [`Sub-tasks (${subtaskType}) come from the detailed design "${reveal(design.title)}" and are listed under their story.`, ""] : []),
            ...lines,
            ...(links.length ? ["Dependency links (the first blocks the second):", ...links.map((l) => `- ${l.blocker} blocks ${l.blocked}`), ""] : []),
            ...(unmatched.length ? [`Its deployment list also cites stories that are not in this backlog, so they get no sub-task: ${unmatched.map(reveal).join(", ")}`] : []),
            ...notes.map(reveal),
            ...(orphans.length ? [`No longer in this backlog, left as they are in Jira: ${orphans.join(", ")}`] : []),
            ...(unplanned.length ? [`Sub-tasks not planned in this publish, left as they are in Jira: ${unplanned.map(reveal).join(", ")}`] : []),
          ]
            .join("\n")
            .trimEnd(),
          kept: [...kept],
        };
        const decision = await kit.reviewerFor(call).review(req);
        if (decision.digest !== requestDigest(req)) throw new Error("The decision does not match what was shown for approval, so nothing was written.");
        // What the page showed from Jira is in clear too, and the comment may quote it.
        const fromJira = [project.name, ...items.flatMap((i) => (i.current ? [i.current.summary, ...i.current.labels] : []))];
        const comment = () => decisionComment(masker, context, decision.comment, [...revealed.values(), ...fromJira.map((value) => ({ type: "PRIVATE", value }))]);
        if (decision.status !== "approved") {
          const why = decision.status === "expired" ? "did not approve it in time, or closed the page" : "rejected it";
          return text(`Nothing was written: the user ${why}.${await comment()}`);
        }

        // Kept for the project, masked: a level once an issue was created with it or the run went through, so values Jira refused are not kept; forgetting once approved.
        const keepLevels = (levels: Partial<Record<keyof LevelFields, Record<string, unknown> | undefined>>, all = false) =>
          contexts.updateSettings(context, (current) => {
            const projects = { ...((current.jiraFields as Record<string, LevelFields> | undefined) ?? {}) };
            const kept: LevelFields = all ? {} : { ...projects[args.projectKey] };
            for (const [level, value] of Object.entries(levels) as [keyof LevelFields, Record<string, unknown> | undefined][]) {
              if (value && Object.keys(value).length) kept[level] = value;
              else delete kept[level];
            }
            if (Object.keys(kept).length) projects[args.projectKey] = kept;
            else delete projects[args.projectKey];
            return { ...current, jiraFields: projects };
          });
        if (givenPoints === "") keepPoints();
        if (forgetAll) keepLevels({}, true);
        const forgotten = Object.fromEntries(Object.entries(given ?? {}).filter(([, v]) => v && !Object.keys(v).length));
        if (Object.keys(forgotten).length) keepLevels(forgotten);
        const toKeep = new Set((Object.keys(given ?? {}) as (keyof LevelFields)[]).filter((level) => Object.keys(given![level] ?? {}).length));
        const keepAfterCreate = async (level: keyof LevelFields) => {
          if (!toKeep.delete(level)) return;
          // Not kept if masking fails: kept unmasked never, and the publish goes on.
          const masked = await maskLeaves(given![level], async (t) => (await masker.maskOutput(context, t)).text).catch(() => undefined);
          if (masked) keepLevels({ [level]: masked as Record<string, unknown> });
        };
        const done: string[] = [];
        const save = () => updateArtifactMeta(contexts, context, doc, () => ({ jira: { ...mapping } }));
        // Best effort: what Jira holds after our write only serves to tell edits made there later, so failing to read it must not fail the publish.
        const readState = (id: string) =>
          client.getIssueState(mapping.items[id]!.key, args.storyPointsField).then(
            (state) => state,
            () => undefined,
          );
        // Left without one, the next publish leaves the issue as it is rather than risk replacing an edit.
        const refreshAfterWrite = async (item: PlannedItem) => {
          const state = await readState(item.id);
          if (!state) return;
          setBaseline(mapping.items[item.id]!, state, writesOf(item, args.storyPointsField));
          save();
        };
        // A link changes only the timestamp, which is all an issue published before next.24 has to tell edits by.
        const refreshAfterLink = async (id: string) => {
          const entry = mapping.items[id]!;
          const state = await readState(id);
          if (!state) return;
          entry.updated = state.updated;
          save();
        };
        // The mapping is saved right after every write, so a failure part-way never leads to duplicates on the next run.
        const record = async (item: PlannedItem, key: string, url: string) => {
          mapping.items[item.id] = { key, url, hash: item.hash, labels: item.labels };
          keepSent([item]);
          save();
          await refreshAfterWrite(item);
          // Jira took the story points field.
          if (args.storyPointsField && item.fields[args.storyPointsField] !== undefined) keepPoints();
        };
        const step = async <T>(what: string, run: () => Promise<T>) => {
          try {
            return await run();
          } catch (err) {
            // What Jira said is wrong (a required field, an unknown value): guard masks the whole message, as it may quote a value.
            const said = err instanceof AtlassianError && err.detail?.length ? ` Jira says: ${err.detail.join("; ")}` : "";
            const hint = /is required|required field|not valid|invalid/i.test(said) ? " Check the project's fields with jira_fields, then publish again with fields." : "";
            const why = err instanceof AtlassianError ? `Jira refused to ${what} (HTTP ${err.status}).${said}${hint}` : (err as Error).message;
            throw new PartialPublishError(
              why,
              `\nCompleted before the failure:\n${done.map((d) => `- ${d}`).join("\n") || "- nothing"}\n\n` +
                "Progress is saved. Fix the cause, then publish again: issues already created will be updated, not duplicated.",
            );
          }
        };

        const late: PlannedItem[] = [];
        for (const item of writeOrder(items, backlog)) {
          if (item.action === "unchanged" || item.action === "skip" || item.action === "keep") continue;
          const w = written.get(item.id)!;
          const parentKey = item.level === "subtask" ? mapping.items[item.parentId!]?.key : item.epicId ? mapping.items[item.epicId]?.key : undefined;
          // A sub-task is created under its story and stays there.
          const parent = parentKey && (item.action === "create" || item.move) ? { parent: { key: parentKey } } : {};
          if (item.action === "create") {
            const result = await step(`create ${item.id}`, () =>
              client.createIssue({ ...extraFor(item, w.fields.summary), project: { key: args.projectKey }, issuetype: { name: issueType(item) }, ...w.fields, labels: w.labels, ...parent }),
            );
            await record(item, result.key, result.url);
            await keepAfterCreate(item.level);
            done.push(`Created ${result.key} ${item.summary}`);
          } else {
            // Edited while the approval page was open: not what the user saw, so not replaced, even when named in overwrite.
            const now = await step(`return ${item.key}`, () => client.getIssueState(item.key!, args.storyPointsField));
            const seen = item.current!;
            if (contentHash(now) !== contentHash(seen) || now.parentKey !== seen.parentKey || (writesOf(item, args.storyPointsField).points !== undefined && now.points !== seen.points)) {
              late.push(item);
              continue;
            }
            const labels = mergeLabels(now.labels, mapping.items[item.id]?.labels?.map(label), w.labels);
            const result = await step(`update ${item.key}`, () => client.updateIssue(item.key!, { ...w.fields, labels, ...parent }));
            await record(item, result.key, result.url);
            done.push(`Updated ${result.key} ${item.summary}${item.move ? `, now under epic ${parentKey}` : ""}`);
          }
        }
        const edited = new Set([...late, ...items.filter((i) => i.editedInJira && i.action !== "update")].map((i) => i.id));
        for (const link of links) {
          const blocker = mapping.items[link.blocker]!.key;
          const blocked = mapping.items[link.blocked]!.key;
          await step(`link ${blocker} to ${blocked}`, () => client.linkBlocks(blocker, blocked));
          mapping.links.push(`${blocker}>${blocked}`);
          save();
          done.push(`Linked ${blocker} blocks ${blocked}`);
          // A new link changes both issues' timestamps; refreshed, so the next publish does not take it for an edit made in Jira.
          // Not for an issue edited in Jira (left as it is, or of an epic left out): its next publish still leaves it.
          for (const id of [link.blocker, link.blocked]) if (!editedOutside.has(id) && !edited.has(id)) await refreshAfterLink(id);
        }

        keepUnchanged();
        markPublished();
        keepPoints();
        // A run that went through keeps the levels no create tried: the user approved them, and Jira refused none.
        for (const level of [...toKeep]) await keepAfterCreate(level);
        const lateNote = late.length ? `\n\nEdited in Jira while the user was approving, so left as they are there and not written: ${late.map((i) => `${i.id} (${i.key})`).join(", ")}. Tell the user, and publish again to see them as they are now.` : "";
        return text(`Published to Jira project ${args.projectKey}${only}:\n${done.map((d) => `- ${d}`).join("\n") || "- nothing"}${skippedNote}${lateNote}${noteText}${await comment()}`);
      }),
    ),
  );
}
