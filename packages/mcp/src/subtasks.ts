// Jira sub-tasks from a detailed design (RM1, decision D7): each story gets one sub-task per
// component change the design's deployment list says it needs, such as "Create field
// Appointment__c.Channel__c". Everything here works on the masked backlog and design; the real
// values are put back only for the write (jira.ts).

import { sameComponent, type AdfNode, type Backlog, type Story } from "./backlog.js";
import type { DetailedDesign } from "./design/detailed-schema.js";

export interface PlannedSubtask {
  /** Its id in the Jira mapping: never a backlog id, which cannot hold a colon. */
  id: string;
  storyId: string;
  /** The other stories that need the change (per-change mode). */
  alsoFor: string[];
  /** Masked. */
  summary: string;
  /** Masked. */
  description: AdfNode;
}

export interface SubtaskPlan {
  subtasks: PlannedSubtask[];
  /** Story refs in the deployment list that are not stories of this backlog. */
  unmatched: string[];
}

const VERB = { add: "Create", modify: "Update", delete: "Delete" } as const;

/** What a Metadata API type is called in a summary. */
const NOUN: Record<string, string> = {
  customobject: "object",
  customfield: "field",
  recordtype: "record type",
  validationrule: "validation rule",
  flow: "flow",
  apexclass: "Apex class",
  apextrigger: "Apex trigger",
  lightningcomponentbundle: "Lightning web component",
  auradefinitionbundle: "Aura component",
  flexipage: "Lightning page",
  layout: "page layout",
  permissionset: "permission set",
  permissionsetgroup: "permission set group",
  custompermission: "custom permission",
  namedcredential: "Named Credential",
  externalcredential: "External Credential",
  sharingrules: "sharing rules",
  customlabel: "custom label",
  custommetadata: "custom metadata record",
  quickaction: "quick action",
  listview: "list view",
};
/** A Metadata API type as one key, whatever its spacing or case ("Custom Field" is CustomField). */
const typeKey = (type: string) => type.replace(/[^A-Za-z]/g, "").toLowerCase();
const noun = (type: string) => NOUN[typeKey(type)] ?? type;
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

const txt = (text: string): AdfNode => ({ type: "text", text });
const para = (text: string): AdfNode => ({ type: "paragraph", content: [txt(text)] });

/** What the design says about a component, in a sentence or two. */
function details(d: DetailedDesign, type: string, name: string): string[] {
  const t = noun(type);
  if (t === "field") {
    const [object, field] = name.split(".");
    const f = d.dataModel?.objects.find((o) => object && same(o.name, object))?.fields.find((x) => field && same(x.name, field));
    if (!f) return [];
    const size = f.precision ? ` (${f.precision}${f.scale !== undefined ? `, ${f.scale}` : ""})` : f.length ? ` (${f.length})` : "";
    return [
      `${f.label}: ${f.relationship ? `${f.type} to ${f.relationship.to}` : `${f.type}${size}`}${f.required ? ", required" : ""}${f.picklistValues.length ? `; values: ${f.picklistValues.join(", ")}` : ""}.`,
      ...(f.helpText ? [`Help text: ${f.helpText}`] : []),
      ...(f.access.length ? [`Access: ${f.access.map((a) => `${a.permissionSet} (${a.edit ? "edit" : "read"})`).join(", ")}.`] : []),
    ];
  }
  if (t === "object") {
    const o = d.dataModel?.objects.find((x) => same(x.name, name));
    return o ? [`${o.fields.length} field(s), ${o.recordTypes.length} record type(s), ${o.validationRules.length} validation rule(s) in the design.`] : [];
  }
  if (t === "flow") {
    const f = d.automation?.flows.find((x) => same(x.name, name));
    if (!f) return [];
    const on = [f.object, f.event, f.timing].filter(Boolean).join(", ");
    return [`${f.kind} flow${on ? ` on ${on}` : ""}.`, ...(f.steps.length ? [`Steps: ${f.steps.join("; ")}.`] : []), ...(f.faultHandling ? [`Faults: ${f.faultHandling}`] : [])];
  }
  if (t === "Apex class" || t === "Apex trigger") {
    const a = d.automation?.apex.find((x) => same(x.name, name));
    if (!a) return [];
    return [`${a.kind}${a.object ? ` on ${a.object}` : ""}.`, ...(a.responsibility ? [a.responsibility] : []), ...(a.testClass ? [`Test class: ${a.testClass}.`] : [])];
  }
  if (t === "validation rule") {
    // "Object.Rule": the rule of that object; a bare name only when no other object has a rule by it.
    const [object, rule] = name.includes(".") ? name.split(".") : [undefined, name];
    const found = (d.dataModel?.objects ?? []).filter((o) => !object || same(o.name, object)).flatMap((o) => o.validationRules.filter((x) => rule && same(x.name, rule)));
    const v = found.length === 1 ? found[0] : undefined;
    return v ? [`Error when: ${v.condition}`, `Message: ${v.message}`] : [];
  }
  return [];
}

/** "per-change": one sub-task per deployment entry, under the first story that needs it. "per-story": one under each story it cites. */
export type SubtaskMode = "per-change" | "per-story";

export interface PlanOptions {
  mode?: SubtaskMode;
  /** Stories this publish leaves out of Jira: a change goes under a published story when one cites it. */
  skipped?: (story: Story) => boolean;
  /** Sub-task ids already in Jira: a change keeps the story it was published under. */
  known?: (id: string) => boolean;
  /** Sub-task ids the last publish planned: preferred over other ids in Jira, so a change does not move back to a story it left. */
  previous?: (id: string) => boolean;
}

/**
 * The sub-tasks a detailed design gives a backlog's stories, one per component change in its
 * deployment list (by story id, or by the story's Jira key). By default each change is one
 * sub-task, under the story that builds it, or else the first in backlog order that cites it, naming the others; with
 * "per-story", each story it cites gets its own.
 */
export function planSubtasks(backlog: Backlog, design: DetailedDesign, designTitle: string, jiraKeyOf: (story: Story) => string | undefined, opts: PlanOptions = {}): SubtaskPlan {
  const { mode = "per-change", skipped = () => false, known = () => false, previous = () => false } = opts;
  const stories = backlog.epics.flatMap((e) => e.stories);
  const order = new Map(stories.map((s, i) => [s, i]));
  const byRef = new Map<string, Story>();
  for (const s of stories) {
    byRef.set(s.id, s);
    const key = jiraKeyOf(s);
    if (key) byRef.set(key, s);
  }
  const subtasks: PlannedSubtask[] = [];
  const seen = new Set<string>();
  const unmatched = new Set<string>();
  /** How many entries each component has had so far, in design order. */
  const entries = new Map<string, number>();
  for (const c of design.deployment?.components ?? []) {
    const cited: Story[] = [];
    for (const ref of c.stories) {
      const story = byRef.get(ref);
      if (!story) unmatched.add(ref);
      else if (!cited.includes(story)) cited.push(story);
    }
    if (!cited.length) continue;
    const name = c.name.trim();
    // A story that says it builds the component comes first, then backlog order (the build order, once the backlog has layers).
    const builds = (s: Story) => (s.builds ?? []).some((b) => sameComponent(b, name) || sameComponent(b, `${c.type} ${name}`));
    cited.sort((a, b) => Number(builds(b)) - Number(builds(a)) || order.get(a)! - order.get(b)!);
    // Stable across rewordings Salesforce treats as the same component: the type's letters and the name, in lower case.
    const component = `${typeKey(c.type)}:${name.toLowerCase()}`;
    // A component's second entry is a change of its own, with its own sub-task: ":2", ":3" in design order, whatever story it lands on.
    const nth = (entries.get(component) ?? 0) + 1;
    entries.set(component, nth);
    const idOf = (story: Story) => `${story.id}:${component}${nth > 1 ? `:${nth}` : ""}`;
    const live = cited.filter((s) => !skipped(s));
    const pick = (ok: (id: string) => boolean) => live.find((s) => !seen.has(idOf(s)) && ok(idOf(s)));
    const targets = mode === "per-story" ? cited : [pick(previous) ?? pick(known) ?? pick(() => true) ?? live[0] ?? cited[0]!];
    for (const story of targets) {
      if (seen.has(idOf(story))) continue;
      const id = idOf(story);
      seen.add(id);
      const others = mode === "per-story" ? [] : live.filter((s) => s !== story);
      const summary = `${VERB[c.change]} ${noun(c.type)} ${name}`;
      const lines = [
        `${VERB[c.change]} the ${c.type} ${name}.`,
        ...details(design, c.type, name),
        ...(c.notes ? [c.notes] : []),
        ...(others.length ? [`Also needed by: ${others.map((s) => `${s.id} ${s.summary}`).join("; ")}.`] : []),
      ];
      subtasks.push({
        id,
        storyId: story.id,
        alsoFor: others.map((s) => s.id),
        summary,
        description: { type: "doc", version: 1, content: [...lines.map(para), { type: "rule" }, para(`From the detailed design "${designTitle}".`)] },
      });
    }
  }
  return { subtasks, unmatched: [...unmatched] };
}
