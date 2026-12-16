import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { BackgroundIndexer, indexProject } from "@sf-agent-po/connectors";
import {
  ContextRepository,
  Database,
  Masker,
  MetadataIndex,
  newVaultKey,
  RequirementRepository,
  Vault,
  WorkflowRepository,
  WorkflowRunChangedError,
  type EntityDetector,
  type Span,
} from "@sf-agent-po/core";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalServer, createServer, impactKey, requestDigest, saveArtifact, submitStep, type Backlog, type ApprovalRequest, type Decision, type RequirementsRequest } from "../src/index.js";

const fakeModel =
  (names: readonly string[]): EntityDetector =>
  async (text) => {
    const spans: Span[] = [];
    for (const name of names) for (let i = text.indexOf(name); i >= 0; i = text.indexOf(name, i + 1)) spans.push({ start: i, end: i + name.length, type: "PER", source: "ner" });
    return spans;
  };

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

type Decide = (req: ApprovalRequest) => Partial<Decision>;

interface Store {
  db: Database;
  masker: Masker;
  contexts: ContextRepository;
  requirements: RequirementRepository;
  runs: WorkflowRepository;
  index: MetadataIndex;
}

function store(): Store {
  const db = new Database(":memory:");
  return {
    db,
    masker: new Masker({ vault: new Vault(db, newVaultKey()), model: fakeModel(["Karim Haddad"]) }),
    contexts: new ContextRepository(db),
    requirements: new RequirementRepository(db),
    runs: new WorkflowRepository(db),
    index: new MetadataIndex(db),
  };
}

/** A project with one object, Policy__c. */
function project(): string {
  const root = mkdtempSync(path.join(tmpdir(), "sf-agent-wfp-"));
  dirs.push(root);
  mkdirSync(path.join(root, "objects"));
  writeFileSync(path.join(root, "objects/Policy__c.object"), `<?xml version="1.0"?><CustomObject><label>Policy</label><fields><fullName>Status__c</fullName><label>Status</label><type>Text</type></fields></CustomObject>`);
  return root;
}

async function connect({ metadata = false, shared }: { metadata?: boolean; shared?: Store } = {}) {
  const st = shared ?? store();
  const { masker, contexts, requirements, runs, index } = st;
  const seen: ApprovalRequest[] = [];
  // Approves with every item kept unless a test says otherwise.
  let decide: Decide = () => ({});
  const workspace = mkdtempSync(path.join(tmpdir(), "sf-agent-wf-"));
  dirs.push(workspace);
  const server = createServer({
    contexts,
    masker,
    approval: new ApprovalServer(),
    recognizer: async () => {
      throw new Error("no OCR here");
    },
    version: "1.0.0",
    workflows: { requirements, runs },
    ...(metadata ? { metadata: { index, indexer: new BackgroundIndexer(index, { workspace }) } } : {}),
    reviewer: () => ({
      review: async (req) => {
        seen.push(structuredClone(req));
        const selected = req.kind === "requirements" ? (req as RequirementsRequest).items.map((i) => i.key) : req.kind === "scope" ? req.proposed.map((o) => o.name) : [];
        return { status: "approved", choice: "approved", missed: [], selected, digest: requestDigest(req), ...decide(req) };
      },
    }),
  });
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { type: string; text?: string }[]; isError?: boolean };
    return { ...r, text: r.content.map((c) => c.text ?? "").join("\n") };
  };
  const notes =
    contexts.documents("renewals").find((d) => d.source.includes("notes")) ??
    (
      await masker.addDocuments(contexts, "renewals", [
        { kind: "meeting-notes", title: "Workshop with Karim Haddad", source: "notes.md", content: "Karim Haddad wants the renewal letter sent 30 days before the end date." },
      ])
    )[0]!;
  return { call, seen, runs, requirements, contexts, notes, setDecide: (d: Decide) => (decide = d), client, store: st };
}

const wf = { context: "renewals", workflow: "sa_detailed_design" };
const kitOf = (st: Store) => ({ contexts: st.contexts, masker: st.masker, requirements: st.requirements, runs: st.runs, reviewerFor: () => ({ review: async () => ({ status: "expired" as const, missed: [], digest: "" }) }) });
const proposal = (sourceId: string) => ({ requirements: [{ kind: "functional", statement: "Send the renewal letter 30 days before the end date.", priority: "must", sourceIds: [sourceId] }] });

describe("workflow tools", () => {
  it("run a design workflow step by step: requirements confirmed on the page, then the saved design", async () => {
    const { call, seen, runs, notes } = await connect();
    // A run started before the design had section steps: it ends with the method step.
    runs.start("renewals", "sa_detailed_design", ["requirements", "design"]);
    const started = await call("workflow_start", wf);
    expect(started.isError).toBeFalsy();
    expect(started.text).toContain("Resuming the open run");
    expect(started.text).toContain("Step 1 of 2: Requirements");
    expect(started.text).toContain(`[${notes.id}] meeting-notes: Workshop with [PERSON_`);
    expect(started.text).not.toContain("Karim");

    // Not the current step; then an answer of the wrong shape counts as an attempt.
    const wrong = await call("workflow_submit", { ...wf, step: "design", answer: { artifactId: "doc-0000000000" } });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).toContain('the current step is "requirements"');
    const bad = await call("workflow_submit", { ...wf, step: "requirements", answer: { requirements: [{ kind: "wish", statement: "x" }] } });
    expect(bad.text).toContain("attempt 1 of 3; 2 left");
    expect(bad.text).toMatch(/ERROR \[requirements\.0\.kind\]/);

    // A JSON string is taken too; the page shows the real name, the run moves on.
    const ok = await call("workflow_submit", { ...wf, step: "requirements", answer: JSON.stringify(proposal(notes.id)) });
    expect(ok.text).toContain('Step "requirements" passed. 1 requirement(s) confirmed.');
    expect(ok.text).toContain("Step 2 of 2: Draft the detailed design");
    expect(ok.text).toContain("- R1 [functional, must] Send the renewal letter 30 days before the end date.");
    expect(ok.text).toContain("Solution Architect");
    expect(seen).toHaveLength(1);

    // Resumes the open run in a new chat.
    const resumed = await call("workflow_start", { ...wf, focus: "letters" });
    expect(resumed.text).toContain("Resuming the open run");
    expect(resumed.text).toContain("keeps the focus and industry it was started with");
    expect(resumed.text).toContain("1. Requirements (requirements): done. 1 requirement(s) confirmed.");

    // An input is not a design; a design saved in the run is.
    expect((await call("workflow_submit", { ...wf, step: "design", answer: { artifactId: notes.id } })).text).toContain("is not a detailed design");
    const saved = await call("design_save", { context: "renewals", title: "Renewals: detailed design", designType: "detailed", content: "# Design\nR1: a flow sends the letter for Karim Haddad." });
    const id = /as (doc-[0-9a-f]{10})/.exec(saved.text)![1]!;
    const done = await call("workflow_submit", { ...wf, step: "design", answer: { artifactId: id } });
    expect(done.text).toContain("Every step is done");
    expect(done.text).toContain("offer to publish it to Confluence");
    expect(runs.list("renewals")[0]).toMatchObject({ status: "done" });
    expect(runs.list("renewals")[0]!.steps.map((s) => [s.step, s.status, s.attempts])).toEqual([
      ["requirements", "passed", 1],
      ["design", "passed", 1],
    ]);
    expect(JSON.stringify(runs.list("renewals"))).not.toContain("Karim");

    const status = await call("workflow_status", { context: "renewals" });
    expect(status.text).toContain("Solution Architect: detailed design, done");
    expect((await call("workflow_step", wf)).text).toContain("No sa_detailed_design run is open");
  });

  it("saves a step as failed after three attempts and goes on", async () => {
    const { call, runs } = await connect();
    await call("workflow_start", { ...wf, workflow: "po_backlog" });
    const pb = { context: "renewals", workflow: "po_backlog", step: "requirements" };
    await call("workflow_submit", { ...pb, answer: { keep: true } });
    await call("workflow_submit", { ...pb, answer: { keep: true } });
    const third = await call("workflow_submit", { ...pb, answer: { keep: true } });
    expect(third.text).toContain('Step "requirements" failed its checks 3 times, so the run goes on without it.');
    expect(third.text).toContain("No requirement is confirmed yet");
    expect(third.text).toContain("Step 2 of 4: Epics");
    expect(third.text).toContain("No requirement is confirmed");
    const run = runs.open("renewals", "po_backlog")!;
    expect(run.steps[0]).toMatchObject({ status: "failed", attempts: 3 });
    expect((await call("workflow_status", { context: "renewals", workflow: "po_backlog" })).text).toContain("FAILED after the last attempt");
  });

  it("does not count a page the user closed, and counts a rejection with the user's comment", async () => {
    const { call, runs, notes, setDecide } = await connect();
    await call("workflow_start", wf);
    setDecide(() => ({ status: "expired" }));
    const expired = await call("workflow_submit", { ...wf, step: "requirements", answer: proposal(notes.id) });
    expect(expired.text).toContain("this did not count as an attempt");
    setDecide(() => ({ status: "rejected", comment: "Karim Haddad said 45 days" }));
    const rejected = await call("workflow_submit", { ...wf, step: "requirements", answer: proposal(notes.id) });
    expect(rejected.text).toContain("attempt 1 of 3");
    expect(rejected.text).toMatch(/The user's comment: \[PERSON_\d+\] said 45 days/);
    expect(runs.open("renewals", "sa_detailed_design")!.steps[0]).toMatchObject({ status: "pending", attempts: 1 });
  });

  it("restarts a run, and keeps confirmed requirements without asking again", async () => {
    const { call, seen, runs, notes } = await connect();
    await call("workflow_start", wf);
    await call("workflow_submit", { ...wf, step: "requirements", answer: proposal(notes.id) });
    const first = runs.open("renewals", "sa_detailed_design")!.id;
    const restarted = await call("workflow_start", { ...wf, restart: true, industry: "insurance", focus: "Letters for Karim Haddad" });
    expect(restarted.text).toContain(`the open one (${first}) is closed`);
    expect(restarted.text).toMatch(/Focus: Letters for \[PERSON_\d+\]/);
    expect(restarted.text).toContain('If the inputs have not changed since, answer {"keep": true}');
    expect(runs.get(first)!.status).toBe("closed");
    const kept = await call("workflow_submit", { ...wf, step: "requirements", answer: { keep: true } });
    expect(kept.text).toContain("1 requirement(s) kept: R1.");
    expect(seen).toHaveLength(1);
    expect(runs.open("renewals", "sa_detailed_design")!.options).toMatchObject({ industry: "insurance" });
    expect((await call("workflow_start", { ...wf, restart: true, industry: "space mining" })).isError).toBe(true);
  });

  it("adds a scope step to designs when metadata is on, which can be skipped only while nothing is indexed", async () => {
    const { call, notes } = await connect({ metadata: true });
    const started = await call("workflow_start", wf);
    expect(started.text).toContain("Step 1 of 12: Requirements");
    const scope = await call("workflow_submit", { ...wf, step: "requirements", answer: proposal(notes.id) });
    expect(scope.text).toContain("Step 2 of 12: Scope");
    expect(scope.text).toContain("Nothing is indexed");
    expect((await call("workflow_submit", { ...wf, step: "scope", answer: { keep: true } })).text).toContain("No scope is confirmed yet");
    expect((await call("workflow_submit", { ...wf, step: "scope", answer: { objects: ["Account"] } })).text).toContain("Nothing is indexed, so no scope can be confirmed");
    const skipped = await call("workflow_submit", { ...wf, step: "scope", answer: { skip: "The user has no org access yet." } });
    expect(skipped.text).toContain('Step "scope" passed with warnings');
    expect(skipped.text).toContain("Step 3 of 12: Stories in scope");
    // The backlog has one too.
    expect((await call("workflow_start", { ...wf, workflow: "po_backlog" })).text).toContain("Step 1 of 5: Requirements");
  });

  it("resumes a run with a scope step on a server without metadata, where the step can be skipped", async () => {
    const first = await connect({ metadata: true });
    await first.call("workflow_start", wf);
    await first.call("workflow_submit", { ...wf, step: "requirements", answer: proposal(first.notes.id) });
    const again = await connect({ shared: first.store });
    const resumed = await again.call("workflow_start", wf);
    expect(resumed.isError).toBeFalsy();
    expect(resumed.text).toContain("Step 2 of 12: Scope");
    expect((await again.call("workflow_submit", { ...wf, step: "scope", answer: { skip: "No metadata here." } })).text).toContain("Step 3 of 12");
  });

  it("confirms the scope of an indexed project through the step, and masks an unknown object's name", async () => {
    const { call, notes, store: st } = await connect({ metadata: true });
    await indexProject(st.index, project());
    await call("workflow_start", wf);
    await call("workflow_submit", { ...wf, step: "requirements", answer: proposal(notes.id) });
    const unknown = await call("workflow_submit", { ...wf, step: "scope", answer: { objects: ["Karim Haddad"] } });
    expect(unknown.text).toContain("attempt 1 of 3");
    expect(unknown.text).toMatch(/None of these objects is in .*: \[PERSON_\d+\]/);
    expect(unknown.text).not.toContain("Karim");
    expect((await call("workflow_submit", { ...wf, step: "scope", answer: { skip: "No time." } })).text).toContain("propose the objects instead of skipping");
    const ok = await call("workflow_submit", { ...wf, step: "scope", answer: { objects: ["Policy__c"], reason: "Renewals change policies." } });
    expect(ok.text).toContain('Step "scope" passed. Scope confirmed: Policy__c.');
    expect(ok.text).toContain("Step 3 of 12: Stories in scope");
    // The backlog keeps that scope, and its epics look up the org.
    const pb = { context: "renewals", workflow: "po_backlog" };
    await call("workflow_start", pb);
    const scope = await call("workflow_submit", { ...pb, step: "requirements", answer: { keep: true } });
    expect(scope.text).toContain("Step 2 of 5: Scope");
    const epics = await call("workflow_submit", { ...pb, step: "scope", answer: { keep: true } });
    expect(epics.text).toContain("Step 3 of 5: Epics");
    expect(epics.text).toMatch(/Confirmed scope in repo:[^\n]*: Policy__c/);
    expect(epics.text).toContain("A field or object the org lacks belongs in the foundation epic, with the access to it and the shared setup");
    // The stories look up each component, and say "new" only for what nothing shows.
    const reqs = (await call("workflow_status", pb)).text;
    const id = /\b(R\d+)\b/.exec(reqs)?.[1] ?? "R1";
    const stories = await call("workflow_submit", { ...pb, step: "epics", answer: { epics: [{ id: "E1", summary: "Renewal letters", outcome: "Clients renew on time.", priority: "must", requirementIds: [id] }] } });
    expect(stories.text).toContain("Stories and acceptance criteria");
    expect(stories.text).toMatch(/Confirmed scope in repo:[^\n]*: Policy__c/);
    expect(stories.text).toContain('Say "new" only for one that neither the index, an input nor the design shows');
    expect(stories.text.indexOf("Before writing a story's technical notes")).toBeLessThan(stories.text.lastIndexOf("do not state that an org component"));
  });

  it("names the indexed sources in the backlog when no scope is confirmed, and nothing without an index", async () => {
    // A run started before the backlog had a scope step goes on without it.
    const { call, notes, runs, store: st } = await connect({ metadata: true });
    await indexProject(st.index, project());
    const pb = { context: "renewals", workflow: "po_backlog" };
    runs.start("renewals", "po_backlog", ["requirements", "epics", "stories", "backlog"]);
    const epics = await call("workflow_submit", { ...pb, step: "requirements", answer: proposal(notes.id) });
    expect(epics.text).toContain("Step 2 of 4: Epics");
    expect(epics.text).toMatch(/Indexed: repo:/);
    expect(epics.text).not.toContain("Confirmed scope in");
    const plain = await connect();
    await plain.call("workflow_start", pb);
    const brief = await plain.call("workflow_submit", { ...pb, step: "requirements", answer: proposal(plain.notes.id) });
    expect(brief.text).toContain("Step 2 of 4: Epics");
    expect(brief.text).not.toContain("metadata_search");
  });

  it("refuses a record built on a step that moved meanwhile", async () => {
    const { call, runs, notes, store: st } = await connect();
    await call("workflow_start", wf);
    const before = runs.open("renewals", "sa_detailed_design")!;
    await call("workflow_submit", { ...wf, step: "requirements", answer: proposal(notes.id) });
    const kit = { contexts: st.contexts, masker: st.masker, requirements: st.requirements, runs, reviewerFor: () => ({ review: async () => ({ status: "expired" as const, missed: [], digest: "" }) }) };
    await expect(submitStep(kit, {} as never, before, "requirements", { keep: true })).rejects.toThrow(WorkflowRunChangedError);
    expect(runs.open("renewals", "sa_detailed_design")!.steps[0]).toMatchObject({ status: "passed", attempts: 0 });
  });

  it("takes only a design of the right type written in the run, and a backlog whose check has no error", async () => {
    const { call, notes, runs } = await connect();
    const save = (designType: string, content: string) => call("design_save", { context: "renewals", title: `Renewals ${designType}`, designType, content });
    const idOf = (t: string) => /as (doc-[0-9a-f]{10})/.exec(t)![1]!;
    const old = idOf((await save("detailed", "# Old design")).text);
    await new Promise((r) => setTimeout(r, 5));
    runs.start("renewals", "sa_detailed_design", ["requirements", "design"]);
    await call("workflow_submit", { ...wf, step: "requirements", answer: proposal(notes.id) });
    // Saved again unchanged: still the old version.
    await save("detailed", "# Old design");
    expect((await call("workflow_submit", { ...wf, step: "design", answer: { artifactId: old } })).text).toContain("was written before this run started");
    const detailed = idOf((await save("high-level", "# Detailed")).text);
    expect((await call("workflow_submit", { ...wf, step: "design", answer: { artifactId: detailed } })).text).toContain("is not a detailed design");
    await save("detailed", "# New design, R1");
    expect((await call("workflow_submit", { ...wf, step: "design", answer: { artifactId: old } })).text).toContain("Every step is done");

    const pb = { context: "renewals", workflow: "po_backlog" };
    // A backlog run started before the backlog had its steps.
    runs.start("renewals", "po_backlog", ["requirements", "backlog"]);
    await call("workflow_submit", { ...pb, step: "requirements", answer: { keep: true } });
    const story = (id: string) => ({ id, summary: "Send the letter", persona: "Renewals agent", want: "to send the letter", benefit: "clients renew", acceptanceCriteria: [{ given: "a policy", when: "30 days left", then: "a letter is sent" }], sourceIds: [notes.id] });
    const saved = await call("backlog_save", { context: "renewals", backlog: { title: "Renewals backlog", epics: [{ id: "E1", summary: "Renewal letters", outcome: "Clients renew on time", stories: [story("S1"), story("S1")] }] } });
    const sent = await call("workflow_submit", { ...pb, step: "backlog", answer: { artifactId: idOf(saved.text) } });
    expect(sent.text).toContain("ERROR [S1] Id S1 is used 2 times");
    expect(sent.text).toContain("quality check has errors");
  });

  it("reads an answer encoded twice, and masks a real name in an unknown key", async () => {
    const { call, notes } = await connect();
    await call("workflow_start", wf);
    const odd = await call("workflow_submit", { ...wf, step: "requirements", answer: { ...proposal(notes.id), "Karim Haddad": 1 } });
    expect(odd.text).toContain("attempt 1 of 3");
    expect(odd.text).not.toContain("Karim");
    const twice = await call("workflow_submit", { ...wf, step: "requirements", answer: JSON.stringify(JSON.stringify(proposal(notes.id))) });
    expect(twice.text).toContain('Step "requirements" passed');
  });

  it("keeps the output language with the context and tells it in every brief", async () => {
    const { call, contexts } = await connect();
    expect((await call("workflow_start", wf)).text).toContain("Output language: English.");
    const fr = await call("workflow_start", { ...wf, workflow: "po_backlog", language: "fr" });
    expect(fr.text).toContain("Output language: French. Write every requirement, design section and story in French");
    expect(contexts.get("renewals")?.settings.language).toBe("fr");
    expect((await call("workflow_step", wf)).text).toContain("Output language: French.");
    expect((await call("workflow_start", { ...wf, language: "de" })).isError).toBe(true);
    // Changed while a run is open: said once. A call that fails leaves it as it was.
    const back = await call("workflow_start", { ...wf, language: "en" });
    expect(back.text).toContain("Resuming the open run");
    expect(back.text).toContain("The output language is now English (it was French)");
    expect((await call("workflow_start", { ...wf, restart: true, industry: "space mining", language: "fr" })).isError).toBe(true);
    expect(contexts.get("renewals")?.settings.language).toBe("en");
  });

  it("lets a story review end without saved stories", async () => {
    const { call } = await connect();
    const review = { context: "renewals", workflow: "po_review_stories" };
    expect((await call("workflow_start", review)).text).toContain("Step 1 of 1: Review the stories");
    const done = await call("workflow_submit", { ...review, step: "review", answer: { none: "The user only wanted comments." } });
    expect(done.text).toContain("No stories saved");
    expect(done.text).toContain("Every step is done");
  });

  it("writes a backlog epic by epic, traced to the confirmed requirements, and saves it once every Must is delivered or explained", async () => {
    const { call, notes, contexts, runs, store: st } = await connect();
    const pb = { context: "renewals", workflow: "po_backlog" };
    const submit = (step: string, answer: unknown) => call("workflow_submit", { ...pb, step, answer });
    expect((await call("workflow_start", pb)).text).toContain("Step 1 of 4: Requirements");
    const req = (kind: string, statement: string, priority: string) => ({ kind, statement, priority, sourceIds: [notes.id] });
    const epicsBrief = await submit("requirements", {
      requirements: [
        req("functional", "Send the renewal letter 30 days before the end date.", "must"),
        req("compliance", "Keep each renewal letter for 10 years for the audit.", "must"),
        req("functional", "Show the letter history on the policy.", "should"),
      ],
    });
    expect(epicsBrief.text).toContain("Step 2 of 4: Epics");
    expect(epicsBrief.text).toContain("**Epics** describe a business outcome");
    expect(epicsBrief.text).toContain("with a foundation epic first when the work adds or changes objects, fields or access");
    expect(epicsBrief.text).toContain("- **Salesforce build order.** Build in layers, each standing on the ones before it: 1. Data model");
    expect(epicsBrief.text).toContain("- **Order.** List the epics in the order they are built");

    const epic = (id: string, summary: string, requirementIds: string[]) => ({ id, summary, outcome: "Clients renew their policies on time.", priority: "must", requirementIds, sourceIds: [notes.id] });
    const wrong = await submit("epics", { epics: [epic("E1", "Renewal letters", ["R1", "R9"]), epic("E1", "Letter archive", [])] });
    expect(wrong.text).toContain("attempt 1 of 3");
    expect(wrong.text).toContain("ERROR [E1] Id E1 is used 2 times");
    expect(wrong.text).toContain("ERROR [E1] R9 is not a confirmed requirement");
    expect(wrong.text).toContain("WARNING [R2] Must requirement R2 is cited by no epic");

    const storiesBrief = await submit("epics", { epics: [epic("E1", "Renewal letters for Karim Haddad", ["R1", "R3"]), epic("E2", "Letter archive", ["R2"])] });
    expect(storiesBrief.text).toContain('Step "epics" passed. 2 epics: E1, E2. Cites R1, R2, R3.');
    expect(storiesBrief.text).toContain("Step 3 of 4: Stories and acceptance criteria");
    expect(storiesBrief.text).toMatch(/Write the stories of epic E1, "Renewal letters for \[PERSON_\d+\]"/);
    expect(storiesBrief.text).toContain("reasons and technical notes included: do not state that an org component");
    expect(storiesBrief.text).toMatch(/Length limits, in characters[^\n]*stories\[\]: summary \d+/);
    expect(storiesBrief.text).toContain("Epics after this one: E2.");
    expect(storiesBrief.text).toContain("Submit one epic at a time, in the order of the epics.");
    expect(storiesBrief.text).toContain("- **Enabler stories** build what has no end-user value on its own");
    expect(storiesBrief.text).toContain('put it in dependsOn with the reason ({"id": "S3", "reason": "creates Renewal_Date__c"})');
    expect(storiesBrief.text).toContain('"layer": "data-model" | "security" | "automation"');

    const story = (id: string, more: Record<string, unknown> = {}) => ({
      id,
      summary: "Send the renewal letter",
      persona: "Renewals agent",
      want: "the letter sent 30 days before the end date",
      benefit: "clients renew on time",
      acceptanceCriteria: [{ given: "a policy ending in 30 days", when: "the nightly job runs", then: "a renewal letter is sent to the policyholder" }],
      priority: "must",
      layer: "automation",
      ...more,
    });
    expect(await submit("stories", { epicId: "E9", stories: [story("S1")] })).toMatchObject({ text: expect.stringContaining("E9 is not an epic of this backlog: use one of E1, E2.") });
    // The epics are written in the order the epics step gave them: the build order.
    const early = await submit("stories", { epicId: "E2", stories: [story("S3")] });
    expect(early.text).toContain("ERROR [epicId] Write the epics in build order: E1 comes before E2. Submit the stories of E1 first.");
    // Which epic comes next is not the answer's content: no attempt is used.
    expect(early.text).not.toContain("attempt 2 of 3");
    const stale = runs.open("renewals", "po_backlog")!;
    // A story may depend on one of an epic not written yet, until the last epic.
    // In a run, every story gives its layer.
    // A dependency object with no reason is told so, not that it should be an id.
    const noLayer = await submit("stories", { epicId: "E1", stories: [story("S1", { layer: undefined }), story("S2", { dependsOn: [{ id: "S1" }] })] });
    expect(noLayer.text).toMatch(/layer[^\n]*give the story's layer: one of data-model, security, automation/);
    expect(noLayer.text).toMatch(/dependsOn[^\n]*give why the story waits for it/);
    // A story listed before one of the same epic it depends on is a warning.
    const next = await submit("stories", {
      epicId: "E1",
      stories: [story("S2", { dependsOn: ["S1"], requirementIds: ["R1"] }), story("S1", { requirementIds: ["R1"], dependsOn: ["S3"], builds: ["Renewal_Letter__c"] })],
    });
    expect(next.text).toContain("The stories of E1 passed: 2 stories (S2, S1). Next: epic E2. It has warnings: tell the user about them.");
    expect(next.text).toContain("WARNING [S2] S2 depends on S1, which is listed after it: list the epic's stories in build order");
    expect(next.text).toContain("WARNING [S1] Depends on S3, which is not a story written so far");
    expect(next.text).toContain("WARNING [E1] E1 cites R3, but none of its stories delivers it");
    // Another chat that read the run before E1 was written cannot write over it.
    await expect(submitStep({ ...kitOf(st), runs }, {} as never, stale, "stories", { epicId: "E1", stories: [story("S3")] })).rejects.toThrow(WorkflowRunChangedError);
    expect(next.text).toContain('Write the stories of epic E2, "Letter archive"');
    expect(next.text).toContain("- E1: S2 Send the renewal letter; S1 Send the renewal letter (builds Renewal_Letter__c)");
    expect(next.text).toContain("This is the last epic");
    // A fresh epic gets its own three attempts.
    expect(runs.open("renewals", "po_backlog")!.steps[2]).toMatchObject({ status: "pending", attempts: 0 });

    const twice = await submit("stories", { epicId: "E2", stories: [story("S1")] });
    expect(twice.text).toContain("ERROR [S1] Id S1 is used 2 times");
    // The last epic: every dependency is due. Revising E1 keeps E2's failed attempts.
    const due = await submit("stories", { epicId: "E2", stories: [story("S4", { summary: "Archive the letter", uses: ["Renewal_Letter__c"] })] });
    expect(due.text).toContain("attempt 2 of 3");
    expect(due.text).toContain("ERROR [S1] Depends on S3, which is not a story written so far: every dependency must name a story of the backlog.");
    // Once every epic is written, a story that uses what another builds must depend on it.
    expect(due.text).toContain('ERROR [S4] S4 uses Renewal_Letter__c, which S1 builds, but does not depend on it: add {"id": "S1", "reason": "builds Renewal_Letter__c"} to its dependsOn. (Submit its epic again with the dependency.)');
    const revised = await submit("stories", { epicId: "E1", stories: [story("S1", { requirementIds: ["R1"], builds: ["Renewal_Letter__c"] }), story("S2", { dependsOn: ["S1"], requirementIds: ["R1"] })] });
    expect(revised.text).toContain("The stories of E1 were revised");
    expect(runs.open("renewals", "po_backlog")!.steps[2]).toMatchObject({ status: "pending", attempts: 2 });
    // What the high-level design adds and no story builds is a warning.
    saveArtifact(contexts, "renewals", {
      kind: "design",
      title: "Renewals: high-level design",
      content: "# Renewals",
      artifactType: "high-level",
      extra: { design: { dataModel: { objects: [{ name: "Renewal_Letter__c", status: "new", fields: [{ name: "Sent_On__c", status: "existing" }] }, { name: "Letter_Archive__c", status: "new" }] } } },
    });
    const assembleBrief = await submit("stories", {
      epicId: "E2",
      stories: [story("S3", { dependsOn: [{ id: "S1", reason: "builds Renewal_Letter__c" }], uses: ["Renewal_Letter__c"], summary: "Archive the letter" })],
    });
    expect(assembleBrief.text).toContain('Step "stories" passed with warnings');
    expect(assembleBrief.text).toContain("3 stories in 2 epics.");
    expect(assembleBrief.text).toContain("WARNING [design] The design's new object Letter_Archive__c is built by no story");
    expect(assembleBrief.text).not.toContain("Renewal_Letter__c is built by no story");
    expect(assembleBrief.text).toContain("Step 4 of 4: Assemble and save the backlog");
    // The step's findings are the whole backlog's, the earlier epics' included.
    expect(assembleBrief.text).toContain("WARNING [E1] E1 cites R3");
    expect(assembleBrief.text).toMatch(/Confirmed requirements no story delivers:\n- R2 .*\n- R3 /);

    const missing = await submit("assemble", {
      title: "Renewals backlog",
      decisions: [
        { id: "D1", title: "Letter channel", choice: "Post only", requirementIds: ["R9"] },
        { id: "D1", title: "Archive owner", choice: "Records team" },
      ],
    });
    expect(missing.text).toContain("ERROR [D1] R9 is not a confirmed requirement.");
    expect(missing.text).toContain("ERROR [D1] Two decisions have the id D1.");
    expect(missing.text).not.toMatch(/\[D1\][^\n]*Left from an earlier step/);
    expect(missing.text).toContain("ERROR [R2] Must requirement R2 is delivered by no story");
    expect(missing.text).toContain("WARNING [R3] Should requirement R3 is delivered by no story.");
    const done = await submit("assemble", {
      title: "Renewals backlog",
      summary: "Letters and their archive.",
      openQuestions: [{ question: "How long must Karim Haddad's letters be kept?", owner: "Compliance officer" }],
      gaps: [
        { requirementId: "R2", reason: "The archive is set up by the records team." },
        { requirementId: "R1", reason: "Not needed." },
      ],
      decisions: [{ id: "D1", title: "Letter channel", choice: "Post only, signed by Karim Haddad", reason: "Customers asked for paper", requirementIds: ["R1"] }],
    });
    expect(done.text).toContain("WARNING [R1] R1 is delivered by a story, so it is not a gap");
    expect(done.text).toMatch(/Step "assemble" passed with warnings: tell the user about them\. Saved as doc-[0-9a-f]{10}, version 1: Renewals backlog \(2 epics, 3 stories\)\./);
    expect(done.text).toContain("Every step is done");
    expect(done.text).toContain("offer to publish it to Jira with jira_publish");

    const saved = contexts.documents("renewals").find((d) => d.kind === "backlog")!;
    expect(saved.content).toContain("Requirements: R1");
    // The server keeps the backlog in build order: S3 waits for S1, S2 too.
    expect((saved.metadata as { backlog: Backlog }).backlog.sequence).toEqual(["S1", "S2", "S3"]);
    expect(saved.content).toMatch(/## Build order\n\n\| # \| Story \| Epic \| Layer \| Waits for \|\n[^\n]+\n\| 1 \| S1 /);
    expect(saved.content).toContain("## Requirements not delivered\n- R2: The archive is set up by the records team.");
    expect(saved.content).not.toContain("Not needed");
    expect(saved.content).toMatch(/## Decisions\n- \*\*D1 Letter channel:\*\* Post only, signed by \[PERSON_\d+\]\. Reason: Customers asked for paper \(requirements: R1\)/);
    expect(saved.content).toMatch(/## E1: Renewal letters for \[PERSON_\d+\]/);
    const backlog = (saved.metadata as { backlog: { epics: { stories: { id: string; requirementIds?: string[] }[] }[]; openQuestions: { question: string }[] } }).backlog;
    expect(backlog.epics[0]!.stories.map((x) => x.requirementIds)).toEqual([["R1"], ["R1"]]);
    expect(backlog.openQuestions[0]!.question).toMatch(/\[PERSON_\d+\]/);
    expect(JSON.stringify(contexts.documents("renewals"))).not.toContain("Karim");
    expect(JSON.stringify(runs.list("renewals"))).not.toContain("Karim");

    // Saved by hand: an unknown requirement is an error, and an undelivered Must a warning.
    const byHand = await call("backlog_save", {
      context: "renewals",
      backlog: { title: "Renewals backlog by hand", epics: [{ id: "E1", summary: "Renewal letters", outcome: "Clients renew on time", stories: [story("S1", { requirementIds: ["R1", "R7"] })] }] },
    });
    expect(byHand.text).toContain("ERROR [S1] R7 is not a confirmed requirement");
    expect(byHand.text).toContain("WARNING [R2] Must requirement R2 is delivered by no story");
    // One that cites no requirement is checked as before.
    const old = await call("backlog_save", { context: "renewals", backlog: { title: "Old backlog", epics: [{ id: "E1", summary: "Renewal letters", outcome: "Clients renew on time", stories: [story("S1", { sourceIds: [notes.id] })] }] } });
    expect(old.text).not.toContain("delivered by no story");
  });

  it("tells the model when the backlog has no epics to write stories for", async () => {
    const { call } = await connect();
    const pb = { context: "renewals", workflow: "po_backlog" };
    await call("workflow_start", pb);
    for (let i = 0; i < 3; i++) await call("workflow_submit", { ...pb, step: "requirements", answer: { keep: true } });
    const bad = { epics: [{ id: "E1", summary: "Letters", outcome: "Clients renew on time", requirementIds: ["R4"] }] };
    for (let i = 0; i < 2; i++) await call("workflow_submit", { ...pb, step: "epics", answer: bad });
    const stories = await call("workflow_submit", { ...pb, step: "epics", answer: bad });
    expect(stories.text).toContain('Step "epics" failed its checks 3 times');
    expect(stories.text).toContain("The epics step failed, so there is no epic to write stories for.");
    expect((await call("workflow_submit", { ...pb, step: "stories", answer: { epicId: "E1", stories: [] } })).text).toContain("attempt 1 of 3");
  });

  it("writes a high-level design section by section, checked against the index, and saves it with its traceability", async () => {
    const { call, notes, contexts, runs, store: st } = await connect({ metadata: true });
    await indexProject(st.index, project());
    const hld = { context: "renewals", workflow: "sa_high_level_design" };
    const submit = (step: string, answer: unknown) => call("workflow_submit", { ...hld, step, answer });
    const started = await call("workflow_start", hld);
    expect(started.text).toContain("Step 1 of 12: Requirements");
    const req = (kind: string, statement: string, priority: string) => ({ kind, statement, priority, sourceIds: [notes.id] });
    await submit("requirements", {
      requirements: [
        req("functional", "Send the renewal letter 30 days before the end date.", "must"),
        req("compliance", "Keep each renewal letter for 10 years for the audit.", "must"),
        req("non-functional", "The renewal page opens in under 2 seconds.", "should"),
        req("functional", "Send a renewal reminder by text message.", "must"),
      ],
    });
    const context = await submit("scope", { objects: ["Policy__c"], reason: "Renewals change policies." });
    expect(context.text).toContain("Step 3 of 12: Context and scope");

    const solutionBrief = await submit("context", { goals: ["Clients renew on time"], inScope: ["Renewal letters"], personas: [{ name: "The user", internal: true, does: "sends letters" }] });
    expect(solutionBrief.text).toContain('Step "context" passed with warnings');
    expect(solutionBrief.text).toContain('Persona "The user" is generic');
    expect(solutionBrief.text).toContain("Step 4 of 12: Current state");

    const ghost = await submit("current-state", { summary: "Policies live in Policy__c.", components: [{ type: "CustomObject", name: "Policy__c" }, { type: "Flow", name: "Ghost_Flow" }] });
    expect(ghost.text).toContain("ERROR [Ghost_Flow] Flow Ghost_Flow is not in the metadata index");
    const solution = await submit("current-state", { summary: "Policies live in Policy__c.", components: [{ type: "CustomObject", name: "Policy__c" }] });
    expect(solution.text).toContain("Step 5 of 12: Solution overview");
    // The length limits, so that an answer is not sent back for a long field.
    expect(solution.text).toContain(
      "Length limits, in characters for each text (each item of a list on its own); keep names and types short, and put the detail in the longer fields: orgStrategy 1000; components[]: name 200, type 80, purpose 1000;",
    );
    expect(solution.text).toContain("do not state that an org component, process or catalogue exists");
    expect(solution.text).toContain("Must requirement(s) no section addresses yet: R1, R2, R4.".replace("requirement(s)", "requirements"));
    expect(solution.text).toContain('The currentState section, as saved:\n{"summary":"Policies live in Policy__c."');

    const component = { id: "C1", name: "Renewal letters", type: "Flow", status: "new", purpose: "Sends the letters Karim Haddad asked for", requirementIds: ["R1", "R9"] };
    const unknownReq = await submit("solution", { overview: "A flow sends the letters.", orgStrategy: "The existing org.", components: [component] });
    expect(unknownReq.text).toContain("ERROR [C1] R9 is not confirmed requirement(s)");
    const dataModel = await submit("solution", {
      overview: "A flow sends the letters.",
      orgStrategy: "The existing org.",
      components: [{ ...component, requirementIds: ["R1"] }],
      diagram: { nodes: [{ id: "agent", label: "Renewals agent", kind: "user" }, { id: "sf", label: "Salesforce" }], edges: [{ from: "agent", to: "sf", label: "works renewals" }] },
    });
    expect(dataModel.text).toContain('Step "solution" passed. 1 component (1 new, 0 changed). Addresses R1.');
    expect(JSON.stringify(runs.open("renewals", "sa_high_level_design"))).not.toContain("Karim");

    const objects = [
      { name: "Policy__c", status: "changed", fields: [{ name: "Renewal_Date__c", type: "Date", status: "new" }, { name: "Status__c", type: "Text", status: "existing" }, { name: "Legacy__c", type: "Txt", status: "existing" }] },
      { name: "Letter", status: "new" },
    ];
    const badModel = await submit("data-model", { objects });
    expect(badModel.text).toContain("ERROR [Policy__c.Legacy__c] CustomField Policy__c.Legacy__c is not in the metadata index");
    expect(badModel.text).toContain('ERROR [Policy__c.Legacy__c] "Txt" is not a field type');
    expect(badModel.text).toContain("ERROR [Letter] A new object is custom");
    const letter = { name: "Letter__c", status: "new", relationships: [{ field: "Policy__c", to: "Policy__c", kind: "master-detail" }] };
    const automation = await submit("data-model", { objects: [{ ...objects[0]!, fields: objects[0]!.fields!.slice(0, 2) }, letter] });
    expect(automation.text).toContain("WARNING [Letter__c] New custom object Letter__c: say in whyNotStandard");
    expect(automation.text).toContain("WARNING [Letter__c.Policy__c] Say why master-detail to Policy__c");

    const flow = { id: "A1", name: "Send_Renewal_Letter", type: "record-triggered flow", status: "new", object: "Policy__c", event: "after-save", what: "Creates the letter.", why: "Simple same-record logic.", requirementIds: ["R1"] };
    await submit("automation", { automations: [flow] });
    await submit("integrations", { integrations: [] });

    const noMeasure = await submit("security", { sharing: [{ object: "Letter__c", internal: "controlled by parent" }] });
    expect(noMeasure.text).toContain("ERROR [R2] Compliance requirement R2 has no security measure");
    const impact = await submit("security", {
      sharing: [{ object: "Letter__c", internal: "controlled by parent" }],
      measures: [{ id: "S1", measure: "Letters are kept 10 years, then deleted by a scheduled job.", requirementIds: ["R2"] }],
      nonFunctional: [{ topic: "Performance", target: "The page opens in under 2 seconds.", requirementIds: ["R3"] }],
    });
    expect(impact.text).toContain("Step 10 of 12: Impact on the existing org and delivery");

    const changes = [
      { type: "CustomObject", name: "Policy__c", change: "modify", risk: "medium" },
      { type: "CustomField", name: "Policy__c.Renewal_Date__c", change: "add", risk: "low" },
      { type: "CustomObject", name: "Letter__c", change: "add", risk: "low" },
    ];
    const unchecked = await submit("impact", { changes });
    expect(unchecked.text).toContain("ERROR [CustomObject Policy__c] Run metadata_impact on CustomObject Policy__c (modify) first");
    expect((await call("metadata_impact", { context: "renewals", changes: [{ type: "CustomObject", name: "Policy__c", change: "modify" }] })).isError).toBeFalsy();
    // Kept as a hash of the type and real name: the same whether written masked, in clear, or as "Custom Object".
    expect(Object.keys(contexts.get("renewals")!.settings.impactChecked as object)).toEqual([impactKey("Custom Object", "policy__c")]);
    expect(JSON.stringify(contexts.get("renewals")!.settings.impactChecked)).not.toContain("olicy");
    const decisions = await submit("impact", { changes, delivery: "One release." });
    expect(decisions.text).toContain("WARNING [changes] The design changes Send_Renewal_Letter, not listed here.");

    const assemble = await submit("decisions", {
      decisions: [{ id: "D1", title: "Flow or Apex for the letter", options: ["Flow", "Apex"], choice: "Flow", reason: "Simple logic.", requirementIds: ["R1"] }],
      openQuestions: [{ question: "Which letter template?" }],
    });
    expect(assemble.text).toContain("WARNING [openQuestions.0] Name who should answer");
    expect(assemble.text).toContain("Step 12 of 12: Assemble and save the design");
    expect(assemble.text).toContain("- R4 [functional, must] Send a renewal reminder by text message.");

    const missing = await submit("assemble", { title: "Renewals: high-level design" });
    expect(missing.text).toContain("ERROR [R4] Must requirement R4 is addressed by no section");
    const done = await submit("assemble", { title: "Renewals for Karim Haddad", gaps: [{ requirementId: "R4", reason: "Text messages wait for the SMS provider." }] });
    expect(done.text).toContain('Step "assemble" passed. Saved as doc-');
    expect(done.text).toContain("Every step is done");
    const id = /Saved as (doc-[0-9a-f]{10})/.exec(done.text)![1]!;
    const doc = contexts.getDocument("renewals", id)!;
    expect(doc).toMatchObject({ kind: "design", masked: true, metadata: { artifact: true, artifactType: "high-level", version: 1, sourceIds: [notes.id] } });
    expect(doc.title).toMatch(/^Renewals for \[PERSON_\d+\]$/);
    expect(doc.content).toContain("## 16. Traceability");
    expect(doc.content).toContain("| R1 | must | Send the renewal letter 30 days before the end date. |");
    expect(doc.content).toContain("Solution: C1 Renewal letters; Automation: A1 Send_Renewal_Letter; Decisions: D1 Flow or Apex for the letter");
    expect(doc.content).toContain("Not addressed: Text messages wait for the SMS provider.");
    expect(doc.content).toContain("```mermaid diagram=solution\nflowchart LR");
    expect(doc.content).toContain("Policy__c ||--|{ Letter__c");
    expect(JSON.stringify(doc)).not.toContain("Karim");
    expect((doc.metadata.design as { solution: { components: unknown[] } }).solution.components).toHaveLength(1);
  });

  it("lets a design run started before the section steps end the old way", async () => {
    const { call, runs } = await connect();
    runs.start("renewals", "sa_high_level_design", ["requirements", "design"]);
    const resumed = await call("workflow_start", { context: "renewals", workflow: "sa_high_level_design" });
    expect(resumed.isError).toBeFalsy();
    expect(resumed.text).toContain("Step 1 of 2: Requirements");
    expect((await call("workflow_status", { context: "renewals" })).text).toContain("2. Draft the high-level design (design): to do");
  });

  it("writes a detailed design from the stories, with field tables, tests for every criterion and the deployment list", async () => {
    const { call, notes, contexts, store: st } = await connect({ metadata: true });
    await indexProject(st.index, project());
    const dd = { context: "renewals", workflow: "sa_detailed_design" };
    const submit = (step: string, answer: unknown) => call("workflow_submit", { ...dd, step, answer });
    const idOf = (t: string) => /(doc-[0-9a-f]{10})/.exec(t)![1]!;
    const ac = (then: string) => ({ given: "a policy", when: "30 days are left", then });
    const story = (id: string, criteria: ReturnType<typeof ac>[]) => ({ id, summary: `Story ${id}`, persona: "Renewals agent", want: "to send the letter", benefit: "clients renew", acceptanceCriteria: criteria, sourceIds: [notes.id] });
    const backlogId = idOf(
      (
        await call("backlog_save", {
          context: "renewals",
          backlog: { title: "Renewals backlog", epics: [{ id: "E1", summary: "Renewal letters", outcome: "Clients renew on time", stories: [story("S1", [ac("a letter is sent"), ac("the agent is told")]), story("S2", [ac("the date shows")])] }] },
        })
      ).text,
    );
    expect((await call("workflow_start", dd)).text).toContain("Step 1 of 12: Requirements");
    await submit("requirements", proposal(notes.id));
    expect((await submit("scope", { objects: ["Policy__c"] })).text).toContain("Step 3 of 12: Stories in scope");

    const s1 = { ref: "S1", summary: "Send the letter", requirementIds: ["R1"], acceptanceCriteria: [{ id: "AC1", text: "A letter is sent." }] };
    const s2 = { ref: "S2", summary: "Show the date", acceptanceCriteria: [{ id: "AC1", text: "The date shows." }] };
    const badScope = await submit("stories", { summary: "Renewal letters.", highLevelDesignId: notes.id, backlogId, stories: [s1, s2] });
    expect(badScope.text).toContain(`ERROR [highLevelDesignId] ${notes.id} is not a high-level design of this context.`);
    expect(badScope.text).toContain("ERROR [S1] S1 has 2 acceptance criteria in the backlog");
    const stories = [{ ...s1, acceptanceCriteria: [...s1.acceptanceCriteria, { id: "AC2", text: "The agent is told." }] }, s2];
    const dataModel = await submit("stories", { summary: "Renewal letters.", backlogId, stories });
    expect(dataModel.text).toContain("Step 4 of 12: Data model changes");

    const access = [{ permissionSet: "Renewals_Agent", edit: true }];
    const date = { name: "Renewal_Date__c", label: "Renewal date", type: "Date", status: "new", helpText: "When the policy renews.", access };
    const channel = { name: "Channel__c", label: "Channel", type: "Picklist", status: "new", helpText: "How the letter goes.", access };
    const status = { name: "Policy__c.Status__c", label: "Status", type: "Text", status: "existing" };
    const policy = { name: "Policy__c", status: "changed", stories: ["S1", "S2"], fields: [date, channel, status] };
    const noValues = await submit("data-model", { objects: [policy] });
    expect(noValues.text).toContain("ERROR [Policy__c.Channel__c] A picklist needs its values");
    const automation = await submit("data-model", { objects: [{ ...policy, fields: [date, { ...channel, picklistValues: ["Email", "Letter"] }, status] }] });
    expect(automation.text).toContain("Step 5 of 12: Automation");

    const flow = { id: "F1", name: "Policy_Renewal_Reminder", kind: "record-triggered", status: "new", object: "Policy__c", event: "update", runAs: "user", steps: ["Create the letter"], faultHandling: "Email the admin.", requirementIds: ["R1"], stories: ["S1"] };
    const apex = { id: "AP1", name: "RenewalService", kind: "service", status: "new", responsibility: "Sends letters.", sharing: "with sharing", userMode: false, bulk: "One query per batch.", testClass: "RenewalServiceTest", why: "Callouts.", stories: ["S1"] };
    const noTiming = await submit("automation", { flows: [flow], apex: [apex] });
    expect(noTiming.text).toContain("ERROR [F1] A record-triggered flow needs its object, event");
    const ui = await submit("automation", { flows: [{ ...flow, timing: "after-save" }], apex: [apex], orderNotes: "Runs after the existing status rule." });
    expect(ui.text).toContain("WARNING [AP1] RenewalService does not run its queries and DML in user mode");

    const panel = { name: "RenewalPanel", kind: "lwc", status: "new", purpose: "Shows the renewal.", stories: ["S2"] };
    expect((await submit("user-interface", { components: [panel] })).text).toContain("ERROR [RenewalPanel] A Lightning web component's name is camelCase");
    await submit("user-interface", { components: [{ ...panel, name: "renewalPanel" }] });
    await submit("integrations", { integrations: [] });

    expect((await submit("security", {})).text).toContain("ERROR [Renewals_Agent] The data model gives access through Renewals_Agent, which is neither described here");
    const tests = await submit("security", { permissionSets: [{ name: "Renewals_Agent", status: "new", purpose: "Agents renew policies.", grants: ["Policy__c: read, edit"], stories: ["S1"] }] });
    expect(tests.text).toContain("Step 9 of 12: Test approach");

    const test = (story: string, criterion: string) => ({ story, criterion, kind: "manual", test: "Check it by hand." });
    const untested = await submit("tests", { acceptance: [test("S1", "AC1"), test("S3", "AC1")] });
    expect(untested.text).toContain("ERROR [S1 AC2] No test is mapped to S1 AC2");
    expect(untested.text).toContain("ERROR [S2 AC1] No test is mapped to S2 AC1");
    expect(untested.text).toContain("ERROR [S3 AC1] S3 is not a story in scope.");
    const deployment = await submit("tests", {
      apex: [{ testClass: "RenewalServiceTest", covers: ["RenewalService"], scenarios: ["200 policies"] }],
      acceptance: [test("S1", "AC1"), test("S1", "AC2"), test("S2", "AC1")],
    });
    expect(deployment.text).toContain("Step 10 of 12: Deployment");
    // The brief lists what needs a deployment entry.
    expect(deployment.text).toContain("- CustomField Policy__c.Channel__c\n");
    expect(deployment.text).toContain("- ApexClass RenewalServiceTest\n");

    const components = [
      { type: "CustomObject", name: "Policy__c", change: "modify", stories: ["S1"] },
      { type: "CustomField", name: "Policy__c.Renewal_Date__c", change: "add", stories: ["S1"] },
      { type: "Flow", name: "Policy_Renewal_Reminder", change: "add", stories: ["S1"] },
    ];
    const unchecked = await submit("deployment", { components, rollback: "Deactivate the flow." });
    expect(unchecked.text).toContain("ERROR [CustomObject Policy__c] Run metadata_impact on CustomObject Policy__c (modify) first");
    await call("metadata_impact", { context: "renewals", changes: [{ type: "CustomObject", name: "Policy__c", change: "modify" }] });
    const decisions = await submit("deployment", { components, rollback: "Deactivate the flow." });
    expect(decisions.text).toContain("WARNING [Policy__c] CustomField Policy__c.Channel__c has no deployment entry.");
    expect(decisions.text).toContain("WARNING [AP1] ApexClass RenewalServiceTest has no deployment entry.");
    expect(decisions.text).toContain("WARNING [renewalPanel] LightningComponentBundle renewalPanel has no deployment entry.");

    const decisionsBrief = await submit("decisions", { decisions: [], openQuestions: [{ question: "Which template?", owner: "Business owner" }] });
    expect(decisionsBrief.text).toContain("Step 12 of 12: Assemble and save the design");
    expect((await submit("assemble", { title: "Renewal letters: detailed design", gaps: [{ story: "S9", reason: "Not needed." }] })).text).toContain("ERROR [S9] S9 is not a story in scope.");
    const done = await submit("assemble", { title: "Renewal letters: detailed design" });
    expect(done.text).toContain('Step "assemble" passed');
    const doc = contexts.getDocument("renewals", /Saved as (doc-[0-9a-f]{10})/.exec(done.text)![1]!)!;
    expect(doc).toMatchObject({ kind: "design", metadata: { artifactType: "detailed", sourceIds: [backlogId, notes.id] } });
    expect(doc.content).toContain("| Renewal_Date__c (new) | Renewal date | Date |");
    expect(doc.content).toContain("| S1 | AC2 | manual | Check it by hand. |");
    expect(doc.content).toContain("| S2 Show the date |  | Data model: Policy__c; User interface: renewalPanel | AC1 |");
    expect(doc.content).toContain("**Rollback:** Deactivate the flow.");
  });
});


describe("length limits in the briefs", () => {
  it("lists the short text fields of a schema, through arrays, defaults and unions", async () => {
    const { lengthLimits } = await import("../src/workflow/engine.js");
    const { z } = await import("zod");
    const schema = z.union([
      z.object({ a: z.string().trim().min(1).max(80), list: z.array(z.object({ b: z.string().max(200).optional(), long: z.string().max(4000) })).default([]) }),
      z.object({ a: z.string().max(60), keep: z.literal(true) }),
    ]);
    expect([...lengthLimits(schema)]).toEqual([
      ["a", 60],
      ["list[].b", 200],
    ]);
    // After a preprocess or a transform, and in an intersection.
    const after = z.object({ p: z.preprocess((v) => String(v), z.string().max(5)), t: z.string().transform((v) => v.trim()).pipe(z.string().max(7)) });
    const both = z.intersection(z.object({ l: z.string().max(9) }), z.object({ r: z.string().max(11) }));
    expect([...lengthLimits(after), ...lengthLimits(both)]).toEqual([
      ["p", 5],
      ["t", 7],
      ["l", 9],
      ["r", 11],
    ]);
  });
});
