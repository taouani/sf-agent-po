import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AtlassianError, type AtlassianClient } from "@sf-agent-po/connectors";
import { ContextRepository, Database, FeedbackRepository, Masker, newVaultKey, Vault, type EntityDetector, type Span } from "@sf-agent-po/core";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalServer, contentHash, createServer, getArtifact, updateArtifactMeta, mergeLabels, planSubtasks, requestDigest, saveArtifact, storyDescription, storyLabels, writeOrder, type ApprovalRequest, type Backlog, type Decision, type PublishRequest, type Reviewer, type Story } from "../src/index.js";
import type { JiraMapping } from "../src/artifacts.js";

const fakeModel =
  (names: readonly string[]): EntityDetector =>
  async (text) => {
    const spans: Span[] = [];
    for (const name of names) for (let i = text.indexOf(name); i >= 0; i = text.indexOf(name, i + 1)) spans.push({ start: i, end: i + name.length, type: "PER", source: "ner" });
    return spans;
  };

type Issue = { fields: Record<string, any>; updated: number; status?: "new" | "indeterminate" | "done" };

/** Jira as far as publishing uses it, recording every write. */
function fakeJira() {
  const issues = new Map<string, Issue>();
  const writes: { op: "create" | "update"; key: string; fields: Record<string, any> }[] = [];
  const links: string[] = [];
  let next = 1;
  let clock = 0;
  const fail: { on?: (op: string, fields: Record<string, any>) => boolean; noSubtasks?: boolean; requireTeam?: boolean; read?: (key: string) => boolean } = {};
  const client = {
    getProject: async (key: string) => {
      if (key !== "PORT") throw new AtlassianError("No project", 404);
      return { key, name: "Portal", issueTypes: ["Epic", "Story", "Task"], subtaskTypes: fail.noSubtasks ? [] : ["Sub-task"] };
    },
    createFields: async (project: string, type: string) => {
      if (project !== "PORT") throw new AtlassianError("No project", 404);
      const base = [
        { id: "summary", name: "Summary", required: true, hasDefault: false, type: "string", allowed: [], allowedCount: 0 },
        { id: "reporter", name: "Reporter", required: true, hasDefault: true, type: "user", allowed: [], allowedCount: 0 },
        { id: "customfield_10016", name: "Story Points", required: false, hasDefault: false, type: "number", allowed: [], allowedCount: 0 },
      ];
      const team = { id: "customfield_10100", name: "Team", required: true, hasDefault: false, type: "option", allowed: [{ id: "1", name: "CRM" }, { id: "2", name: "Lea Martin's squad" }], allowedCount: 2 };
      const epicName = { id: "customfield_10011", name: "Epic Name", required: true, hasDefault: false, type: "string", allowed: [], allowedCount: 0 };
      return type === "Epic" ? [...base, epicName] : [...base, team];
    },
    createIssue: async (fields: Record<string, any>) => {
      if (fail.on?.("create", fields)) throw new AtlassianError(`Bad request: summary "${fields.summary}" is invalid`, 400);
      if (fail.requireTeam && fields.issuetype?.name === "Story" && !fields.customfield_10100)
        throw new AtlassianError("Bad request", 400, [`customfield_10100: Team is required. Ask Karim Benali.`]);
      const key = `PORT-${next++}`;
      issues.set(key, { fields: structuredClone(fields), updated: ++clock });
      writes.push({ op: "create", key, fields });
      return { key, url: `https://acme.atlassian.net/browse/${key}` };
    },
    getIssueState: async (key: string, pointsField?: string) => {
      if (fail.read?.(key)) throw new AtlassianError("Unavailable", 503);
      const i = issues.get(key);
      if (!i) throw new AtlassianError("Issue does not exist", 404);
      const points = pointsField ? i.fields[pointsField] : undefined;
      return {
        updated: String(i.updated),
        summary: i.fields.summary,
        parentKey: i.fields.parent?.key,
        labels: i.fields.labels ?? [],
        description: structuredClone(i.fields.description),
        ...(typeof points === "number" && { points }),
      };
    },
    getStories: async (keys: string[]) => new Map(keys.filter((k) => issues.has(k)).map((k) => [k, { status: issues.get(k)!.status ?? "new" }])),
    updateIssue: async (key: string, fields: Record<string, any>) => {
      if (fail.on?.("update", fields)) throw new AtlassianError("Bad request", 400);
      const i = issues.get(key)!;
      Object.assign(i.fields, structuredClone(fields));
      i.updated = ++clock;
      writes.push({ op: "update", key, fields });
      return { key, url: `https://acme.atlassian.net/browse/${key}` };
    },
    linkBlocks: async (blocker: string, blocked: string) => {
      links.push(`${blocker}>${blocked}`);
      issues.get(blocker)!.updated = ++clock;
      issues.get(blocked)!.updated = ++clock;
    },
  };
  return { client: client as unknown as AtlassianClient, issues, writes, links, fail };
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

async function connect(answers: (Partial<Omit<Decision, "digest">> | ((req: ApprovalRequest) => Decision))[] = [], withFeedback = false) {
  const db = new Database(":memory:");
  const vault = new Vault(db, newVaultKey());
  const contexts = new ContextRepository(db);
  const masker = new Masker({ vault, model: fakeModel(["Karim Benali", "Lea Martin"]) });
  const approval = new ApprovalServer();
  const jira = fakeJira();
  const seen: PublishRequest[] = [];
  const reviewer: Reviewer = {
    async review(req) {
      if (req.kind === "publish") seen.push(req);
      const a = answers.shift() ?? { status: "approved" };
      return typeof a === "function" ? a(req) : { status: "approved", missed: [], ...a, digest: requestDigest(req) };
    },
  };
  const server = createServer({ contexts, masker, approval, recognizer: async () => Promise.reject(new Error("no OCR")), version: "1.0.0", reviewer: () => reviewer, atlassian: () => jira.client, ...(withFeedback && { feedback: new FeedbackRepository(db) }) });
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  cleanups.push(async () => {
    await client.close();
    await approval.close();
  });
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { isError: r.isError, text: r.content.map((c) => c.text).join("\n") };
  };
  // An input, so the context knows Karim Benali as [PERSON_1] and the secret as [SECRET_1].
  await call("context_add_text", { context: "acme", title: "Call", content: "Karim Benali owns the VIP flag. Login secret: password: hunter22x", kind: "meeting-notes" });
  const input = contexts.documents("acme")[0]!;
  return { call, contexts, seen, jira, masker, input };
}

const backlog = (sourceId: string, over: (b: Backlog) => void = () => {}): Backlog => {
  const b: Backlog = {
    title: "VIP flag backlog",
    epics: [
      {
        id: "E1",
        summary: "VIP flag for [PERSON_1]",
        outcome: "Agents see which customers are VIPs at a glance.",
        priority: "must",
        sourceIds: [sourceId],
        stories: [
          {
            id: "S1",
            type: "story",
            summary: "Show the VIP flag",
            persona: "Renewals agent",
            want: "to see the VIP flag that Lea Martin sets",
            benefit: "I treat VIPs first",
            acceptanceCriteria: [{ given: "a VIP account", when: "I open it", then: "the flag shows, owned by [PERSON_1]" }],
            priority: "must",
            storyPoints: 3,
            labels: ["vip"],
          },
          {
            id: "S2",
            type: "enabler",
            summary: "Set the VIP flag",
            persona: "Sales manager",
            want: "to set the flag with the service login [SECRET_1]",
            benefit: "the agents know",
            acceptanceCriteria: [{ given: "an account", when: "I tick VIP", then: "it is saved" }],
            dependsOn: [{ id: "S1", reason: "shows the flag" }],
          },
          {
            id: "S3",
            type: "story",
            summary: "Export the VIP list",
            persona: "Sales manager",
            want: "an export",
            benefit: "I can share it",
            acceptanceCriteria: [{ given: "VIPs", when: "I export", then: "a CSV is made" }],
            priority: "wont",
          },
        ],
      },
    ],
  };
  over(b);
  return b;
};

async function saveBacklog(call: Awaited<ReturnType<typeof connect>>["call"], b: Backlog) {
  const r = await call("backlog_save", { context: "acme", backlog: b });
  expect(r.isError).toBeFalsy();
  return { id: /as (doc-\w+)/.exec(r.text)![1]!, text: r.text };
}

describe("saving backlogs", () => {
  it("masks what the agent wrote in clear, keeps its pseudonyms and ids, and runs the check", async () => {
    const { call, contexts, input } = await connect();
    const { id, text } = await saveBacklog(call, backlog(input.id));
    expect(text).toContain('Saved backlog "VIP flag backlog"');
    expect(text).toContain("version 1 (1 epics, 3 stories, status draft)");
    expect(text).toContain("1 value(s) written in clear were masked");
    expect(text).toContain("Quality check:");
    expect(text).not.toMatch(/Lea|Karim/);
    const doc = contexts.getDocument("acme", id)!;
    expect(doc.masked).toBe(true);
    expect(doc.content).toContain("to see the VIP flag that [PERSON_2] sets");
    expect(doc.content).not.toMatch(/Lea|Karim/);
    const stored = (doc.metadata as { backlog: Backlog }).backlog;
    expect(stored.epics[0]!.stories[0]!.want).toBe("to see the VIP flag that [PERSON_2] sets");
    expect(stored.epics[0]!.stories[1]!.dependsOn).toEqual([{ id: "S1", reason: "shows the flag" }]);

    const got = await call("backlog_get", { context: "acme", artifactId: id });
    expect(got.text).toContain('"want": "to see the VIP flag that [PERSON_2] sets"');
    expect((await call("backlog_save", { context: "acme", backlog: backlog(input.id) })).text).toContain("version 1");
  });
});

describe("publishing to Jira", () => {
  it("shows every issue with the real values, writes exactly that once approved, and tells the model only pseudonyms", async () => {
    const { call, contexts, seen, jira, input } = await connect();
    const { id } = await saveBacklog(call, backlog(input.id));
    const r = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", storyPointsField: "customfield_10016" });
    expect(r.isError).toBeFalsy();

    const shown = seen.at(-1)!;
    expect(shown.title).toBe("VIP flag backlog");
    expect(shown.target).toContain("Jira project PORT (Portal): 3 to create, 0 to update, 0 unchanged, 1 skipped, 1 dependency link(s) to add");
    expect(shown.body).toContain("E1 · VIP flag for Karim Benali: create Epic");
    expect(shown.body).toContain("to see the VIP flag that Lea Martin sets");
    expect(shown.body).toContain("S3 · Export the VIP list: skipped, won't have");
    expect(shown.body).toContain("- S1 blocks S2");
    expect(shown.body).toContain("Story points (customfield_10016): 3");
    expect(shown.kept).toEqual(["[SECRET_1]"]);
    expect(shown.body).not.toContain("hunter");

    expect(jira.writes.map((w) => w.op)).toEqual(["create", "create", "create"]);
    const [epic, s1, s2] = jira.writes;
    expect(epic!.fields.summary).toBe("VIP flag for Karim Benali");
    expect(epic!.fields.labels).toEqual(["sf-agent-po", "moscow-must"]);
    expect(JSON.stringify(s1!.fields.description)).toContain("to see the VIP flag that Lea Martin sets");
    expect(JSON.stringify(s1!.fields.description)).toContain("owned by Karim Benali");
    expect(s1!.fields).toMatchObject({ parent: { key: "PORT-1" }, customfield_10016: 3, labels: ["sf-agent-po", "vip", "moscow-must"] });
    expect(JSON.stringify(s2!.fields.description)).toContain("[SECRET_1]");
    expect(s2!.fields.labels).toEqual(["sf-agent-po", "enabler"]);
    expect(jira.links).toEqual(["PORT-2>PORT-3"]);

    expect(r.text).toContain("Created PORT-1 VIP flag for [PERSON_1]");
    expect(r.text).toContain("Linked PORT-2 blocks PORT-3");
    expect(r.text).toContain("Skipped 1 won't-have item(s)");
    expect(r.text).not.toMatch(/Karim|Lea/);
    const meta = contexts.getDocument("acme", id)!.metadata as { status: string; jira: { items: Record<string, { key: string; labels: string[] }>; publishedVersion: number } };
    expect(meta.status).toBe("published");
    expect(meta.jira.items.S1!.key).toBe("PORT-2");
    expect(meta.jira.publishedVersion).toBe(1);

    // Nothing changed: no page, no write.
    const again = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", storyPointsField: "customfield_10016" });
    expect(again.text).toContain("Nothing to publish");
    expect(seen).toHaveLength(1);
    expect(jira.writes).toHaveLength(3);
  });

  it("leaves an issue edited in Jira as it is, and replaces it only when named in overwrite, keeping labels added there", async () => {
    const { call, seen, jira, input } = await connect();
    const { id } = await saveBacklog(call, backlog(input.id));
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    // Someone edits S1 in Jira and adds a label; the backlog changes S1 and S2.
    const s1 = jira.issues.get("PORT-2")!;
    Object.assign(s1.fields, { summary: "Edited by Karim Benali", labels: [...s1.fields.labels, "team-a"] });
    s1.updated += 100;
    await saveBacklog(
      call,
      backlog(input.id, (b) => {
        b.epics[0]!.stories[0]!.labels = ["vip-v2"];
        b.epics[0]!.stories[1]!.benefit = "the agents know at once";
      }),
    );
    const writes = jira.writes.length;
    const kept = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(seen.at(-1)!.target).toContain("0 to create, 1 to update, 1 unchanged, 1 skipped, 1 left as edited in Jira, 0 dependency link(s) to add");
    expect(seen.at(-1)!.body).toContain("S1 · Show the VIP flag: left as it is, edited in Jira since the last publish: PORT-2 is not written (to replace it, name S1 in overwrite)");
    expect(kept.text).toContain("Updated PORT-3 Set the VIP flag");
    expect(kept.text).toContain('Edited in Jira since the last publish, so left as they are there and not written: S1 (PORT-2). Tell the user; to replace their Jira edits with this backlog\'s version, publish again with overwrite: ["S1"]');
    expect(jira.writes.slice(writes).map((w) => w.key)).toEqual(["PORT-3"]);
    expect(s1.fields.summary).toBe("Edited by Karim Benali");

    // Still edited on the next publish: left again, nothing else to write.
    const again = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(again.text).toContain("Nothing to publish: nothing else in Jira project PORT differs from this backlog.");
    expect(again.text).toContain("left as they are there and not written: S1 (PORT-2)");

    expect((await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", overwrite: ["S9"] })).text).toContain("overwrite names S9, which is not in this publish.");
    const r = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", overwrite: ["S1", "S2"] });
    expect(r.text).toContain("Updated PORT-2 Show the VIP flag");
    expect(r.text).toContain("overwrite named S2, not edited in Jira since the last publish: published as usual.");
    const shown = seen.at(-1)!;
    expect(shown.body).toContain('S1 · Show the VIP flag: update PORT-2; its summary is now "Edited by Karim Benali"; WARNING: edited in Jira since the last publish, and named in overwrite');
    expect(shown.target).toContain("1 to update");
    const update = jira.writes.at(-1)!;
    expect(update).toMatchObject({ op: "update", key: "PORT-2" });
    expect(update.fields.labels).toEqual(["team-a", "sf-agent-po", "vip-v2", "moscow-must"]);
    expect(update.fields.summary).toBe("Show the VIP flag");
    expect(r.text).not.toContain("Karim");
  });

  it("updates an issue whose status or comments changed in Jira, and leaves one whose story points were re-estimated there", async () => {
    const { call, seen, jira, input } = await connect();
    const points = { storyPointsField: "customfield_10016" };
    const { id } = await saveBacklog(call, backlog(input.id));
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", ...points });
    const [s1, s2] = [jira.issues.get("PORT-2")!, jira.issues.get("PORT-3")!];
    s1.updated += 100; // a comment, a status change
    // The backlog has no points for S2: the team's estimate is not something a publish replaces, so S2 is not held back.
    s2.fields.customfield_10016 = 8;
    s2.updated += 100;
    const change = (n: number) => backlog(input.id, (b) => {
      b.epics[0]!.stories[0]!.storyPoints = n;
      b.epics[0]!.stories[1]!.benefit = `the agents know (${n})`;
    });
    await saveBacklog(call, change(5));
    const r = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(r.text).toContain("Updated PORT-2 Show the VIP flag");
    expect(r.text).toContain("Updated PORT-3 Set the VIP flag");
    expect(seen.at(-1)!.body).toMatch(/S1 · Show the VIP flag: update PORT-2\n/);
    expect(s1.fields.customfield_10016).toBe(5);
    expect(s2.fields.customfield_10016).toBe(8);

    s1.fields.customfield_10016 = 13; // re-estimated by the team
    await saveBacklog(call, change(2));
    const kept = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(kept.text).toContain("left as they are there and not written: S1 (PORT-2)");
    expect(s1.fields.customfield_10016).toBe(13);
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", overwrite: ["S1"] });
    expect(seen.at(-1)!.body).toContain("Jira has 13 story points");
    expect(s1.fields.customfield_10016).toBe(2);
  });

  it("leaves the team's estimate when a story points field is used for the first time", async () => {
    const { call, jira, input } = await connect();
    const { id } = await saveBacklog(call, backlog(input.id));
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    jira.issues.get("PORT-2")!.fields.customfield_10016 = 8;
    const r = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", storyPointsField: "customfield_10016" });
    expect(r.text).toContain("not written: S1 (PORT-2)");
    expect(jira.issues.get("PORT-2")!.fields.customfield_10016).toBe(8);
  });

  it("does not replace an edit made in Jira while the approval page was open, even one named in overwrite", async () => {
    const answers: ((req: ApprovalRequest) => Decision)[] = [];
    const { call, jira, input } = await connect(answers);
    const { id } = await saveBacklog(call, backlog(input.id));
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    const s1 = jira.issues.get("PORT-2")!;
    await saveBacklog(call, backlog(input.id, (b) => {
      b.epics[0]!.stories[0]!.benefit = "always";
      b.epics[0]!.stories[1]!.benefit = "at once";
    }));
    answers.push((req) => {
      s1.fields.summary = "Edited meanwhile by Karim Benali";
      return { status: "approved", missed: [], digest: requestDigest(req) } as unknown as Decision;
    });
    const r = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", overwrite: ["S1"] });
    expect(r.text).toContain("Updated PORT-3");
    expect(r.text).toContain("Edited in Jira while the user was approving, so left as they are there and not written: S1 (PORT-2)");
    expect(r.text).not.toContain("Karim");
    expect(s1.fields.summary).toBe("Edited meanwhile by Karim Benali");
    expect((await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" })).text).toContain("not written: S1 (PORT-2)");
  });

  it("leaves an issue it could not read back after writing it", async () => {
    const { call, jira, input } = await connect();
    const { id } = await saveBacklog(call, backlog(input.id));
    jira.fail.read = (key) => key === "PORT-2";
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    jira.fail.read = undefined;
    const s1 = jira.issues.get("PORT-2")!;
    s1.fields.summary = "Edited in Jira";
    await saveBacklog(call, backlog(input.id, (b) => void (b.epics[0]!.stories[0]!.benefit = "always")));
    const r = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(r.text).toContain("S1 (PORT-2, maybe edited in Jira");
    expect(s1.fields.summary).toBe("Edited in Jira");
  });

  it("leaves a story the team moved to another epic, and moves it back or restores its text when named in overwrite", async () => {
    const { call, jira, seen, input } = await connect();
    const { id } = await saveBacklog(call, backlog(input.id));
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    const [s1, s2] = [jira.issues.get("PORT-2")!, jira.issues.get("PORT-3")!];
    s1.fields.parent = { key: "PORT-90" };
    s2.fields.summary = "Edited in Jira"; // the backlog's S2 did not change
    const r = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(r.text).toContain("S1 (PORT-2, moved to another epic in Jira since the last publish)");
    expect(s1.fields.parent.key).toBe("PORT-90");
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", overwrite: ["S1", "S2"] });
    expect(seen.at(-1)!.body).toContain("moves from epic PORT-90 to PORT-1");
    expect(s1.fields.parent.key).toBe("PORT-1");
    expect(s2.fields.summary).toBe("Set the VIP flag");
  });

  it("moves the stories of an epic deleted in Jira under the new one", async () => {
    const { call, jira, input } = await connect();
    const { id } = await saveBacklog(call, backlog(input.id));
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    jira.issues.delete("PORT-1");
    for (const k of ["PORT-2", "PORT-3"]) delete jira.issues.get(k)!.fields.parent;
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(["PORT-2", "PORT-3"].map((k) => jira.issues.get(k)!.fields.parent.key)).toEqual(["PORT-4", "PORT-4"]);
  });

  it("tells a comment from an edit on a story published before, by the text it was sent with", async () => {
    const { call, contexts, jira, input } = await connect([], true);
    const { id } = await saveBacklog(call, backlog(input.id));
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    const doc = getArtifact(contexts, "acme", id);
    const old = structuredClone((doc.metadata as { jira: JiraMapping }).jira);
    for (const e of Object.values(old.items)) for (const k of ["content", "parent"] as const) delete e[k];
    updateArtifactMeta(contexts, "acme", doc, () => ({ jira: old }));
    jira.issues.get("PORT-2")!.updated += 100; // S1: a comment
    const s2 = jira.issues.get("PORT-3")!;
    s2.updated += 100;
    s2.fields.description.content.push({ type: "paragraph", content: [{ type: "text", text: "Added by the team" }] });
    await saveBacklog(call, backlog(input.id, (b) => {
      b.epics[0]!.stories[0]!.benefit = "always";
      b.epics[0]!.stories[1]!.benefit = "at once";
    }));
    const r = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(r.text).toContain("Updated PORT-2");
    expect(r.text).toMatch(/not written: S2 \(PORT-3, changed in Jira/);
    expect(JSON.stringify(s2.fields.description)).toContain("Added by the team");
    // What tells edits is not for the model.
    const read = await call("context_read", { context: "acme", ids: [id] });
    expect(read.text).toContain('"key":"PORT-2"');
    expect(read.text).not.toMatch(/"content":"[0-9a-f]{64}"/);
  });

  it("tells edits by Jira's timestamp for a backlog published before, and by content once it is read again", async () => {
    const { call, contexts, seen, jira, input } = await connect();
    const { id } = await saveBacklog(call, backlog(input.id));
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    // As next.23 kept it: no content.
    const doc = getArtifact(contexts, "acme", id);
    const old = structuredClone((doc.metadata as { jira: JiraMapping }).jira);
    for (const e of Object.values(old.items)) delete e.content;
    updateArtifactMeta(contexts, "acme", doc, () => ({ jira: old }));
    jira.issues.get("PORT-2")!.updated += 100; // S1: a comment
    await saveBacklog(
      call,
      backlog(input.id, (b) => {
        b.epics[0]!.summary = "VIP flag for [PERSON_1], v2";
        b.epics[0]!.stories[0]!.benefit = "I treat VIPs first, always";
      }),
    );
    const r = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(seen.at(-1)!.body).toContain("S1 · Show the VIP flag: left as it is, changed in Jira since the last publish (published before next.24, so a comment or a status change counts too): PORT-2 is not written");
    expect(r.text).toContain("Updated PORT-1 VIP flag for [PERSON_1], v2");
    const items = (getArtifact(contexts, "acme", id).metadata as { jira: JiraMapping }).jira.items;
    expect(items.E1!.content).toBeTruthy(); // written again
    expect(items.S2!.content).toBeTruthy(); // not changed since: read as the baseline
    expect(items.S1!.content).toBeUndefined();
  });

  it("keeps the story points field for the project once Jira took it, and forgets it given an empty one", async () => {
    const { call, contexts, seen, jira, input } = await connect();
    const kept = () => (contexts.get("acme")!.settings.jiraStoryPointsField as Record<string, string> | undefined)?.PORT;
    const { id } = await saveBacklog(call, backlog(input.id));
    // A field Jira refuses is not kept.
    jira.fail.on = (op, fields) => op === "create" && "customfield_99999" in fields;
    expect((await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", storyPointsField: "customfield_99999" })).isError).toBe(true);
    expect(kept()).toBeUndefined();
    jira.fail.on = undefined;
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", storyPointsField: "customfield_10016" });
    expect(kept()).toBe("customfield_10016");
    expect(jira.issues.get("PORT-2")!.fields.customfield_10016).toBe(3);
    // Kept as soon as a story is written with it, even when the publish fails after.
    contexts.updateSettings("acme", (s) => ({ ...s, jiraStoryPointsField: {} }));
    await saveBacklog(call, backlog(input.id, (b) => {
      b.epics[0]!.stories[0]!.benefit = "always";
      b.epics[0]!.stories[1]!.summary = "Set the flag";
    }));
    jira.fail.on = (op, fields) => op === "update" && fields.summary === "Set the flag";
    expect((await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", storyPointsField: "customfield_10016" })).isError).toBe(true);
    expect(kept()).toBe("customfield_10016");
    jira.fail.on = undefined;
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    // Another agent leaves it out: same hashes, nothing to write.
    const pages = seen.length;
    expect((await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" })).text).toContain("Nothing to publish: Jira project PORT is already up to date.");
    expect(seen).toHaveLength(pages);
    // Points change: written to the kept field.
    await saveBacklog(call, backlog(input.id, (b) => void (b.epics[0]!.stories[0]!.storyPoints = 5)));
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(seen.at(-1)!.body).toContain("Story points (customfield_10016): 5");
    expect(jira.issues.get("PORT-2")!.fields.customfield_10016).toBe(5);
    // "" forgets it once approved: points go back to the description only.
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", storyPointsField: "" });
    expect(seen.at(-1)!.body).not.toContain("Story points (");
    expect(kept()).toBeUndefined();
  });

  it("writes nothing when the user rejects, and passes on their comment masked", async () => {
    const { call, jira, input } = await connect([{ status: "rejected", comment: "Ask Lea Martin first." }]);
    const { id } = await saveBacklog(call, backlog(input.id));
    const r = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(r.text).toContain("Nothing was written: the user rejected it. Their comment: Ask [PERSON_2] first.");
    expect(jira.writes).toEqual([]);
  });

  it("refuses a decision about anything but what was shown", async () => {
    const { call, jira, input } = await connect([(req) => ({ status: "approved", missed: [], digest: requestDigest({ ...req, title: "other" } as ApprovalRequest) })]);
    const { id } = await saveBacklog(call, backlog(input.id));
    const r = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(r.isError).toBe(true);
    expect(jira.writes).toEqual([]);
  });

  it("reports only Jira's status on a failure, keeps what was done, and does not duplicate it on the next publish", async () => {
    const { call, jira, input } = await connect();
    jira.fail.on = (op, fields) => op === "create" && fields.summary === "Set the VIP flag";
    const { id } = await saveBacklog(call, backlog(input.id));
    const r = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Jira refused to create S2 (HTTP 400).");
    expect(r.text).toContain("- Created PORT-1 VIP flag for [PERSON_1]");
    expect(r.text).not.toContain("Karim");
    jira.fail.on = undefined;
    const again = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(again.text).toContain("Created PORT-3 Set the VIP flag");
    expect(again.text).not.toContain("Created PORT-1");
    expect([...jira.issues.keys()]).toEqual(["PORT-1", "PORT-2", "PORT-3"]);
  });

  it("lists the fields a project requires, masked, and sets the ones given on create, kept for the project", async () => {
    const { call, jira, input, seen } = await connect();
    const listed = await call("jira_fields", { context: "acme", projectKey: "PORT" });
    expect(listed.isError).toBeFalsy();
    expect(listed.text).toContain('- customfield_10011 "Epic Name" (string) (pass "{summary}"');
    expect(listed.text).toContain('- customfield_10100 "Team" (option); allowed: CRM (id 1)');
    expect(listed.text).toContain('Story points field: customfield_10016 "Story Points"');
    expect(listed.text).not.toContain("Lea Martin");
    expect(listed.text).not.toContain("reporter");
    // Without the field, Jira's reason comes back, masked, with the way out.
    jira.fail.requireTeam = true;
    const { id } = await saveBacklog(call, backlog(input.id));
    const failed = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(failed.text).toMatch(/Jira refused to create S1 \(HTTP 400\)\. Jira says: customfield_10100: Team is required\. Ask \[[A-Z]+_\d+\]\./);
    expect(failed.text).toContain("Check the project's fields with jira_fields");
    expect(failed.text).not.toContain("Karim");
    const fields = { epic: { customfield_10011: "{summary}" }, story: { customfield_10100: { value: "CRM" } } };
    const ok = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", fields });
    expect(ok.isError).toBeFalsy();
    expect(seen.at(-1)!.body).toContain('Set when Epic issues are created: customfield_10011 = "<the issue\'s summary>"');
    expect(seen.at(-1)!.body).toContain('Set when Story issues are created: customfield_10100 = {"value":"CRM"}');
    const created = jira.writes.filter((w) => w.op === "create");
    // The epic was created by the failed publish: its stories now, with the team.
    expect(created.filter((w) => w.fields.issuetype.name === "Story").every((w) => w.fields.customfield_10100?.value === "CRM")).toBe(true);
    // Kept: a new story of a later publish gets them without asking again, and a new epic its own summary as Epic Name.
    const more = backlog(input.id, (b) => {
      b.epics.push({ id: "E2", summary: "VIP reports", outcome: "Managers see VIPs.", priority: "should", stories: [{ id: "S4", type: "story", summary: "Count VIPs", persona: "Sales manager", want: "a count", benefit: "I plan", acceptanceCriteria: [{ given: "VIPs", when: "I open the report", then: "the count shows" }] }] });
    });
    const { id: id2 } = await saveBacklog(call, more);
    expect(id2).toBe(id);
    const again = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(again.isError).toBeFalsy();
    const epic2 = jira.writes.find((w) => w.op === "create" && w.fields.summary === "VIP reports")!;
    expect(epic2.fields.customfield_10011).toBe("VIP reports");
    expect(jira.writes.find((w) => w.op === "create" && w.fields.summary === "Count VIPs")!.fields.customfield_10100).toEqual({ value: "CRM" });
    // Updates leave them as they are in Jira.
    expect(jira.writes.filter((w) => w.op === "update").some((w) => "customfield_10100" in w.fields)).toBe(false);
  });

  it("keeps fields only once an issue was created with them, level by level, and never a person", async () => {
    const { call, contexts, jira, input } = await connect([{ status: "rejected" }]);
    const kept = () => (contexts.get("acme")!.settings.jiraFields as Record<string, unknown> | undefined)?.PORT;
    const { id } = await saveBacklog(call, backlog(input.id));
    const publish = (fields: unknown) => call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", fields });
    for (const fields of [{ story: { customfield_10200: { accountId: "5b10ac8d82e05b22cc7d4ef5" } } }, { story: { assignee: { id: "1" } } }]) {
      const r = await publish(fields);
      expect(r.isError).toBe(true);
      expect(jira.writes).toHaveLength(0);
    }
    const epic = { customfield_10011: "{summary}" };
    // Rejected: nothing kept.
    expect((await publish({ epic })).text).toContain("Nothing was written");
    expect(kept()).toBeUndefined();
    // Jira refuses the stories: the epic level is kept, the story value Jira refused is not.
    jira.fail.on = (op, f) => op === "create" && f.issuetype?.name === "Story";
    expect((await publish({ epic, story: { customfield_10100: { value: "Nope" } } })).isError).toBe(true);
    expect(kept()).toEqual({ epic });
    jira.fail.on = undefined;
    // A level given replaces that level only.
    expect((await publish({ story: { customfield_10100: { value: "CRM" } } })).isError).toBeFalsy();
    expect(kept()).toEqual({ epic, story: { customfield_10100: { value: "CRM" } } });
    const addStory = async (sid: string) => {
      await saveBacklog(
        call,
        backlog(input.id, (b) => {
          for (const extra of ["S5", "S6"].slice(0, ["S5", "S6"].indexOf(sid) + 1))
            b.epics[0]!.stories.push({ id: extra, type: "story", summary: `Story ${extra}`, persona: "Sales manager", want: "a list", benefit: "I plan", acceptanceCriteria: [{ given: "VIPs", when: "I open it", then: "it shows" }] });
        }),
      );
    };
    // A level as {} forgets it; {} forgets them all.
    await addStory("S5");
    expect((await publish({ story: {} })).isError).toBeFalsy();
    expect(kept()).toEqual({ epic });
    expect(jira.writes.find((w) => w.op === "create" && w.fields.summary === "Story S5")!.fields.customfield_10100).toBeUndefined();
    await addStory("S6");
    expect((await publish({})).isError).toBeFalsy();
    expect(kept()).toBeUndefined();
  });

  it("creates again an issue deleted in Jira", async () => {
    const { call, seen, jira, input } = await connect();
    const { id } = await saveBacklog(call, backlog(input.id));
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    jira.issues.delete("PORT-3");
    const r = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(seen.at(-1)!.body).toContain("create Story (its earlier issue PORT-3 was deleted)");
    expect(r.text).toContain("Created PORT-4 Set the VIP flag");
  });

  it("refuses a backlog with errors, another project, or an unknown issue type", async () => {
    const { call, input } = await connect();
    const bad = await saveBacklog(
      call,
      backlog(input.id, (b) => {
        b.title = "Broken backlog";
        b.epics[0]!.stories[1]!.dependsOn = ["S9"];
      }),
    );
    expect((await call("jira_publish", { context: "acme", artifactId: bad.id, projectKey: "PORT" })).text).toContain("Fix the backlog errors");
    const { id } = await saveBacklog(call, backlog(input.id));
    expect((await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", storyIssueType: "Bug" })).text).toContain('no issue type "Bug"');
    expect((await call("jira_publish", { context: "acme", artifactId: id, projectKey: "OTHER" })).text).toContain("Jira refused to return the project (HTTP 404)");
  });

  it("takes over a 0.x backlog published to Jira, without its clear metadata", async () => {
    const { call, contexts, jira, input } = await connect();
    contexts.addDocuments("acme", [
      {
        kind: "backlog",
        title: "VIP flag backlog",
        source: "artifact:backlog:vip-flag-backlog",
        content: "Owner: Karim Benali",
        metadata: {
          artifact: true,
          version: 4,
          status: "published",
          jira: {
            projectKey: "PORT",
            items: { E1: { key: "PORT-7", url: "https://acme.atlassian.net/browse/PORT-7/Karim", hash: "h", labels: ["karim"], updated: "1" } },
            links: ["PORT-7>PORT-8", "Karim"],
          },
        },
        masked: false,
      },
    ]);
    jira.issues.set("PORT-7", { fields: { summary: "Old epic", labels: ["karim"] }, updated: 1 });
    const { id } = await saveBacklog(call, backlog(input.id));
    const meta = contexts.getDocument("acme", id)!.metadata as { version: number; jira: unknown };
    expect(meta.version).toBe(5);
    expect(meta.jira).toEqual({ projectKey: "PORT", items: { E1: { key: "PORT-7", url: "https://acme.atlassian.net/browse/PORT-7", updated: "1" } }, links: ["PORT-7>PORT-8"] });
    const r = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(r.text).toContain("Updated PORT-7 VIP flag for [PERSON_1]");
  });

  it("masks what the user's comment quotes from Jira, as the page showed it", async () => {
    const { call, jira, input } = await connect([{ status: "approved" }, { status: "rejected", comment: "Keep Call Kimberly about renewals as the summary." }]);
    const { id } = await saveBacklog(call, backlog(input.id));
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    const s1 = jira.issues.get("PORT-2")!;
    s1.fields.summary = "Call Kimberly about renewals";
    s1.updated += 1;
    await saveBacklog(
      call,
      backlog(input.id, (b) => {
        b.epics[0]!.stories[0]!.want = "to see the VIP flag at once";
      }),
    );
    const r = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", overwrite: ["S1"] });
    expect(r.text).toContain("Their comment: Keep [PRIVATE_");
    expect(r.text).not.toContain("Kimberly");
  });

  it("records nothing when nothing of the backlog goes to Jira, and links a repeated dependency once", async () => {
    const { call, contexts, jira, input } = await connect();
    const none = await saveBacklog(
      call,
      backlog(input.id, (b) => {
        b.title = "Later backlog";
        b.epics[0]!.priority = "wont";
      }),
    );
    expect((await call("jira_publish", { context: "acme", artifactId: none.id, projectKey: "PORT" })).text).toContain("Nothing to publish");
    expect(contexts.getDocument("acme", none.id)!.metadata).not.toHaveProperty("jira");
    const { id } = await saveBacklog(
      call,
      backlog(input.id, (b) => {
        b.epics[0]!.stories[1]!.dependsOn = ["S1", "S1"];
      }),
    );
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(jira.links).toEqual(["PORT-2>PORT-3"]);
  });

  it("takes only context document ids as sources", async () => {
    const { call, input } = await connect();
    const r = await call("backlog_save", { context: "acme", backlog: backlog(input.id, (b) => (b.epics[0]!.sourceIds = ["call with Karim Benali"])) });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("context document id");
  });

  it("does not take ids generated by Jira's editor or the order of keys for an edit, but any text or format", () => {
    const of = (description: unknown) => contentHash({ summary: "S", description });
    const sent = of({ type: "doc", version: 1, content: [{ type: "heading", attrs: { level: 3 }, content: [{ type: "text", text: "A" }] }, { type: "paragraph", content: [] }] });
    expect(of({ version: 1, type: "doc", content: [{ type: "heading", attrs: { localId: "x", level: 3 }, content: [{ text: "A", type: "text" }] }, { type: "paragraph", attrs: { localId: "y" }, content: [] }] })).toBe(sent);
    expect(of({ type: "doc", version: 1, content: [{ type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "A" }] }, { type: "paragraph", content: [] }] })).not.toBe(sent);
    expect(of({ type: "doc", version: 1, content: [{ type: "paragraph", content: [] }, { type: "heading", attrs: { level: 3 }, content: [{ type: "text", text: "A" }] }] })).not.toBe(sent);
  });

  it("merges labels: keeps Jira's own, replaces the ones this backlog set", () => {
    expect(mergeLabels(["team-a", "old", "moscow-could", "sf-agent-po"], ["old"], ["sf-agent-po", "new"])).toEqual(["team-a", "sf-agent-po", "new"]);
  });
});

describe("Jira sub-tasks", () => {
  const ddFor = (backlogId: string) => ({
    title: "VIP flag detailed design",
    scope: { summary: "VIP", backlogId, stories: [] },
    dataModel: {
      objects: [
        {
          name: "Account",
          status: "existing",
          stories: ["S1"],
          fields: [{ name: "VIP__c", label: "VIP", type: "Checkbox", status: "new", required: false, picklistValues: [], externalId: false, unique: false, helpText: "Set by [PERSON_1]", access: [{ permissionSet: "VIP_Agents", read: true, edit: false }] }],
          recordTypes: [],
          validationRules: [],
        },
      ],
    },
    automation: { flows: [{ id: "F1", name: "VIP_Notify", kind: "record-triggered", status: "new", object: "Account", event: "update", steps: ["Send an email to the owner"], stories: ["S1"], requirementIds: [] }], apex: [] },
    deployment: {
      components: [
        { type: "CustomField", name: "Account.VIP__c", change: "add", stories: ["S1", "S3"], notes: "Ask Lea Martin" },
        { type: "Flow", name: "VIP_Notify", change: "add", stories: ["S1", "S9"] },
      ],
      preSteps: [],
      postSteps: [],
      dataLoads: [],
      rollback: "Deactivate the flow.",
    },
  });

  it("per story: gives each story one sub-task per component change it cites, under the story, and updates them on the next publish", async () => {
    const { call, contexts, seen, jira, input, masker } = await connect();
    const { id } = await saveBacklog(call, backlog(input.id));
    const design = (await masker.maskOutputs("acme", [JSON.stringify(ddFor(id))])).texts[0]!;
    saveArtifact(contexts, "acme", { kind: "design", title: "VIP flag detailed design", content: "# DD", artifactType: "detailed", extra: { design: JSON.parse(design) } });

    const r = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", subtaskMode: "per-story" });
    expect(r.isError).toBeFalsy();
    const shown = seen.at(-1)!;
    expect(shown.target).toContain("5 to create");
    expect(shown.body).toContain("        Create field Account.VIP__c: create Sub-task");
    expect(shown.body).toContain("        Create flow VIP_Notify: create Sub-task");
    expect(shown.body).toContain("        Create field Account.VIP__c: skipped, its story S3 is not published");
    expect(shown.body.startsWith('Sub-tasks (Sub-task) come from the detailed design "VIP flag detailed design" and are listed under their story.')).toBe(true);
    expect(shown.body).toContain("cites stories that are not in this backlog, so they get no sub-task: S9");
    expect(shown.body).toContain("VIP: Checkbox.");
    expect(shown.body).toContain("Help text: Set by Karim Benali");
    expect(shown.body).toContain("Ask Lea Martin");
    expect(shown.body).toContain("record-triggered flow on Account, update.");

    const subtasks = jira.writes.filter((w) => w.fields.issuetype?.name === "Sub-task");
    expect(subtasks.map((w) => [w.fields.summary, w.fields.parent?.key])).toEqual([
      ["Create field Account.VIP__c", "PORT-2"],
      ["Create flow VIP_Notify", "PORT-2"],
    ]);
    expect(JSON.stringify(subtasks[0]!.fields.description)).toContain("Ask Lea Martin");
    expect(r.text).not.toMatch(/Karim|Lea/);
    expect(r.text).toMatch(/Sub-tasks come from the detailed design doc-[0-9a-f]{10}, the newest that builds this backlog\./);
    expect(r.text).toContain("Skipped 1 won't-have item(s) and 1 sub-task(s) of stories not published");

    // Published again unchanged: nothing to do. A changed note updates the sub-task in place.
    expect((await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", subtaskMode: "per-story" })).text).toContain("Nothing to publish");
    const changed = ddFor(id);
    changed.deployment.components[0]!.notes = "Ask the owner";
    // Reworded the way Salesforce reads as the same component: the same sub-task.
    changed.deployment.components[0]!.type = "Custom Field";
    changed.deployment.components[0]!.name = "account.VIP__c";
    saveArtifact(contexts, "acme", { kind: "design", title: "VIP flag detailed design", content: "# DD v2", artifactType: "detailed", extra: { design: changed } });
    const again = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", subtaskMode: "per-story" });
    expect(again.text).toMatch(/Updated PORT-\d+ Create field account\.VIP__c/);
    expect(seen.at(-1)!.body).not.toContain("not planned");
    const last = jira.writes.at(-1)!;
    expect(last).toMatchObject({ op: "update" });
    expect(last.fields.parent).toBeUndefined();

    // Left out on request.
    changed.deployment.components[0]!.notes = "Third version";
    saveArtifact(contexts, "acme", { kind: "design", title: "VIP flag detailed design", content: "# DD v3", artifactType: "detailed", extra: { design: changed } });
    expect((await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", subtaskMode: "per-story", subtasks: false })).text).toContain("Nothing to publish");
    // A backlog no design builds: none is used by default, and the model is told.
    const other = await call("backlog_save", { context: "acme", backlog: { ...backlog(input.id), title: "Other backlog" } });
    const otherId = /as (doc-\w+)/.exec(other.text)![1]!;
    expect((await call("jira_publish", { context: "acme", artifactId: otherId, projectKey: "PORT", subtaskMode: "per-story" })).text).toContain("No detailed design names this backlog in its scope");
  });

  it("writes the stories in build order, each with its sub-tasks, and shows a layered story's build order in Jira", () => {
    const items = [
      { id: "E1", level: "epic" as const },
      { id: "S1", level: "story" as const },
      { id: "S2", level: "story" as const },
      { id: "E2", level: "epic" as const },
      { id: "S3", level: "story" as const },
      { id: "S1:flow:a", level: "subtask" as const, parentId: "S1" },
      { id: "S3:flow:b", level: "subtask" as const, parentId: "S3" },
    ];
    expect(writeOrder(items, { sequence: ["S3", "S1", "S2"] }).map((x) => x.id)).toEqual(["E1", "E2", "S3", "S3:flow:b", "S1", "S1:flow:a", "S2"]);
    expect(writeOrder(items, {}).map((x) => x.id)).toEqual(items.map((x) => x.id));

    const b = backlog("doc-0000000001", (x) => {
      Object.assign(x.epics[0]!.stories[1]!, { layer: "automation", builds: ["Flow VIP_Notify"], uses: ["Account.VIP__c"] });
    });
    const [s1, s2] = b.epics[0]!.stories;
    expect(storyLabels(s2!)).toEqual(["sf-agent-po", "enabler", "layer-automation"]);
    const text = JSON.stringify(storyDescription(s2!, b, new Map()));
    for (const t of ["Waits for", "S1 Show the VIP flag: shows the flag", "Builds", "Flow VIP_Notify", "Uses", "Account.VIP__c", "Layer: Automation and logic"]) expect(text).toContain(t);
    // A story written before the build order keeps its description: its issue is not updated for it.
    const plain = JSON.stringify(storyDescription({ ...s1!, dependsOn: ["S2"] }, b, new Map()));
    expect(plain).not.toContain("Waits for");
  });

  it("per change: a sub-task goes under the story that says it builds the component, before backlog order", () => {
    const b = backlog("doc-0000000001", (x) => void (x.epics[0]!.stories[1]!.builds = ["CustomField Account.VIP__c"]));
    const dd = ddFor("doc-0000000001");
    dd.deployment.components[0]!.stories = ["S1", "S2"];
    const plan = planSubtasks(b, dd as never, "VIP flag detailed design", () => undefined);
    expect(plan.subtasks.map((t) => [t.summary, t.storyId, t.alsoFor])).toEqual([
      ["Create field Account.VIP__c", "S2", ["S1"]],
      ["Create flow VIP_Notify", "S1", []],
    ]);
  });

  it("per change: one sub-task per component change, under the first published story that needs it, naming the others; a switch of mode leaves the extra ones alone", async () => {
    const { call, contexts, seen, jira, input } = await connect();
    const { id } = await saveBacklog(call, backlog(input.id));
    const dd = ddFor(id);
    dd.deployment.components[0]!.stories = ["S3", "S2", "S1"];
    saveArtifact(contexts, "acme", { kind: "design", title: "VIP flag detailed design", content: "# DD", artifactType: "detailed", extra: { design: dd } });

    // Published per story first, as before: S1 and S2 each get the field's sub-task.
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", subtaskMode: "per-story" });
    const perStory = jira.writes.filter((w) => w.fields.issuetype?.name === "Sub-task");
    expect(perStory.map((w) => [w.fields.summary, w.fields.parent?.key])).toEqual([
      ["Create field Account.VIP__c", "PORT-2"],
      ["Create flow VIP_Notify", "PORT-2"],
      ["Create field Account.VIP__c", "PORT-5"], // S2, created after S1's sub-tasks
    ]);

    // Then per change (the default): the field's sub-task under S1 is kept, it names S2, and S2's is left in Jira.
    const r = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(r.isError).toBeFalsy();
    const shown = seen.at(-1)!;
    expect(shown.body).toContain("Also needed by: S2 Set the VIP flag.");
    expect(shown.body).not.toMatch(/Also needed by:.*S3/);
    expect(shown.body).toMatch(/Sub-tasks not planned in this publish, left as they are in Jira: S2:customfield:account\.vip__c \(PORT-\d+\)/);
    expect(r.text).toMatch(/Sub-tasks not planned in this publish, left as they are in Jira: S2:customfield:account\.vip__c \(PORT-\d+\)\. Tell the user to close them/);
    // Also when nothing else changes, where no approval page shows it.
    const quiet = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(quiet.text).toContain("Nothing to publish");
    expect(quiet.text).toMatch(/Sub-tasks not planned in this publish, left as they are in Jira: S2:customfield:account\.vip__c/);
    // A story taken out of the backlog is named too, until it is closed.
    await saveBacklog(call, backlog(input.id, (b) => void b.epics[0]!.stories.splice(1, 1)));
    const gone = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(gone.text).toMatch(/No longer in this backlog, left as they are in Jira: S2 \(PORT-\d+\)\./);
    await saveBacklog(call, backlog(input.id));
    // Once closed in Jira, it is no longer listed.
    const leftover = /S2:customfield:account\.vip__c \((PORT-\d+)\)/.exec(quiet.text)![1]!;
    jira.issues.get(leftover)!.status = "done";
    expect((await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" })).text).not.toContain("not planned");
    const update = jira.writes.at(-1)!;
    expect(update).toMatchObject({ op: "update" });
    expect(JSON.stringify(update.fields.description)).toContain("Also needed by: S2 Set the VIP flag.");
    expect(jira.writes.filter((w) => w.fields.issuetype?.name === "Sub-task")).toHaveLength(3); // creates only: an update sends no issue type

    // A new backlog published per change from the start: one sub-task for the field, under S1.
    const other = await call("backlog_save", { context: "acme", backlog: { ...backlog(input.id), title: "Other backlog" } });
    const otherId = /as (doc-\w+)/.exec(other.text)![1]!;
    const dd2 = ddFor(otherId);
    dd2.deployment.components[0]!.stories = ["S2", "S1"];
    saveArtifact(contexts, "acme", { kind: "design", title: "Other detailed design", content: "# DD", artifactType: "detailed", extra: { design: dd2 } });
    const before = jira.writes.length;
    await call("jira_publish", { context: "acme", artifactId: otherId, projectKey: "PORT" });
    const created = jira.writes.slice(before).filter((w) => w.fields.issuetype?.name === "Sub-task");
    expect(created.map((w) => w.fields.summary)).toEqual(["Create field Account.VIP__c", "Create flow VIP_Notify"]);
    expect(created[0]!.fields.parent?.key).toBe(created[1]!.fields.parent?.key);
  });

  it("per change: a second entry for the same component gets its own sub-task, and a change stays under the story it moved to", async () => {
    const { call, contexts, seen, jira, input } = await connect();
    const { id } = await saveBacklog(call, backlog(input.id));
    const dd = ddFor(id);
    dd.deployment.components = [
      { type: "CustomField", name: "Account.VIP__c", change: "add", stories: ["S1", "S2"], notes: "Ask Lea Martin" },
      { type: "CustomField", name: "Account.VIP__c", change: "modify", stories: ["S1"], notes: "Then make it required" },
      { type: "Flow", name: "VIP_Notify", change: "add", stories: ["S1", "S2"] },
    ];
    saveArtifact(contexts, "acme", { kind: "design", title: "VIP flag detailed design", content: "# DD", artifactType: "detailed", extra: { design: dd } });
    const created = () => jira.writes.filter((w) => w.fields.issuetype?.name === "Sub-task").map((w) => [w.fields.summary, w.fields.parent?.key]);

    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    // S1 is PORT-2 and S2 PORT-6 (created after S1's sub-tasks): the field's second entry is a sub-task of its own.
    expect(created()).toEqual([
      ["Create field Account.VIP__c", "PORT-2"],
      ["Update field Account.VIP__c", "PORT-2"],
      ["Create flow VIP_Notify", "PORT-2"],
    ]);
    expect(seen.at(-1)!.body).toContain("Then make it required");

    // S1 becomes won't have: its changes move to S2 (the field's second entry has no other story, so it stays with S1, skipped).
    await saveBacklog(call, backlog(input.id, (b) => void (b.epics[0]!.stories[0]!.priority = "wont")));
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(created().slice(3)).toEqual([
      ["Create field Account.VIP__c", "PORT-6"],
      ["Create flow VIP_Notify", "PORT-6"],
    ]);

    // S1 is back: the changes stay under S2, where they went last time, and nothing new is created.
    await saveBacklog(call, backlog(input.id));
    const r = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(created()).toHaveLength(5);
    // Only their "Also needed by" changes, as S1 is published again.
    expect(r.text).toContain("Updated PORT-7 Create field Account.VIP__c");
    expect(r.text).not.toMatch(/Updated PORT-[2345] /);
    expect(seen.at(-1)!.body).toContain("Also needed by: S1 Show the VIP flag.");
    expect(seen.at(-1)!.body).toMatch(/Sub-tasks not planned in this publish, left as they are in Jira: .*S1:customfield:account\.vip__c \(PORT-3\)/);
  });

  it("publishes only the epics named: the others are not read, shown or written, and their sub-tasks and links wait for them", async () => {
    const { call, contexts, seen, jira, input } = await connect();
    const twoEpics = (over: (b: Backlog) => void = () => {}) =>
      backlog(input.id, (b) => {
        b.epics.push({
          id: "E2",
          summary: "VIP reports",
          outcome: "Managers see the VIPs.",
          priority: "should",
          sourceIds: [input.id],
          stories: [
            { id: "S4", type: "story", summary: "VIP dashboard", persona: "Sales manager", want: "a dashboard", benefit: "I see them", acceptanceCriteria: [{ given: "VIPs", when: "I open it", then: "they show" }], dependsOn: ["S1"] },
            { id: "S5", type: "story", summary: "VIP alert", persona: "Sales manager", want: "an alert", benefit: "I act fast", acceptanceCriteria: [{ given: "a new VIP", when: "it is set", then: "I am told" }] },
          ],
        });
        over(b);
      });
    const { id } = await saveBacklog(call, twoEpics());
    const meta = () => contexts.getDocument("acme", id)!.metadata as { status: string; jira?: { items: Record<string, { key: string }>; subtasks?: string[]; publishedVersion?: number } };

    expect((await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", epics: ["E9"] })).text).toContain("This backlog has no epic E9. Its epics: E1, E2.");

    // E1 alone: E2 and its stories are not shown or written, and S4's link to S1 waits for S4.
    const first = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", epics: ["E1"] });
    expect(first.text).toContain("Published to Jira project PORT (epic E1 only):");
    expect(seen.at(-1)!.target).toContain("3 to create");
    expect(seen.at(-1)!.target).toContain("Only epic E1, its stories and their sub-tasks: the other epics are left out");
    expect(seen.at(-1)!.body).not.toMatch(/E2|S4|S5/);
    expect(Object.keys(meta().jira!.items).sort()).toEqual(["E1", "S1", "S2"]);
    expect(jira.links).toEqual(["PORT-2>PORT-3"]);
    // Part of the backlog: it is not marked published.
    expect(meta().status).toBe("draft");
    expect(meta().jira!.publishedVersion).toBeUndefined();

    // S1 changes and is edited in Jira; sub-tasks come: the field goes under S1 (the first story that needs it), the flow under S5.
    const s1 = meta().jira!.items.S1!.key;
    jira.issues.get(s1)!.fields.summary = "Edited in Jira";
    await saveBacklog(call, twoEpics((b) => void (b.epics[0]!.stories[0]!.summary = "Show the VIP flag on the account")));
    const dd = ddFor(id);
    dd.deployment.components = [
      { type: "CustomField", name: "Account.VIP__c", change: "add", stories: ["S1", "S4"], notes: "Ask Lea Martin" },
      { type: "Flow", name: "VIP_Notify", change: "add", stories: ["S5"] },
    ];
    saveArtifact(contexts, "acme", { kind: "design", title: "VIP flag detailed design", content: "# DD", artifactType: "detailed", extra: { design: dd } });
    const before = jira.writes.length;
    const second = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", epics: ["E2"] });
    expect(second.isError).toBeFalsy();
    const page = seen.at(-1)!;
    expect(page.target).toContain("4 to create, 0 to update, 0 unchanged");
    expect(page.body).not.toMatch(/E1 ·|S1 ·|S2 ·|Edited in Jira/);
    expect(page.body).toContain("Dependency links (the first blocks the second):\n- S1 blocks S4");
    expect(second.text).toContain("1 sub-task(s) these epics also need go under a story of an epic left out, the first story that needs the change: Create field Account.VIP__c (under S1). Publish epic E1 to add them.");
    expect(second.text).not.toMatch(/No longer in this backlog|not planned/);
    const written = jira.writes.slice(before);
    expect(written.every((w) => w.op === "create")).toBe(true);
    expect(written.map((w) => w.fields.summary)).toEqual(["VIP reports", "VIP dashboard", "VIP alert", "Create flow VIP_Notify"]);
    expect(jira.issues.get(s1)!.fields.summary).toBe("Edited in Jira");
    expect(jira.links).toContain(`${s1}>${meta().jira!.items.S4!.key}`);
    expect(meta().jira!.subtasks).toEqual(["S5:flow:vip_notify"]);

    // E1 next: S1 is updated and gets the field's sub-task; S5's sub-task is still known as planned. A new link between two E2 stories waits for E2.
    await saveBacklog(call, twoEpics((b) => {
      b.epics[0]!.stories[0]!.summary = "Show the VIP flag on the account";
      b.epics[1]!.stories[1]!.dependsOn = ["S4"];
    }));
    // S1 was edited in Jira: it is replaced only when named.
    expect((await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", epics: ["E1"], overwrite: ["S4"] })).text).toContain("overwrite names S4, which is not in this publish (epic E1 only).");
    const third = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", epics: ["E1"], overwrite: ["S1"] });
    expect(third.text).toMatch(/Updated PORT-2 Show the VIP flag on the account/);
    expect(third.text).toMatch(/Created PORT-\d+ Create field Account\.VIP__c/);
    expect(meta().jira!.subtasks).toEqual(["S5:flow:vip_notify", "S1:customfield:account.vip__c"]);
    expect(seen.at(-1)!.body).toContain("Also needed by: S4 VIP dashboard.");

    const [s4, s5] = [meta().jira!.items.S4!.key, meta().jira!.items.S5!.key];
    expect(jira.links).not.toContain(`${s4}>${s5}`);

    // The whole backlog: only that link is left to add, and it is marked published.
    const all = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(seen.at(-1)!.target).toContain("0 to create, 0 to update, 8 unchanged, 1 skipped, 1 dependency link(s) to add");
    expect(all.text).toContain(`Linked ${s4} blocks ${s5}`);
    expect(meta().status).toBe("published");
    expect((await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" })).text).toContain("Nothing to publish: Jira project PORT is already up to date.");
  });

  it("publishes the stories without sub-tasks when the project has no sub-task type", async () => {
    const { call, contexts, jira, input } = await connect();
    const { id } = await saveBacklog(call, backlog(input.id));
    saveArtifact(contexts, "acme", { kind: "design", title: "VIP DD", content: "# DD", artifactType: "detailed", extra: { design: ddFor(id) } });
    jira.fail.noSubtasks = true;
    const r = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(r.text).toContain("Project PORT has no sub-task issue type, so the 2 sub-task(s) of the detailed design");
    expect(jira.writes.filter((w) => w.fields.issuetype?.name === "Sub-task")).toHaveLength(0);
    expect(jira.writes).toHaveLength(3);
    expect((await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", subtaskIssueType: "Sub-task" })).text).toContain('has no sub-task issue type "Sub-task"');
  });
});

describe("publishing some epics only", () => {
  const withE2 = (sourceId: string, s4: Partial<Story> = {}, over: (b: Backlog) => void = () => {}) =>
    backlog(sourceId, (b) => {
      b.epics.push({
        id: "E2",
        summary: "VIP reports",
        outcome: "Managers see the VIPs.",
        priority: "should",
        sourceIds: [sourceId],
        stories: [
          { id: "S4", type: "story", summary: "VIP dashboard", persona: "Sales manager", want: "a dashboard", benefit: "I see them", acceptanceCriteria: [{ given: "VIPs", when: "I open it", then: "they show" }], ...s4 },
          { id: "S5", type: "story", summary: "VIP alert", persona: "Sales manager", want: "an alert", benefit: "I act fast", acceptanceCriteria: [{ given: "a new VIP", when: "it is set", then: "I am told" }] },
        ],
      });
      over(b);
    });

  it("links a story created again to its new issue (whole backlog too)", async () => {
    const { call, jira, input } = await connect();
    const { id } = await saveBacklog(call, backlog(input.id));
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(jira.links).toEqual(["PORT-2>PORT-3"]);
    jira.issues.delete("PORT-2");
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT" });
    expect(jira.links).toEqual(["PORT-2>PORT-3", "PORT-4>PORT-3"]);
  });

  it("refuses an item that points at an issue of an epic left out", async () => {
    const { call, jira, input } = await connect();
    const { id } = await saveBacklog(call, withE2(input.id));
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", epics: ["E1"] });
    await saveBacklog(call, withE2(input.id, { jiraKey: "PORT-2" }));
    const before = jira.writes.length;
    const r = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", epics: ["E2"] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("S1 and S4 both point at PORT-2");
    expect(jira.writes.length).toBe(before);
  });

  it("does not link to a story of an epic left out that is now won't have, or no longer in Jira", async () => {
    const { call, jira, input, seen } = await connect();
    const { id } = await saveBacklog(call, withE2(input.id));
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", epics: ["E1"] });
    expect(jira.links).toEqual(["PORT-2>PORT-3"]);
    // S2 is now won't have, and S1's issue was deleted in Jira.
    await saveBacklog(call, withE2(input.id, { dependsOn: ["S1", "S2"] }, (b) => void (b.epics[0]!.stories[1]!.priority = "wont")));
    jira.issues.delete("PORT-2");
    const r = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", epics: ["E2"] });
    expect(r.isError).toBeFalsy();
    expect(seen.at(-1)!.target).toContain("0 dependency link(s) to add");
    expect(r.text).toContain("Not linked, as their issue is no longer in Jira: S1 (PORT-2). Publish epic E1 to create them again; the links are added then.");
    expect(jira.links).toEqual(["PORT-2>PORT-3"]);
    // Publishing E1 creates S1 again and links it to S4, which is in Jira; S2 stays unlinked.
    const e1 = await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", epics: ["E1"] });
    const s1 = /Created (PORT-\d+) Show the VIP flag/.exec(e1.text)![1]!;
    expect(jira.links).toEqual(["PORT-2>PORT-3", `${s1}>PORT-5`]); // S4 is PORT-5, after E2 (PORT-4)
    expect((await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", epics: ["E2"] })).text).toContain("Nothing to publish");
  });

  it("still leaves a story of an epic left out that was edited in Jira once it is linked to", async () => {
    const { call, jira, input, seen } = await connect();
    const { id } = await saveBacklog(call, withE2(input.id, { dependsOn: ["S1"] }));
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", epics: ["E1"] });
    const s1 = jira.issues.get("PORT-2")!;
    s1.fields.summary = "Edited in Jira"; // S1 edited in Jira
    s1.updated += 100;
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", epics: ["E2"] });
    expect(jira.links).toContain("PORT-2>PORT-5");
    await saveBacklog(call, withE2(input.id, { dependsOn: ["S1"] }, (b) => void (b.epics[0]!.stories[0]!.summary = "Show the VIP flag now")));
    await call("jira_publish", { context: "acme", artifactId: id, projectKey: "PORT", epics: ["E1"] });
    expect(seen.at(-1)!.body).toMatch(/S1 · .*left as it is, edited in Jira/);
    expect(s1.fields.summary).toBe("Edited in Jira");
  });
});
