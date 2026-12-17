import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, describe, expect, it } from "vitest";
import { BackgroundIndexer } from "../../connectors/src/index.js";
import { ContextRepository, Database, Masker, MetadataIndex, newVaultKey, Vault } from "../../core/src/index.js";
import { ApprovalServer, createServer } from "../../mcp/src/index.js";
import { databaseFile } from "../../mcp/src/startup.js";
import { insurance, referenceBacklog } from "./reference.js";
import { listScenarios, parseVerdicts, reportMarkdown, runScenario, UNATTENDED, withLanguage, type CallTool, type Connect, type Model, type ToolSpec } from "../src/index.js";

/** The server in process, without workflows or input review: the agent saves with the save tools, as in a revision. */
const inProcess: Connect = async (workspaceDir) => {
  const db = new Database(databaseFile(workspaceDir));
  const metadata = new MetadataIndex(db);
  const approval = new ApprovalServer();
  const server = createServer({
    contexts: new ContextRepository(db),
    masker: new Masker({ vault: new Vault(db, newVaultKey()) }),
    approval,
    recognizer: async () => Promise.reject(new Error("no OCR")),
    // A release, so input review is off by default and no page opens.
    version: "1.0.0",
    metadata: { index: metadata, indexer: new BackgroundIndexer(metadata, { workspace: workspaceDir }) },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "eval-test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const close = client.close.bind(client);
  client.close = async () => {
    await close();
    await approval.close();
    db.close();
  };
  return client;
};

/** A model that follows a script instead of calling an API: it saves a fixed design and the reference backlog. */
class ScriptedModel implements Model {
  readonly id = "fake:scripted";
  prompts: string[] = [];
  offered: string[] = [];
  async runAgent(prompt: string, tools: ToolSpec[], callTool: CallTool) {
    this.prompts.push(prompt);
    this.offered = tools.map((t) => t.name);
    const shown = await callTool("context_show", { context: "eval" });
    const calls: { name: string; args: Record<string, unknown> }[] = [
      // Tools that are not offered are refused even when called by name.
      { name: "context_add_file", args: { context: "eval", path: join(insurance.dir, "rubric.md") } },
    ];
    if (!/Your task: build a \*\*backlog/.test(prompt)) {
      calls.push({
        name: "design_save",
        args: { context: "eval", title: "Renewal portal: high-level design", designType: "high-level", content: "# Renewal portal\n\nThe PAS stays the system of record." },
      });
    } else {
      calls.push({ name: "jira_publish", args: { context: "eval" } }, { name: "backlog_save", args: { context: "eval", backlog: referenceBacklog(shown.text) } });
    }
    const toolCalls: { name: string; args: Record<string, unknown>; isError: boolean }[] = [{ name: "context_show", args: { context: "eval" }, isError: shown.isError }];
    for (const c of calls) toolCalls.push({ ...c, isError: (await callTool(c.name, c.args)).isError });
    return { finalText: "Done.", toolCalls, turns: calls.length + 2, inputTokens: 100, outputTokens: 50, stop: "done" as const };
  }
  async complete(): Promise<string> {
    throw new Error("not a judge");
  }
}

/** A judge that passes every design criterion and the first half of the backlog criteria, and records what it saw. */
class FakeJudge implements Model {
  readonly id = "fake:judge";
  seen: string[] = [];
  async runAgent(): Promise<never> {
    throw new Error("not an agent");
  }
  async complete(_system: string, prompt: string): Promise<string> {
    this.seen.push(prompt);
    const n = Number(prompt.match(/\((\d+) criteria\)/)![1]);
    const design = prompt.includes('task="sa_high_level_design"');
    return `Here you go:\n${JSON.stringify(Array.from({ length: n }, (_, i) => ({ n: i + 1, pass: design || i < n / 2, reason: `r${i + 1}` })))}`;
  }
}

describe("scenarios", () => {
  it("finds the sample and luxury scenarios and reads their rubrics", () => {
    const all = listScenarios();
    expect(all.map((s) => s.id)).toEqual(expect.arrayContaining(["banking-onboarding", "insurance-renewal", "luxury-clienteling", "luxe-service-apres-vente"]));
    const luxury = all.filter((s) => s.industry === "luxury");
    expect(luxury.map((s) => s.language).sort()).toEqual(["en", "fr"]);
    for (const s of luxury) expect(s.sections.map((x) => x.task)).toEqual(["sa_high_level_design", "po_backlog"]);
    expect(insurance.sections.map((s) => [s.task, s.criteria.length])).toEqual([
      ["sa_high_level_design", 15],
      ["po_backlog", 10],
    ]);
    expect(insurance.metadataDir).toBeDefined();
  });
});

describe("runScenario", () => {
  it("loads the inputs, runs each task, and scores what was saved", async () => {
    const model = new ScriptedModel();
    const judge = new FakeJudge();
    const r = await runScenario(insurance, model, judge, inProcess);
    expect(r.error).toBeUndefined();
    expect(r.sections.map((s) => [s.task, s.score])).toEqual([
      ["sa_high_level_design", 10],
      ["po_backlog", 5],
    ]);
    expect(r.score).toBe(7.5);
    // The design task ran first, with the industry template, and the PO saw the saved design.
    expect(model.prompts[0]).toContain("high-level design");
    expect(model.prompts[0]).toContain("Industry: Insurance");
    expect(model.prompts[0]).toContain(UNATTENDED);
    // Publishing and adding inputs are not offered, and a call to them is refused.
    expect(model.offered).toContain("backlog_save");
    expect(model.offered.some((t) => /publish|context_add_/.test(t))).toBe(false);
    for (const s of r.sections) expect(s.agent!.toolCalls.filter((c) => /publish|context_add_/.test(c.name)).every((c) => c.isError)).toBe(true);
    expect(r.sections[1]!.agent!.toolCalls.find((c) => c.name === "jira_publish")?.isError).toBe(true);
    expect(judge.seen[0]).not.toContain("Rubric \"High-level design\" (15 criteria):\n1. States that the current org");
    expect(judge.seen.join("\n")).not.toMatch(/Source: .*rubric\.md/);
    // The judge saw the inputs, the saved artifact and the server's quality check.
    expect(judge.seen[0]).toContain("The PAS stays the system of record.");
    expect(judge.seen[0]).toContain("Renewal portal kickoff");
    expect(judge.seen[1]).toContain('<last_save_result tool="backlog_save">');
    // The backlog is also shown as JSON, so fields the Markdown leaves out can be judged.
    expect(judge.seen[1]).toContain('<structured tool="backlog_get">');
    expect(r.sections[1]!.artifact).toContain("View my renewal quote in the portal");
  }, 30_000);

  it("fails every criterion of a task that saved nothing", async () => {
    const lazy: Model = {
      id: "fake:lazy",
      runAgent: async () => ({ finalText: "I will not.", toolCalls: [], turns: 1, inputTokens: 1, outputTokens: 1, stop: "done" }),
      complete: async () => "",
    };
    const r = await runScenario(insurance, lazy, new FakeJudge(), inProcess);
    expect(r.sections.map((s) => s.score)).toEqual([0, 0]);
    expect(r.sections[0]!.verdicts[0]!.reason).toBe("Nothing was saved for this task.");
  }, 30_000);

  it("judges only the last artifact the task itself saved, with that save's result", async () => {
    const design = (title: string) => ({ context: "eval", title, designType: "high-level", content: `# ${title}` });
    const model: Model = {
      id: "fake:drafts",
      async runAgent(prompt, _tools, callTool) {
        const shown = (await callTool("context_show", { context: "eval" })).text;
        const calls: [string, Record<string, unknown>][] = /Your task: build a \*\*backlog/.test(prompt)
          ? [
              ["backlog_save", { context: "eval", backlog: referenceBacklog(shown) }],
              ["backlog_save", { context: "eval", backlog: { title: "Broken" } }],
            ]
          : [
              ["design_save", design("Draft design ALPHA")],
              ["design_save", design("Final design BETA")],
              // Saved by the wrong task: must not count as this scenario's backlog.
              ["backlog_save", { context: "eval", backlog: { ...referenceBacklog(shown), title: "SA backlog GAMMA" } }],
            ];
        const toolCalls = [];
        for (const [name, args] of calls) toolCalls.push({ name, args, isError: (await callTool(name, args)).isError });
        return { finalText: "", toolCalls, turns: 1, inputTokens: 1, outputTokens: 1, stop: "done" as const };
      },
      complete: async () => "",
    };
    const judge = new FakeJudge();
    const r = await runScenario(insurance, model, judge, inProcess);
    expect(r.sections.map((s) => s.error)).toEqual([undefined, undefined]);
    expect(r.sections[0]!.artifact).toContain("Final design BETA");
    expect(r.sections[0]!.artifact).not.toContain("Draft design ALPHA");
    expect(r.sections[1]!.artifact).not.toContain("SA backlog GAMMA");
    expect(r.sections[1]!.artifact).toContain("View my renewal quote in the portal");
    expect(r.sections[1]!.agent!.toolCalls[1]!.isError).toBe(true);
    expect(r.sections[1]!.artifact).not.toMatch(/<last_save_result[^>]*>\s*(Tool call failed|MCP error)/);
  }, 30_000);

  it("keeps the other sections when one task's judging fails", async () => {
    const judge = new FakeJudge();
    const flaky: Model = {
      id: "fake:flaky-judge",
      runAgent: judge.runAgent.bind(judge),
      complete: async (system, prompt) => {
        if (prompt.includes('task="po_backlog"')) throw new Error("529 overloaded");
        return judge.complete(system, prompt);
      },
    };
    const r = await runScenario(insurance, new ScriptedModel(), flaky, inProcess);
    expect(r.error).toBeUndefined();
    expect(r.sections.map((s) => [s.score, s.error])).toEqual([
      [10, undefined],
      [0, "529 overloaded"],
    ]);
    expect(r.sections[1]!.artifact).toContain("View my renewal quote in the portal");
    const md = reportMarkdown([r], { server: "test", judge: "fake", date: "today" });
    expect(md).toContain("design 10, backlog error");
    expect(md).toContain("The task failed: 529 overloaded");
    expect(md).toContain("| fake:scripted | 5 (below target; 1 failed, counted as 0) | n/a |");
  }, 30_000);

  it("reports a scenario that cannot load instead of throwing", async () => {
    const broken = { ...insurance, inputsDir: join(insurance.dir, "missing") };
    const r = await runScenario(broken, new ScriptedModel(), new FakeJudge(), inProcess);
    expect(r.error).toMatch(/Loading the scenario failed at context_add_file/);
    expect(reportMarkdown([r], { server: "test", judge: "fake:judge", date: "today" })).toContain("The run failed");
  });
});

describe("sample scenarios", () => {
  const dirs: string[] = [];
  afterAll(() => Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }))));
  const workspace = () => {
    const d = mkdtempSync(join(tmpdir(), "sf-agent-eval-test-"));
    dirs.push(d);
    return d;
  };
  const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? "");

  it("accepts the insurance reference backlog with every security input traced", async () => {
    const client = await inProcess(workspace());
    try {
      expect(text(await client.callTool({ name: "context_add_file", arguments: { context: "ins", path: insurance.inputsDir } }))).toContain("Added 4 input(s)");
      const shown = text(await client.callTool({ name: "context_show", arguments: { context: "ins" } }));
      const backlog = referenceBacklog(shown);
      const saved = await client.callTool({ name: "backlog_save", arguments: { context: "ins", backlog } });
      expect(saved.isError).toBeFalsy();
      expect(text(saved)).toContain("Quality check: no issues found.");

      // Each of the six InfoSec requirements is covered by a story that cites the security email.
      const securityId = /\[(doc-[0-9a-f]{10})\] email: Security requirements/.exec(shown)![1]!;
      const citing = JSON.stringify(backlog.epics.flatMap((e) => e.stories).filter((st) => st.sourceIds?.includes(securityId)));
      for (const requirement of [/multi-factor/i, /only their own policies/i, /no card data/i, /encrypted at rest/i, /logs? in.*7 years|logins.*7 years/i, /penetration/i]) {
        expect(citing).toMatch(requirement);
      }
    } finally {
      await client.close();
    }
  }, 30_000);

  it("loads the banking scenario", async () => {
    const client = await inProcess(workspace());
    try {
      const banking = listScenarios().find((s) => s.id === "banking-onboarding")!;
      const added = text(await client.callTool({ name: "context_add_file", arguments: { context: "bank", path: banking.inputsDir } }));
      expect(added).toContain("Added 3 input(s)");
      expect(added).toContain("Non-negotiables for the onboarding redesign");
    } finally {
      await client.close();
    }
  }, 30_000);
});

describe("judging and reporting", () => {
  it("reads verdicts by number or by order, and refuses incomplete answers", () => {
    expect(parseVerdicts('[{"n":2,"pass":false,"reason":"b"},{"n":1,"pass":true}]', ["x", "y"])).toEqual([
      { criterion: "x", pass: true, reason: "" },
      { criterion: "y", pass: false, reason: "b" },
    ]);
    expect(() => parseVerdicts('[{"n":1,"pass":true}]', ["x", "y"])).toThrow(/criterion 2/);
    expect(() => parseVerdicts("I think it passes.", ["x"])).toThrow(/no JSON array/);
    // Brackets in the prose around the array, as when the judge cites a document id.
    expect(parseVerdicts('Checking criterion [1]:\n[{"n":1,"pass":true}]\nNote: the design cites [doc-1a2b].', ["x"])[0]!.pass).toBe(true);
    expect(parseVerdicts('```json\n[{"n":1,"pass":false,"reason":"see [doc-1]"}]\n```', ["x"])[0]!.reason).toBe("see [doc-1]");
  });

  it("asks for the scenario's language when it is not English", () => {
    expect(withLanguage("Draft.", "en")).toBe("Draft.");
    expect(withLanguage("Draft.", "fr")).toBe("Draft.\n\nWrite everything you produce in French.");
  });

  it("summarises scores against the target and lists missed criteria", async () => {
    const r = await runScenario(insurance, new ScriptedModel(), new FakeJudge(), inProcess);
    const md = reportMarkdown([r], { server: "v1", judge: "fake:judge", date: "2026-11-07" });
    expect(md).toContain("| fake:scripted | 7.5 | n/a | design 10, backlog 5 |");
    expect(md).toContain("### Backlog: 5/10");
    expect(md).toContain("- Missed: ");
    expect(md).toContain("100 input and 50 output tokens");
    // What the input owed to the cache, when the provider says.
    r.sections[0]!.agent!.cachedInputTokens = 80;
    r.sections[0]!.agent!.cacheWriteTokens = 15;
    expect(reportMarkdown([r], { server: "v1", judge: "j", date: "d" })).toContain("100 input (80 read from the cache, 15 written to it) and 50 output tokens");
  }, 30_000);
});
