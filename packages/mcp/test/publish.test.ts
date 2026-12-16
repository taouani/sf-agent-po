import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AtlassianError, type AtlassianClient } from "@sf-agent-po/connectors";
import { ContextRepository, Database, Masker, newVaultKey, RequirementRepository, Vault, WorkflowRepository, type EntityDetector, type Span } from "@sf-agent-po/core";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalServer, createServer, pageLink, requestDigest, saveArtifact, saveBacklog, type ApprovalRequest, type Decision, type Reviewer } from "../src/index.js";

const fakeModel =
  (names: readonly string[]): EntityDetector =>
  async (text) => {
    const spans: Span[] = [];
    for (const name of names) for (let i = text.indexOf(name); i >= 0; i = text.indexOf(name, i + 1)) spans.push({ start: i, end: i + name.length, type: "PER", source: "ner" });
    return spans;
  };

/** Confluence as far as publishing uses it, recording what was written. */
function fakeConfluence() {
  const pages = new Map<string, { title: string; storage: string; version: number; spaceId: string }>();
  const writes: { title: string; storage: string }[] = [];
  const files = new Map<string, Map<string, { content: string; mediaType: string; version: number }>>();
  const attachments = { fail: false };
  let next = 100;
  const url = (id: string, title: string) => `https://acme.atlassian.net/wiki/spaces/ENG/pages/${id}/${encodeURIComponent(title)}`;
  const client = {
    getPage: async (id: string) => ({
      kind: "confluence",
      title: `Design ${id} by Karim Benali`,
      source: url(id, "Design"),
      content: "Karim Benali designed the document capture.",
      metadata: { pageId: id },
    }),
    getSpaceId: async (key: string) => (key === "ENG" ? "1" : Promise.reject(new Error(`Confluence space "${key}" was not found`))),
    getPageSummary: async (id: string) => {
      const p = pages.get(id);
      if (!p) throw new AtlassianError("Page not found: Call with Karim Benali", 404);
      return { pageId: id, title: p.title, spaceId: p.spaceId, version: p.version, url: url(id, p.title) };
    },
    createPage: async (input: { spaceId: string; title: string; storage: string }) => {
      const id = String(next++);
      pages.set(id, { title: input.title, storage: input.storage, version: 1, spaceId: input.spaceId });
      writes.push(input);
      return { pageId: id, url: url(id, input.title), version: 1 };
    },
    updatePage: async (input: { pageId: string; expectedVersion: number; title: string; storage: string }) => {
      const p = pages.get(input.pageId)!;
      if (p.version !== input.expectedVersion) throw new Error("The page changed in Confluence after the preview.");
      Object.assign(p, { title: input.title, storage: input.storage, version: p.version + 1 });
      writes.push(input);
      return { pageId: input.pageId, url: url(input.pageId, input.title), version: p.version };
    },
    attachFile: async (input: { pageId: string; name: string; mediaType: string; content: string }) => {
      if (attachments.fail) throw new AtlassianError("Attachment refused for Karim Benali", 403);
      const page = files.get(input.pageId) ?? new Map();
      files.set(input.pageId, page);
      const version = (page.get(input.name)?.version ?? 0) + 1;
      page.set(input.name, { content: input.content, mediaType: input.mediaType, version });
      return { version };
    },
  };
  return { client: client as unknown as AtlassianClient, pages, writes, files, attachments };
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

async function connect(answers: (Partial<Omit<Decision, "digest">> | ((req: ApprovalRequest) => Decision))[] = []) {
  const db = new Database(":memory:");
  const vault = new Vault(db, newVaultKey());
  const contexts = new ContextRepository(db);
  const masker = new Masker({ vault, model: fakeModel(["Karim Benali", "Lea Martin"]) });
  const approval = new ApprovalServer();
  const confluence = fakeConfluence();
  const seen: ApprovalRequest[] = [];
  const reviewer: Reviewer = {
    async review(req) {
      seen.push(req);
      const a = answers.shift() ?? { status: "approved" };
      return typeof a === "function" ? a(req) : { status: "approved", missed: [], ...a, digest: requestDigest(req) };
    },
  };
  const requirements = new RequirementRepository(db);
  const server = createServer({
    contexts,
    masker,
    approval,
    recognizer: async () => Promise.reject(new Error("no OCR")),
    version: "1.0.0",
    reviewer: () => reviewer,
    atlassian: () => confluence.client,
    workflows: { requirements, runs: new WorkflowRepository(db) },
  });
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
  // An input, so the context knows Karim Benali as [PERSON_1].
  await call("context_add_text", { context: "acme", title: "Call", content: "Karim Benali owns the VIP flag. Login secret: password: hunter22x", kind: "meeting-notes" });
  return { call, contexts, seen, confluence, masker, vault, requirements };
}

const design = "# VIP flag\n\nOwner: [PERSON_1]. Reviewer: Lea Martin. Service login stays [SECRET_1].";

describe("adding Confluence pages", () => {
  it("files the pages under the kind given, masked, and keeps kind confluence by default", async () => {
    const { call, contexts } = await connect();
    expect((await call("context_add_confluence", { context: "acme", pages: ["6468468767"], kind: "design" })).isError).toBeFalsy();
    expect((await call("context_add_confluence", { context: "acme", pages: ["42"] })).isError).toBeFalsy();
    const pages = contexts.documents("acme").filter((d) => d.title.startsWith("Design"));
    expect(pages.map((d) => [d.title, d.kind])).toEqual([
      ["Design 6468468767 by [PERSON_1]", "design"],
      ["Design 42 by [PERSON_1]", "confluence"],
    ]);
    expect(pages[0]!.content).not.toContain("Karim");
    expect((await call("context_add_confluence", { context: "acme", pages: ["1"], kind: "plan" })).isError).toBe(true);
    expect((await call("context_add_confluence", { context: "acme", pages: ["1"], kind: "org" })).isError).toBe(true);
  });
});

describe("saving designs", () => {
  it("keeps the pseudonyms the agent used, masks names written in clear, and versions the design", async () => {
    const { call, contexts } = await connect();
    const r = await call("design_save", { context: "acme", title: "VIP flag for Karim Benali", designType: "high-level", content: design });
    expect(r.text).toContain('Saved high-level design "VIP flag for [PERSON_1]"');
    expect(r.text).toContain("version 1");
    expect(r.text).toContain("2 value(s) written in clear were masked");
    const saved = contexts.documents("acme").find((d) => d.kind === "design")!;
    expect(saved.content).toBe("# VIP flag\n\nOwner: [PERSON_1]. Reviewer: [PERSON_2]. Service login stays [SECRET_1].");
    expect(saved.source).not.toContain("karim");
    expect((await call("design_save", { context: "acme", title: "VIP flag for Karim Benali", designType: "high-level", content: design + "\nMore." })).text).toContain("version 2");
  });
});

describe("publishing to Confluence", () => {
  it("shows the user the real values, writes exactly that once approved, and tells the model only pseudonyms", async () => {
    const { call, contexts, seen, confluence } = await connect();
    const saved = await call("design_save", { context: "acme", title: "VIP flag for Karim Benali", designType: "high-level", content: design });
    const id = /as (doc-\w+)/.exec(saved.text)![1]!;
    const r = await call("confluence_publish", { context: "acme", artifactId: id, spaceKey: "ENG" });
    expect(r.isError).toBeFalsy();

    const shown = seen.at(-1)!;
    expect(shown).toMatchObject({ kind: "publish", title: "VIP flag for Karim Benali", kept: ["[SECRET_1]"] });
    expect(shown.kind === "publish" && shown.body).toContain("Owner: Karim Benali. Reviewer: Lea Martin. Service login stays [SECRET_1].");
    expect(shown.kind === "publish" && shown.target).toContain("a new page in space ENG");

    expect(confluence.writes).toHaveLength(1);
    expect(confluence.writes[0]!.title).toBe("VIP flag for Karim Benali");
    expect(confluence.writes[0]!.storage).toContain("Owner: Karim Benali.");
    expect(confluence.writes[0]!.storage).not.toContain("hunter");

    expect(r.text).toContain('Created the Confluence page for "VIP flag for [PERSON_1]"');
    expect(r.text).toContain("https://acme.atlassian.net/wiki/spaces/ENG/pages/100");
    expect(r.text).not.toMatch(/Karim|Lea/);
    const meta = contexts.getDocument("acme", id)!.metadata as { status: string; confluence: { url: string } };
    expect(meta.status).toBe("published");
    expect(meta.confluence.url).toBe("https://acme.atlassian.net/wiki/spaces/ENG/pages/100");
  });

  it("writes nothing when the user rejects, and passes on their comment masked", async () => {
    const { call, confluence } = await connect([{ status: "rejected", comment: "Ask Lea Martin first." }]);
    const saved = await call("design_save", { context: "acme", title: "VIP flag", designType: "high-level", content: design });
    const id = /as (doc-\w+)/.exec(saved.text)![1]!;
    const r = await call("confluence_publish", { context: "acme", artifactId: id, spaceKey: "ENG" });
    expect(r.text).toContain("Nothing was written: the user rejected it. Their comment: Ask [PERSON_2] first.");
    expect(confluence.writes).toEqual([]);
  });

  it("refuses a decision about anything but what was shown", async () => {
    const { call, confluence } = await connect([(req) => ({ status: "approved", missed: [], digest: requestDigest({ ...req, title: "other" } as ApprovalRequest) })]);
    const saved = await call("design_save", { context: "acme", title: "VIP flag", designType: "high-level", content: design });
    const id = /as (doc-\w+)/.exec(saved.text)![1]!;
    const r = await call("confluence_publish", { context: "acme", artifactId: id, spaceKey: "ENG" });
    expect(r.isError).toBe(true);
    expect(confluence.writes).toEqual([]);
  });

  it("updates the design's own page, and warns the user when it was edited in Confluence", async () => {
    const { call, seen, confluence } = await connect();
    const saved = await call("design_save", { context: "acme", title: "VIP flag", designType: "high-level", content: design });
    const id = /as (doc-\w+)/.exec(saved.text)![1]!;
    await call("confluence_publish", { context: "acme", artifactId: id, spaceKey: "ENG" });
    confluence.pages.get("100")!.version = 3; // someone edited it
    await call("design_save", { context: "acme", title: "VIP flag", designType: "high-level", content: design + "\nv2" });
    const r = await call("confluence_publish", { context: "acme", artifactId: id });
    expect(r.text).toContain("Updated the Confluence page");
    const shown = seen.at(-1)!;
    expect(shown.kind === "publish" && shown.target).toContain("edited in Confluence since it was last published");
    expect(confluence.writes.at(-1)).toMatchObject({ pageId: "100", expectedVersion: 3 });
  });

  it("refuses to publish an input", async () => {
    const { call, contexts } = await connect();
    const input = contexts.documents("acme")[0]!;
    const r = await call("confluence_publish", { context: "acme", artifactId: input.id, spaceKey: "ENG" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("not an artifact");
  });

  it("drops a page title from a link", () => {
    expect(pageLink("https://x.atlassian.net/wiki/spaces/ENG/pages/123/Call+with+Karim?focus=1")).toBe("https://x.atlassian.net/wiki/spaces/ENG/pages/123?focus=1");
    expect(pageLink("https://x.atlassian.net/wiki/pages/viewpage.action?pageId=5")).toBe("https://x.atlassian.net/wiki/pages/viewpage.action?pageId=5");
  });

  it("puts values in so that they cannot change the page: tables, newlines, links, XML", async () => {
    const { call, confluence, masker } = await connect();
    masker.remember("acme", [{ type: "PERSON", value: "*Jean* | Roux & <Co>" }, { type: "ADDRESS", value: "12 rue X\n75001 Paris" }, { type: "PERSON", value: "[x](http://evil)" }]);
    const content = "| Owner | Address |\n| --- | --- |\n| [PERSON_2] | [ADDRESS_1] |\n\nSee [PERSON_3].\n\n```\ncode [PERSON_2] ]]> end\n```";
    const saved = await call("design_save", { context: "acme", title: "Owners", designType: "detailed", content });
    const id = /as (doc-\w+)/.exec(saved.text)![1]!;
    await call("confluence_publish", { context: "acme", artifactId: id, spaceKey: "ENG" });
    const storage = confluence.writes[0]!.storage;
    expect(storage).toContain("<td>*Jean* | Roux &amp; &lt;Co&gt;</td>");
    expect(storage).toContain("12 rue X\n75001 Paris");
    expect(storage.match(/<td>/g)).toHaveLength(2);
    expect(storage).not.toContain("<a ");
    expect(storage).toContain("*Jean* | Roux & <Co>"); // verbatim in the code block's CDATA
  });

  it("masks a name the user wrote in their comment, however short", async () => {
    const { call, masker } = await connect([{ status: "rejected", comment: "Ask Li about it." }]);
    masker.remember("acme", [{ type: "PERSON", value: "Li" }]);
    const saved = await call("design_save", { context: "acme", title: "Short", designType: "detailed", content: "Owner: [PERSON_2]." });
    const id = /as (doc-\w+)/.exec(saved.text)![1]!;
    const r = await call("confluence_publish", { context: "acme", artifactId: id, spaceKey: "ENG" });
    expect(r.text).toContain("Their comment: Ask [PERSON_2] about it.");
  });

  it("takes over a 0.x design without its clear metadata, and keeps its page", async () => {
    const { call, contexts, confluence } = await connect();
    confluence.pages.set("55", { title: "Portal design", storage: "", version: 1, spaceId: "1" });
    contexts.addDocuments("acme", [
      {
        kind: "design",
        title: "Portal design",
        source: "artifact:design:high-level:portal-design",
        content: "Owner: Karim Benali",
        metadata: { artifact: true, version: 2, status: "published", owner: "Karim Benali", confluence: { pageId: "55", url: "https://x/wiki/spaces/ENG/pages/55/Portal+design+for+Karim+Benali", pageVersion: 1, artifactVersion: 2, publishedAt: "2026-10-01" } },
      },
    ]);
    const saved = await call("design_save", { context: "acme", title: "Portal design", designType: "high-level", content: "Owner: [PERSON_1]" });
    expect(saved.text).toContain("version 3");
    expect(saved.text).toContain("https://x/wiki/spaces/ENG/pages/55 (status: changed)");
    const doc = contexts.documents("acme").find((d) => d.kind === "design")!;
    expect(doc.masked).toBe(true);
    expect(JSON.stringify(doc.metadata)).not.toContain("Karim");
    const r = await call("confluence_publish", { context: "acme", artifactId: doc.id });
    expect(r.text).toContain("Updated the Confluence page");
    expect(confluence.writes.at(-1)).toMatchObject({ pageId: "55" });
  });

  it("tells the model only the status of a Confluence error", async () => {
    const { call } = await connect();
    const saved = await call("design_save", { context: "acme", title: "VIP flag", designType: "high-level", content: design });
    const id = /as (doc-\w+)/.exec(saved.text)![1]!;
    const r = await call("confluence_publish", { context: "acme", artifactId: id, pageId: "999" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("HTTP 404");
    expect(r.text).not.toContain("Call with");
  });
});


describe("traceability matrix", () => {
  it("is shown in the chat, and written under the design's page at each publish, from the ids the design and backlog carry", async () => {
    const { call, contexts, seen, confluence, requirements } = await connect();
    const notes = contexts.documents("acme")[0]!;
    requirements.save("acme", [
      { kind: "functional", statement: "Flag VIP clients for [PERSON_1].", priority: "must", status: "confirmed", sourceIds: [notes.id] },
      { kind: "compliance", statement: "Keep the flag history for 5 years.", priority: "must", status: "confirmed", sourceIds: [notes.id] },
      { kind: "functional", statement: "Show the flag on mobile.", priority: "could", status: "confirmed", sourceIds: [] },
      { kind: "functional", statement: "Export the flags.", priority: "wont", status: "confirmed", sourceIds: [] },
    ]);
    // Nothing saved yet: every requirement is not covered.
    expect((await call("trace_show", { context: "acme" })).text).toContain("4 confirmed requirement(s): 0 covered, 0 partly covered, 3 not covered, 1 won't have.");

    const hld = {
      title: "VIP flag",
      solution: { overview: "", orgStrategy: "", components: [{ id: "C1", name: "VIP flag field", type: "Field", status: "new", purpose: "", requirementIds: ["R1", "R2"] }] },
      gaps: [{ requirementId: "R3", reason: "Mobile comes in release 2." }],
    };
    const design = saveArtifact(contexts, "acme", { kind: "design", title: "VIP flag for [PERSON_1]", content: "# VIP flag\n\nOwner: [PERSON_1].", artifactType: "high-level", extra: { design: hld } });
    const story = (id: string, requirementIds: string[]) => ({
      id,
      type: "story" as const,
      summary: `Flag story ${id}`,
      persona: "Account manager",
      want: "to flag VIP clients",
      benefit: "they get priority service",
      acceptanceCriteria: [{ given: "a client", when: "flagged", then: "the flag shows" }],
      requirementIds,
    });
    saveBacklog(contexts, "acme", { title: "VIP backlog", epics: [{ id: "E1", summary: "VIP flag", outcome: "VIP clients get priority", stories: [story("S1", ["R1"]), story("S2", ["R3"])] }] });

    const shown = await call("trace_show", { context: "acme" });
    expect(shown.text).toContain('Computed from the high-level design "VIP flag for [PERSON_1]"');
    expect(shown.text).toContain("4 confirmed requirement(s): 1 covered, 2 partly covered, 0 not covered, 1 won't have. Must requirements not fully covered: R2.");
    expect(shown.text).toMatch(/\| R1 \| must \| Flag VIP clients for \[PERSON_1\]\. \| Call \(doc-[0-9a-f]{10}\) \| HLD Solution: C1 VIP flag field \| S1 Flag story S1 \| covered \|/);
    expect(shown.text).toContain("| partly covered (HLD: Mobile comes in release 2.) |");
    expect(shown.text).not.toContain("Karim");
    expect((await call("trace_show", { context: "acme", backlogId: design.id })).text).toContain("is not a backlog");

    const first = await call("confluence_publish", { context: "acme", artifactId: design.id, spaceKey: "ENG" });
    expect(first.text).toMatch(/Its traceability matrix \(4 requirement\(s\)\) is at https:\/\/acme\.atlassian\.net\/wiki\/spaces\/ENG\/pages\/101/);
    const req = seen.at(-1)!;
    expect(req.kind === "publish" && req.target).toContain("and a new page under it for its traceability matrix");
    expect(req.kind === "publish" && req.body).toContain("Flag VIP clients for Karim Benali.");
    expect(confluence.writes.map((w) => w.title)).toEqual(["VIP flag for Karim Benali", "VIP flag for Karim Benali: traceability matrix"]);
    expect(confluence.writes[1]!.storage).toContain("Flag VIP clients for Karim Benali.");
    expect(first.text).not.toContain("Karim");

    // Published again: the same page is rebuilt, not a new one.
    const again = await call("confluence_publish", { context: "acme", artifactId: design.id });
    expect(again.text).toContain("pages/101");
    expect(seen.at(-1)!.kind === "publish" && (seen.at(-1) as { target: string }).target).toContain('replace the content of its traceability matrix page "VIP flag for Karim Benali: traceability matrix"');
    expect(confluence.pages.size).toBe(2);
    // Left out on request: the user is told the page is now stale.
    const without = await call("confluence_publish", { context: "acme", artifactId: design.id, traceability: false });
    expect(confluence.writes).toHaveLength(5);
    expect(without.text).toMatch(/Its traceability matrix page \(https:\/\/acme\.atlassian\.net\/wiki\/spaces\/ENG\/pages\/101\S*\) was not updated\./);
    // Deleted in Confluence: created again under the design's page.
    confluence.pages.delete("101");
    const recreated = await call("confluence_publish", { context: "acme", artifactId: design.id });
    expect(recreated.text).toContain("pages/102");
    expect(seen.at(-1)!.kind === "publish" && (seen.at(-1) as { target: string }).target).toContain("a new page under it for its traceability matrix");
    // A design saved by hand carries no ids: no matrix.
    const byHand = await call("design_save", { context: "acme", title: "Hand design", designType: "high-level", content: "# Hand" });
    await call("confluence_publish", { context: "acme", artifactId: /as (doc-\w+)/.exec(byHand.text)![1]!, spaceKey: "ENG" });
    expect(confluence.writes.at(-1)!.title).toBe("Hand design");
    expect(confluence.pages.size).toBe(3);
  });
});

describe("draw.io diagrams", () => {
  const hld = {
    title: "VIP flag",
    solution: {
      overview: "",
      orgStrategy: "",
      components: [{ id: "C1", name: "VIP flag field", type: "Field", status: "new", purpose: "", requirementIds: [] }],
      diagram: {
        nodes: [
          { id: "am", label: "Account manager [PERSON_1]", kind: "user" },
          { id: "sf", label: "Sales Cloud <core>", kind: "salesforce" },
          { id: "erp", label: "ERP", kind: "external" },
        ],
        edges: [
          { from: "am", to: "sf", label: "flags VIP" },
          { from: "sf", to: "erp" },
        ],
      },
    },
    dataModel: { objects: [{ name: "VIP_Flag__c", status: "new", recordTypes: [], fields: [], relationships: [{ field: "Account__c", to: "Account", kind: "master-detail", reason: "" }] }] },
  };
  const content = [
    "# VIP flag for [PERSON_1]",
    "```mermaid diagram=solution\nflowchart LR\n  n1([\"Account manager [PERSON_1]\"])\n```",
    "```mermaid diagram=data-model\nerDiagram\n  Account ||--|{ VIP_Flag__c : \"Account__c\"\n```",
  ].join("\n\n");

  it("attaches a backlog's build order diagram as a draw.io file, with the real values", async () => {
    const { call, contexts, confluence } = await connect();
    const s = (id: string, more: Record<string, unknown> = {}) => ({
      id,
      type: "story" as const,
      summary: `Story ${id} for [PERSON_1]`,
      persona: "Renewals agent",
      want: "the letter",
      benefit: "clients renew",
      acceptanceCriteria: [{ given: "a policy", when: "it ends", then: "a letter is sent" }],
      layer: "automation" as const,
      ...more,
    });
    const doc = saveBacklog(contexts, "acme", {
      title: "VIP backlog",
      epics: [{ id: "E1", summary: "VIP flag", outcome: "VIP clients get priority", stories: [s("S2", { dependsOn: ["S1"] }), s("S1", { layer: "data-model" }), s("S3")] }],
    });
    expect(doc.content).toMatch(/## Build order\n\n\| # \| Story/);
    expect(doc.content).toContain('```mermaid diagram=build-order\nflowchart LR\n  n1[("S1 Story S1 for [PERSON_1]")]\n  n2["S2 Story S2 for [PERSON_1]"]\n  n1 --> n2\n```');
    const r = await call("confluence_publish", { context: "acme", artifactId: doc.id, spaceKey: "ENG" });
    expect(r.text).toContain("Its 1 diagram(s) are attached as draw.io files.");
    expect(confluence.writes[0]!.storage).toContain('<ac:parameter ac:name="diagramName">build-order.drawio</ac:parameter>');
  });

  it("attaches each diagram of a workflow design as a draw.io file with the real values, and shows it with the draw.io macro", async () => {
    const { call, contexts, seen, confluence } = await connect();
    const doc = saveArtifact(contexts, "acme", { kind: "design", title: "VIP flag for [PERSON_1]", content, artifactType: "high-level", extra: { design: hld } });

    const first = await call("confluence_publish", { context: "acme", artifactId: doc.id, spaceKey: "ENG" });
    expect(first.text).toContain("Its 2 diagram(s) are attached as draw.io files.");
    expect(first.text).not.toContain("Karim");
    const req = seen.at(-1)!;
    expect(req.kind === "publish" && req.target).toContain("with 2 draw.io diagram(s) attached to the page as solution.drawio, data-model.drawio (shown below as Mermaid; a file of the same name already on the page gets a new version)");
    const page = confluence.writes[0]!.storage;
    expect(page).toContain('<ac:parameter ac:name="diagramName">solution.drawio</ac:parameter><ac:parameter ac:name="diagramDisplayName">solution.drawio</ac:parameter><ac:parameter ac:name="revision">1</ac:parameter>');
    expect(page).toContain('<ac:parameter ac:name="diagramName">data-model.drawio</ac:parameter>');
    expect(page).not.toContain("flowchart LR");
    const attached = confluence.files.get("100")!;
    expect([...attached.keys()]).toEqual(["solution.drawio", "data-model.drawio"]);
    const solution = attached.get("solution.drawio")!;
    expect(solution.mediaType).toBe("application/vnd.jgraph.mxfile");
    // The real name, escaped as draw.io reads an HTML label in an XML attribute.
    expect(solution.content).toContain('value="Account manager Karim Benali"');
    expect(solution.content).toContain('value="Sales Cloud &amp;lt;core&amp;gt;"');
    expect(solution.content).not.toContain("[PERSON_1]");
    expect(attached.get("data-model.drawio")!.content).toContain('value="Account__c"');

    // Published again: new versions of the files, which the macros name.
    await call("confluence_publish", { context: "acme", artifactId: doc.id });
    expect(confluence.writes.at(-1)!.storage).toContain('<ac:parameter ac:name="diagramName">solution.drawio</ac:parameter><ac:parameter ac:name="diagramDisplayName">solution.drawio</ac:parameter><ac:parameter ac:name="revision">2</ac:parameter>');
    expect(attached.get("solution.drawio")!.version).toBe(2);
  });

  it("keeps the Mermaid source for a site without the draw.io app, and remembers it for the context", async () => {
    const { call, contexts, confluence } = await connect();
    const doc = saveArtifact(contexts, "acme", { kind: "design", title: "VIP flag", content, artifactType: "high-level", extra: { design: hld } });
    const r = await call("confluence_publish", { context: "acme", artifactId: doc.id, spaceKey: "ENG", diagrams: "mermaid" });
    expect(r.text).not.toContain("draw.io");
    expect(confluence.writes[0]!.storage).toContain("flowchart LR");
    expect(confluence.writes[0]!.storage).toContain("Account manager Karim Benali");
    expect(confluence.files.size).toBe(0);
    expect(contexts.get("acme")!.settings.confluenceDiagrams).toBe("mermaid");
    await call("confluence_publish", { context: "acme", artifactId: doc.id });
    expect(confluence.files.size).toBe(0);
    // A design saved by hand has no diagram data: its Mermaid blocks stay code.
    await call("confluence_publish", { context: "acme", artifactId: doc.id, diagrams: "drawio" });
    expect(confluence.files.size).toBe(1);
    const byHand = saveArtifact(contexts, "acme", { kind: "design", title: "Hand", content, artifactType: "high-level", extra: { design: undefined } });
    await call("confluence_publish", { context: "acme", artifactId: byHand.id, spaceKey: "ENG" });
    expect(confluence.writes.at(-1)!.storage).toContain("flowchart LR");
  });

  it("does not update the page when a diagram cannot be attached, and says so for a new page", async () => {
    const { call, contexts, confluence } = await connect();
    const doc = saveArtifact(contexts, "acme", { kind: "design", title: "VIP flag", content, artifactType: "high-level", extra: { design: hld } });
    confluence.attachments.fail = true;
    const created = await call("confluence_publish", { context: "acme", artifactId: doc.id, spaceKey: "ENG" });
    expect(created.text).toContain("Created the Confluence page");
    expect(created.text).toContain("Its diagrams were not attached: Confluence refused to attach the diagram solution.drawio (HTTP 403). Publish again to attach them.");
    expect(created.text).not.toContain("Karim");
    const updated = await call("confluence_publish", { context: "acme", artifactId: doc.id });
    expect(updated.isError).toBe(true);
    expect(updated.text).toContain("Confluence refused to attach the diagram solution.drawio (HTTP 403). The page was not updated.");
    expect(confluence.writes).toHaveLength(1);
  });

  it("says the files were attached when the page changed while the user was approving it", async () => {
    let bump = () => {};
    const { call, contexts, confluence } = await connect([
      { status: "approved" },
      (req) => {
        bump();
        return { status: "approved", missed: [], digest: requestDigest(req) };
      },
    ]);
    const doc = saveArtifact(contexts, "acme", { kind: "design", title: "VIP flag", content, artifactType: "high-level", extra: { design: hld } });
    await call("confluence_publish", { context: "acme", artifactId: doc.id, spaceKey: "ENG", diagrams: "mermaid" });
    expect(contexts.get("acme")!.settings.confluenceDiagrams).toBe("mermaid");
    bump = () => void (confluence.pages.get("100")!.version += 1);
    const r = await call("confluence_publish", { context: "acme", artifactId: doc.id, diagrams: "drawio" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("The diagram files were attached as new versions, but the page was not updated.");
    expect(r.text).not.toContain("Nothing was written");
    // Not written: the choice is not kept.
    expect(contexts.get("acme")!.settings.confluenceDiagrams).toBe("mermaid");
  });
});

describe("requirements and decisions page", () => {
  it("publishes a backlog's requirements, decisions, questions and open points under a parent page, then updates that page", async () => {
    const { call, contexts, seen, confluence, requirements } = await connect();
    const notes = contexts.documents("acme")[0]!;
    requirements.save("acme", [
      { kind: "functional", statement: "Flag VIP clients for [PERSON_1].", priority: "must", status: "confirmed", sourceIds: [notes.id] },
      { kind: "compliance", statement: "Keep | the flag history for 5 years.", priority: "should", status: "confirmed", sourceIds: [notes.id] },
      { kind: "functional", statement: "A dropped idea.", priority: "could", status: "dropped", sourceIds: [] },
    ]);
    const hld = {
      title: "VIP flag",
      decisions: {
        decisions: [{ id: "D1", title: "Flag storage", options: ["Field", "Custom object"], choice: "A checkbox field", reason: "Simplest", requirementIds: ["R1"] }],
        risks: [{ risk: "Flag misuse", mitigation: "Audit trail" }],
        openQuestions: [{ question: "Who approves a VIP flag?", owner: "Business owner" }],
      },
      gaps: [{ requirementId: "R2", reason: "History comes later." }],
    };
    saveArtifact(contexts, "acme", { kind: "design", title: "VIP flag design", content: "# VIP flag", artifactType: "high-level", extra: { design: hld } });
    // The parent page the user names, in their space.
    const parent = await confluence.client.createPage({ spaceId: "1", title: "PPM-2207", storage: "" });
    const backlog = saveBacklog(contexts, "acme", {
      title: "VIP backlog",
      epics: [{ id: "E1", summary: "VIP flag", outcome: "VIP clients get priority", stories: [{ id: "S1", type: "story", summary: "Flag a client", persona: "Account manager", want: "to flag VIP clients", benefit: "they get priority", acceptanceCriteria: [{ given: "a client", when: "flagged", then: "the flag shows" }], requirementIds: ["R1"] }] }],
      assumptions: ["[PERSON_1] stays the owner"],
      openQuestions: [{ question: "Is the flag shown on mobile?", owner: "PO" }],
      decisions: [{ id: "D1", title: "Release 1 scope", choice: "Desktop only", reason: "Mobile app frozen", owner: "Business owner", requirementIds: ["R1"] }],
    });
    expect(backlog.content).toContain("## Decisions\n- **D1 Release 1 scope:** Desktop only. Reason: Mobile app frozen (owner: Business owner; requirements: R1)");

    const r = await call("confluence_publish", { context: "acme", artifactId: backlog.id, page: "decisions", parentPageId: parent.pageId });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain('Created the Confluence requirements and decisions page for "VIP backlog"');
    expect(r.text).toContain("It lists 2 requirement(s), 2 decision(s), 2 open question(s) and 3 open point(s).");
    expect(r.text).not.toContain("Karim");
    const req = seen.at(-1)!;
    expect(req.kind === "publish" && req.target).toContain('a new page in the parent page\'s space under "PPM-2207"');
    expect(req.kind === "publish" && req.title).toBe("VIP backlog: requirements, decisions and open points");
    const body = req.kind === "publish" ? req.body : "";
    expect(body).toContain("| R1 | Flag VIP clients for Karim Benali. | Functional | Must |");
    expect(body).toContain("| R2 | Keep \\| the flag history for 5 years. | Compliance | Should |");
    expect(body).not.toContain("A dropped idea");
    expect(body).toContain('| D1 | Release 1 scope | Desktop only | Mobile app frozen. Owner: Business owner | R1 | Backlog "VIP backlog" |');
    expect(body).toContain('| D1 | Flag storage | A checkbox field | Simplest. Options considered: Field; Custom object | R1 | High-level design "VIP flag design" |');
    expect(body).toContain('| Who approves a VIP flag? | Business owner | High-level design "VIP flag design" |');
    expect(body).toContain('| R2 | History comes later. | High-level design "VIP flag design" |');
    expect(body).toContain('| Karim Benali stays the owner | Backlog "VIP backlog" |');
    expect(body).toContain("| Flag misuse | Audit trail |");
    const written = confluence.writes.at(-1)!;
    expect(written.title).toBe("VIP backlog: requirements, decisions and open points");
    expect(written.storage).toContain("Flag VIP clients for Karim Benali.");
    expect(confluence.pages.get(String(Number(parent.pageId) + 1))).toBeDefined();

    // Kept apart from the backlog's own page: the backlog stays unpublished on Confluence, and the decisions page is updated in place.
    const meta = contexts.getDocument("acme", backlog.id)!.metadata as { status: string; confluence?: unknown; decisionsPage: { pageId: string } };
    expect(meta.status).toBe("draft");
    expect(meta.confluence).toBeUndefined();
    expect(meta.decisionsPage.pageId).toBe(String(Number(parent.pageId) + 1));
    const again = await call("confluence_publish", { context: "acme", artifactId: backlog.id, page: "decisions" });
    expect(again.text).toContain("Updated the Confluence requirements and decisions page");
    expect(seen.at(-1)!.kind === "publish" && (seen.at(-1) as { target: string }).target).toContain('replace the content of page "VIP backlog: requirements, decisions and open points"');
    expect(confluence.writes).toHaveLength(3);

    // Its own page is still its own: the backlog itself needs a space or parent the first time.
    expect((await call("confluence_publish", { context: "acme", artifactId: backlog.id })).text).toContain("This backlog has not been published yet");
  });

  it("leaves a published design's own page, status and matrix alone, keeps tables whole, and checks the parent's space", async () => {
    const { call, contexts, confluence, seen, requirements } = await connect();
    requirements.save("acme", [{ kind: "functional", statement: "Split A\\|B and C\rD.", priority: "must", status: "confirmed", sourceIds: [] }]);
    const hld = { title: "VIP flag", solution: { overview: "", orgStrategy: "", components: [{ id: "C1", name: "VIP flag field", type: "Field", status: "new", purpose: "", requirementIds: ["R1"] }] }, decisions: { decisions: [{ id: "D1", title: "Storage", options: ["A", "B"], choice: "A field.", reason: "Simplest.", requirementIds: ["R1"] }], risks: [], openQuestions: [] } };
    const design = saveArtifact(contexts, "acme", { kind: "design", title: "VIP flag design", content: "# VIP flag", artifactType: "high-level", extra: { design: hld } });
    await call("confluence_publish", { context: "acme", artifactId: design.id, spaceKey: "ENG" });
    const before = contexts.getDocument("acme", design.id)!.metadata as { status: string; confluence: unknown; traceability: unknown };
    expect(before.status).toBe("published");

    const r = await call("confluence_publish", { context: "acme", artifactId: design.id, page: "decisions", spaceKey: "ENG", title: "Decisions\nfor the flag" });
    expect(r.text).not.toContain("traceability matrix");
    const after = contexts.getDocument("acme", design.id)!.metadata as typeof before & { decisionsPage: { pageId: string } };
    expect(after.status).toBe("published");
    expect(after.confluence).toEqual(before.confluence);
    expect(after.traceability).toEqual(before.traceability);
    expect(after.decisionsPage.pageId).toBeDefined();
    const body = (seen.at(-1) as { body: string; title: string }).body;
    expect((seen.at(-1) as { title: string }).title).toBe("Decisions for the flag");
    expect(body).toContain("# Decisions for the flag\n");
    expect(body).toContain("| R1 | Split A\\\\\\|B and C D. | Functional | Must |");
    expect(body).toContain("| D1 | Storage | A field. | Simplest. Options considered: A; B | R1 |");
    // One row of four cells: the escaped backslash and pipe stay in their cell.
    const storage = confluence.writes.at(-1)!.storage;
    expect(storage).toContain("Split A\\|B and C D.");

    // A parent page in another space than the one named is refused, before anything is shown.
    const other = await confluence.client.createPage({ spaceId: "2", title: "Elsewhere", storage: "" });
    const shown = seen.length;
    const refused = await call("confluence_publish", { context: "acme", artifactId: design.id, page: "decisions", newPage: true, spaceKey: "ENG", parentPageId: other.pageId });
    expect(refused.text).toContain("The parent page is not in space ENG");
    expect(seen.length).toBe(shown);
  });

  it("says so when nothing is recorded", async () => {
    const { call, contexts, seen } = await connect();
    const backlog = saveBacklog(contexts, "acme", {
      title: "Bare backlog",
      epics: [{ id: "E1", summary: "VIP flag", outcome: "VIP clients get priority", stories: [{ id: "S1", type: "story", summary: "Flag a client", persona: "Account manager", want: "to flag VIP clients", benefit: "they get priority", acceptanceCriteria: [{ given: "a client", when: "flagged", then: "the flag shows" }] }] }],
    });
    const r = await call("confluence_publish", { context: "acme", artifactId: backlog.id, page: "decisions", spaceKey: "ENG" });
    expect(r.text).toContain("It lists 0 requirement(s), 0 decision(s), 0 open question(s) and 0 open point(s).");
    const body = (seen.at(-1) as { body: string }).body;
    expect(body.match(/None recorded\./g)).toHaveLength(4);
  });
});
