import { describe, expect, it } from "vitest";
import { ContextRepository, Database } from "@sf-agent-po/core";
import { checkRules, contextLanguage, detectLanguage, languageFinding, wordsPattern } from "../src/checks.js";
import {
  backlogToMarkdown,
  buildOrderTable,
  buildSequence,
  checkBacklog,
  checkRequirements,
  coverageFindings,
  dependencyIds,
  dependencyLine,
  dependencyReason,
  designCoverage,
  inBuildOrder,
  mapBacklogText,
  MISSING_DEPENDENCY,
  orderFindings,
  sameComponent,
  type Backlog,
} from "../src/index.js";
import type { Requirement } from "@sf-agent-po/core";

const doc = (id: string, title: string, content: string) => ({ id, kind: "other" as const, title, source: "x", content, metadata: {}, masked: true, addedAt: "", updatedAt: "" });

describe("word lists", () => {
  it("match whole words in any case, with accents, phrases and prefixes", () => {
    const p = wordsPattern(["sécuris*", "vie privée", "rapide", "etc"]);
    expect("Les données sont SÉCURISÉES.").toMatch(p);
    expect("respect de la vie   privée").toMatch(p);
    expect("une réponse rapide").toMatch(p);
    expect("rapidement").not.toMatch(p);
    expect("etc.").toMatch(p);
    expect("etcetera").not.toMatch(p);
  });

  it("know generic personas with or without an article, in each language", () => {
    const en = checkRules("en");
    const fr = checkRules("fr");
    for (const p of ["user", "The user", "a customer", "Someone"]) expect(en.genericPersona(p), p).toBe(true);
    expect(en.genericPersona("Renewals agent")).toBe(false);
    for (const p of ["l'utilisateur", "L'utilisatrice", "un client", "Le client", "les utilisateurs"]) expect(fr.genericPersona(p), p).toBe(true);
    expect(fr.genericPersona("Gestionnaire de contrats")).toBe(false);
    // Compliance terms are found in any language: inputs need not be in the output language.
    expect("Conformément au RGPD").toMatch(en.sensitive);
    expect("GDPR applies").toMatch(fr.sensitive);
  });

  it("tell the language of a text that is long enough", () => {
    expect(detectLanguage("Le conseiller doit envoyer la lettre de renouvellement trente jours avant la date de fin du contrat.")).toBe("fr");
    expect(detectLanguage("The adviser must send the renewal letter thirty days before the end date of the contract.")).toBe("en");
    expect(detectLanguage("Send the letter.")).toBeUndefined();
    expect(languageFinding(["Le conseiller doit envoyer la lettre de renouvellement trente jours avant la date de fin du contrat."], "en", "S1")?.message).toBe(
      "This reads as French, but the context's output language is English: write it in English.",
    );
  });
});

describe("English lists against the regexes they replace", () => {
  // The 0.x regexes, as they were in backlog.ts.
  const VAGUE = /\b(fast|user[- ]friendly|easy|easily|intuitive|appropriate(ly)?|etc\.?|and so on|as needed|seamless(ly)?|robust)\b/i;
  const GENERIC_PERSONA = /^(a |an |the )?(user|users|someone|customer|person)$/i;
  const SENSITIVE = /\b(security|secure|encrypt\w*|gdpr|hipaa|pci|sox|mfa|sso|privacy|personal data|pii|compliance|audit\w*|retention|consent)\b/i;
  const en = checkRules("en");

  it("give the same answers on the cases that matter", () => {
    const vague = ["a fast page", "user-friendly", "user friendly", "Easily", "as appropriate", "appropriately", "etc.", "and so on", "as needed", "seamlessly", "robust", "quick action", "steadfast", "breakfast", "robustness"];
    for (const t of vague) expect(en.vague.test(t), t).toBe(VAGUE.test(t));
    const personas = ["user", "The user", "an Users", "customer", "a person", "Renewals agent", "user admin", "the customers"];
    for (const t of personas) expect(en.genericPersona(t), t).toBe(GENERIC_PERSONA.test(t.trim()));
    const sensitive = ["Security review", "encrypted at rest", "Encrypted__c", "Audit_Log__c", "audit trail", "GDPR", "personal data", "retention", "consent", "securely", "insecure", "PIIs", "no rules here"];
    for (const t of sensitive) expect(en.sensitive.test(t), t).toBe(SENSITIVE.test(t));
  });
});

describe("apostrophes, elisions and false friends", () => {
  it("read the typographic apostrophe as the plain one", () => {
    const fr = checkRules("fr");
    expect(fr.genericPersona("l\u2019utilisateur")).toBe(true);
    expect(fr.genericPersona("quelqu\u2019un")).toBe(true);
    expect("droits d\u2019accès").toMatch(fr.sensitive);
    expect(detectLanguage("L\u2019utilisateur d\u2019un compte qu\u2019il gère s\u2019affiche jusqu\u2019à l\u2019échéance de la période en cours")).toBe("fr");
  });

  it("count elided articles as French words", () => {
    expect(detectLanguage("L'utilisateur d'un compte qu'il gère s'affiche n'importe quand jusqu'à l'échéance aujourd'hui")).toBe("fr");
  });

  it("do not flag revenue, estimates, limits or quick actions", () => {
    const fr = checkRules("fr");
    for (const t of ["le chiffre d'affaires du trimestre", "le chiffrage des stories", "un objectif chiffré"]) expect(t, t).not.toMatch(fr.sensitive);
    expect("les données chiffrées au repos").toMatch(fr.sensitive);
    expect("les fichiers de plus de 10 Mo sont refusés").not.toMatch(fr.joining);
    expect("l'action rapide Renouveler").not.toMatch(fr.vague);
    expect("le taux de rétention des clients").not.toMatch(fr.sensitive);
    expect("la rétention des données").toMatch(fr.sensitive);
  });

  it("fall back to English for a language the context does not know", () => {
    const contexts = new ContextRepository(new Database(":memory:"));
    expect(contextLanguage(contexts, "c")).toBe("en");
    contexts.updateSettings("c", { language: "de" });
    expect(contextLanguage(contexts, "c")).toBe("en");
    contexts.updateSettings("c", { language: "fr" });
    expect(contextLanguage(contexts, "c")).toBe("fr");
  });
});

describe("checks in French", () => {
  const backlog = (persona: string, then: string): Backlog => ({
    title: "Renouvellements",
    epics: [
      {
        id: "E1",
        summary: "Lettres de renouvellement",
        outcome: "Les clients renouvellent leur contrat à temps",
        stories: [
          {
            id: "S1",
            type: "story",
            summary: "Envoyer la lettre de renouvellement",
            persona,
            want: "envoyer la lettre de renouvellement avant la date de fin",
            benefit: "le client puisse renouveler son contrat dans les délais",
            acceptanceCriteria: [{ given: "un contrat qui arrive à échéance", when: "il reste trente jours", then }],
            sourceIds: ["doc-000000000a"],
          },
        ],
      },
    ],
  });

  it("use the French lists for a French backlog, and flag one written in English", () => {
    const docs = [doc("doc-000000000a", "Atelier", "Envoyer la lettre."), doc("doc-000000000b", "Politique", "Les données personnelles sont conservées 7 ans.")];
    const fr = checkBacklog(backlog("L'utilisateur", "la lettre est envoyée rapidement"), docs, "fr").map((f) => `${f.level} ${f.where}: ${f.message}`);
    expect(fr).toContain('warning S1: Persona "L\'utilisateur" is generic; name the role, e.g. "Renewals agent".');
    expect(fr).toContain('warning S1 AC1: "rapidement" is not testable; state a measurable outcome.');
    expect(fr).toContain('warning doc-000000000b: "Politique" mentions security or compliance requirements but no epic or story cites it.');
    expect(fr.some((f) => f.includes("reads as"))).toBe(false);
    // The same backlog checked as English: the French words are not English vague words, and the language is wrong.
    const en = checkBacklog(backlog("Gestionnaire", "la lettre est envoyée rapidement"), docs, "en").map((f) => `${f.level} ${f.where}: ${f.message}`);
    expect(en).toContain("warning backlog: This reads as French, but the context's output language is English: write it in English.");
    expect(en.some((f) => f.includes("is not testable"))).toBe(false);
  });

  it("flag joined needs and the wrong language in requirements", () => {
    const docs = [doc("doc-000000000a", "Atelier", "Envoyer la lettre.")];
    const findings = checkRequirements(
      [
        { kind: "functional", statement: "Le conseiller envoie la lettre ainsi que le devis", priority: "must", sourceIds: ["doc-000000000a"] },
        { kind: "non-functional", statement: "La page s'affiche rapidement pour le conseiller", priority: "should", sourceIds: ["doc-000000000a"] },
      ],
      [],
      docs,
      "fr",
    ).map((f) => `${f.level} ${f.where}: ${f.message}`);
    expect(findings).toEqual(['warning new 1: "ainsi que" may join two needs; split the statement if it holds two.', 'warning new 2: "rapidement" cannot be tested; state a measurable target.']);
    // Several sentences: one warning, not two.
    const both = checkRequirements([{ kind: "functional", statement: "Envoyer la lettre. Envoyer aussi le devis ainsi que la facture", priority: "must", sourceIds: ["doc-000000000a"] }], [], docs, "fr");
    expect(both.filter((f) => f.level === "warning").map((f) => f.message)).toEqual(["States more than one sentence; a requirement should state one thing, so split it if it holds several."]);
    const english = checkRequirements(
      [{ kind: "functional", statement: "Le conseiller doit envoyer la lettre de renouvellement trente jours avant la date de fin du contrat", priority: "must", sourceIds: ["doc-000000000a"] }],
      [],
      docs,
      "en",
    );
    expect(english.map((f) => f.message)).toContain("This reads as French, but the context's output language is English: write it in English.");
  });
});

describe("requirement coverage", () => {
  const r = (id: string, priority: Requirement["priority"], sourceIds: string[] = []): Requirement => ({
    context: "c",
    id,
    kind: "functional",
    statement: `Statement ${id}`,
    priority,
    status: "confirmed",
    origin: "agent",
    sourceIds,
    createdAt: "",
    updatedAt: "",
  });
  const story = (id: string, requirementIds: string[], priority?: "must" | "wont") => ({
    id,
    type: "story" as const,
    summary: "Send the renewal letter",
    persona: "Renewals agent",
    want: "the letter sent",
    benefit: "clients renew",
    acceptanceCriteria: [{ given: "a policy", when: "30 days are left", then: "a letter is sent" }],
    requirementIds,
    ...(priority ? { priority } : {}),
  });
  const backlog: Backlog = {
    title: "Renewals",
    epics: [
      { id: "E1", summary: "Renewal letters", outcome: "Clients renew on time", stories: [story("S1", ["R1"]), story("S2", ["R2"], "wont")] },
      { id: "E2", summary: "Later work", outcome: "Clients renew on time", priority: "wont", stories: [story("S3", ["R3"])] },
    ],
  };

  it("counts only stories that are published, and needs no story for a won't-have requirement", () => {
    const findings = coverageFindings(backlog, [r("R1", "must"), r("R2", "must"), r("R3", "could"), r("R4", "wont")], "error");
    expect(findings.map((f) => `${f.level} ${f.where}`)).toEqual(["error R2", "warning R3"]);
    expect(coverageFindings(backlog, [r("R2", "must")], "error", new Set(["R2"]))).toEqual([]);
    expect(coverageFindings(backlog, [r("R2", "must")], "warning")[0]!.level).toBe("warning");
  });

  it("checks requirement ids, traces inputs through them, and leaves whole-backlog checks out of a draft", () => {
    const docs = [doc("doc-0000000001", "Audit policy", "Keep every letter for 10 years for the audit.")];
    const cited = checkBacklog(backlog, docs, "en", { requirements: [r("R1", "must", ["doc-0000000001"]), r("R2", "must")] });
    expect(cited.filter((f) => f.level === "error").map((f) => f.message)).toEqual(["R3 is not a confirmed requirement: cite only the confirmed ids."]);
    // The audit input is cited through R1, and the stories through their requirements.
    expect(cited.some((f) => f.where === "doc-0000000001")).toBe(false);
    expect(cited.some((f) => f.message.startsWith("No source documents"))).toBe(false);
    // Without the requirements, ids are not checked.
    expect(checkBacklog(backlog, docs).some((f) => f.message.includes("not a confirmed requirement"))).toBe(false);
    const draft = { ...backlog, epics: [{ ...backlog.epics[0]!, stories: [] }] };
    expect(checkBacklog(draft, docs, "en", { draft: true })).toEqual([]);
    expect(checkBacklog(draft, docs).map((f) => f.message)).toContain("Epic has no stories.");
  });
});

describe("field types and masking", () => {
  it("keeps every field type the checks name out of masking", async () => {
    const { DOMAIN_ALLOWLIST } = await import("@sf-agent-po/core");
    const { FIELD_TYPES } = await import("../src/design/schema.js");
    const allowed = new Set(DOMAIN_ALLOWLIST.map((a) => a.toLowerCase()));
    expect(FIELD_TYPES.filter((t) => !allowed.has(t.toLowerCase()))).toEqual([]);
  });
});

describe("build order", () => {
  const story = (id: string, more: Record<string, unknown> = {}) => ({
    id,
    type: "story" as const,
    summary: `Story ${id} summary`,
    persona: "Renewals agent",
    want: "the renewal letter",
    benefit: "clients renew on time",
    acceptanceCriteria: [{ given: "a policy", when: "it ends in 30 days", then: "a letter is sent" }],
    requirementIds: ["R1"],
    ...more,
  });
  const epic = (id: string, stories: ReturnType<typeof story>[], more: Record<string, unknown> = {}) => ({ id, summary: `Epic ${id} summary`, outcome: "Clients renew their policies on time.", stories, ...more });

  it("reads a dependency as an id or as an id with its reason, and shows both in the Markdown", () => {
    const backlog = {
      title: "Renewals",
      epics: [
        epic("E1", [story("S1", { type: "enabler", layer: "data-model", builds: ["Policy__c.Renewal_Date__c"] })]),
        epic("E2", [story("S2", { layer: "automation", uses: ["Policy__c.Renewal_Date__c"], dependsOn: [{ id: "S1", reason: "creates Renewal_Date__c" }, "S1", "S9"] })], { dependsOn: ["E1"] }),
      ],
    } as Backlog;
    const s2 = backlog.epics[1]!.stories[0]!;
    expect(dependencyIds(s2)).toEqual(["S1", "S9"]);
    expect(dependencyReason(s2, "S1")).toBe("creates Renewal_Date__c");
    expect(dependencyLine(backlog, s2, "S9")).toBe("S9");
    const md = backlogToMarkdown(backlog);
    expect(md).toContain("### S1: Story S1 summary (enabler)");
    expect(md).toContain("Layer: Data model");
    expect(md).toContain("**Builds:** Policy__c.Renewal_Date__c");
    expect(md).toContain("**Uses:** Policy__c.Renewal_Date__c");
    expect(md).toContain("**Depends on**\n- S1 Story S1 summary: creates Renewal_Date__c\n- S9");
    expect(md).toContain("Depends on: E1 (Epic E1 summary)");
    expect(checkBacklog(backlog, []).map((f) => `${f.level} ${f.where}: ${f.message}`)).toContain("error S2: Depends on S9, which is not a story in this backlog.");
  });

  it("checks the epics' dependencies: known, not themselves, listed before", () => {
    const backlog = {
      title: "Renewals",
      epics: [epic("E1", [story("S1")], { dependsOn: ["E2", "E1"] }), epic("E2", [story("S2")], { dependsOn: ["E7"] })],
    } as Backlog;
    const found = checkBacklog(backlog, []).map((f) => `${f.level} ${f.where}: ${f.message}`);
    expect(found).toContain("warning E1: Depends on E2, which is listed after it: list the epics in build order.");
    expect(found).toContain("error E1: An epic cannot depend on itself.");
    expect(found).toContain("error E2: Depends on E7, which is not an epic of this backlog.");
  });

  it("names a component the same way with or without its type word, but not two types, nor a field without its object", () => {
    expect(sameComponent("Flow Policy_Renewal", "policy_renewal")).toBe(true);
    expect(sameComponent("Policy_Renewal (flow)", "Policy_Renewal")).toBe(true);
    expect(sameComponent("CustomField Account.VIP__c", "Custom Field account.vip__c")).toBe(true);
    expect(sameComponent("ApexClass RenewalService", "Apex class RenewalService")).toBe(true);
    expect(sameComponent("Report Renewals", "Dashboard Renewals")).toBe(false);
    expect(sameComponent("Flow Renewal", "Apex class Renewal")).toBe(false);
    // A lookup is often named like the object it points to: a name alone is not a field.
    expect(sameComponent("Policy__c.Renewal_Date__c", "Renewal_Date__c")).toBe(false);
    expect(sameComponent("Claim__c.Policy__c", "Policy__c")).toBe(false);
    expect(sameComponent("Policy__c.Renewal_Date__c", "Claim__c.Renewal_Date__c")).toBe(false);
    expect(sameComponent("Policy__c", "Policy__c.Renewal_Date__c")).toBe(false);
    expect(sameComponent("", "")).toBe(false);
  });

  it("finds a missing dependency, a dependency on a later layer with no reason, and two stories building one component", () => {
    const backlog = {
      title: "Renewals",
      epics: [
        epic("E1", [
          story("S1", { layer: "data-model", builds: ["Policy__c.Renewal_Date__c"] }),
          story("S2", { layer: "data-model", builds: ["Custom Field Policy__c.Renewal_Date__c"] }),
          story("S7", { layer: "data-model", dependsOn: ["S3"] }),
        ]),
        epic("E2", [
          story("S3", { layer: "automation", builds: ["Flow Policy_Renewal"], uses: ["Policy__c.Renewal_Date__c"], dependsOn: [{ id: "S1", reason: "creates the field" }] }),
          story("S4", { layer: "ui", uses: ["Policy__c.Renewal_Date__c", "policy__c.renewal_date__c", "Policy_Renewal"] }),
          story("S5", { layer: "ui", uses: ["Policy_Renewal"], priority: "wont", builds: ["Policy__c.Renewal_Date__c"] }),
        ]),
      ],
    } as Backlog;
    const found = orderFindings(backlog).map((f) => `${f.where}: ${f.message}`);
    expect(found).toEqual([
      "S7: S7 (Data model) depends on S3 (Automation and logic), a later layer of the build order: give the reason in its dependsOn, or move the work to the right story.",
      `S4: S4 uses Policy__c.Renewal_Date__c, which S1 and S2 build, ${MISSING_DEPENDENCY}: add {"id": "S1", "reason": "builds Policy__c.Renewal_Date__c"} to its dependsOn.`,
      `S4: S4 uses Policy_Renewal, which S3 builds, ${MISSING_DEPENDENCY}: add {"id": "S3", "reason": "builds Policy_Renewal"} to its dependsOn.`,
      "S2: S1 and S2 both build Policy__c.Renewal_Date__c, and neither depends on the other: make S2 depend on S1, or build it in one story.",
    ]);
    // S3 uses the field S1 builds and depends on it: fine. The won't-have S5 is not checked.
    expect(found.some((f) => f.startsWith("S3") || f.startsWith("S5"))).toBe(false);
    // Through another story counts: S6 waits for S3, which waits for S1.
    backlog.epics[1]!.stories.push(story("S6", { layer: "ui", uses: ["Policy__c.Renewal_Date__c"], dependsOn: ["S3"] }) as never);
    expect(orderFindings(backlog).some((f) => f.where === "S6")).toBe(false);
  });

  it("does not ask a story to wait for what it builds itself, and reads dependencies through a cycle", () => {
    const self = { title: "T", epics: [epic("E1", [story("S1", { builds: ["X__c"], uses: ["X__c"] }), story("S2", { builds: ["X__c"] })])] } as Backlog;
    expect(orderFindings(self).map((f) => f.message)).toEqual(["S1 and S2 both build X__c, and neither depends on the other: make S2 depend on S1, or build it in one story."]);
    // S1 and S2 wait for each other (an error of its own); S3 waits for S1 through S2.
    const loop = {
      title: "T",
      epics: [epic("E1", [story("S1", { builds: ["X__c"], dependsOn: ["S2"] }), story("S2", { uses: ["X__c"], dependsOn: ["S1"] }), story("S3", { uses: ["X__c"], dependsOn: ["S2"] })])],
    } as Backlog;
    expect(orderFindings(loop)).toEqual([]);
  });

  it("lists the design's components that no story builds", () => {
    const backlog = { title: "T", epics: [epic("E1", [story("S1", { builds: ["Policy__c.Renewal_Date__c", "A1"] }), story("S2", { builds: ["Claim__c"], priority: "wont" })])] } as Backlog;
    const found = designCoverage(backlog, [
      { label: "new field Policy__c.Renewal_Date__c", names: ["Policy__c.Renewal_Date__c"] },
      { label: "new automation A1 Renewal_Reminder", names: ["A1", "Renewal_Reminder"] },
      { label: "new object Claim__c", names: ["Claim__c"] },
    ]);
    expect(found.map((f) => f.message)).toEqual(["The design's new object Claim__c is built by no story: name it in the builds of the story that does, or say in gaps or open questions why it is left out."]);
  });

  it("orders the stories by their dependencies, then epic, layer and the order written, and keeps each epic in that order", () => {
    const backlog = {
      title: "Renewals",
      epics: [
        epic("E1", [
          story("S2", { layer: "automation", dependsOn: [{ id: "S5", reason: "uses the integration user" }] }),
          story("S1", { layer: "data-model", type: "enabler" }),
          story("S3", { layer: "ui", dependsOn: ["S1"], priority: "wont" }),
        ]),
        epic("E2", [story("S4", { layer: "data-model" }), story("S5", { layer: "security", dependsOn: ["S4"] })]),
      ],
    } as Backlog;
    expect(buildSequence(backlog)).toEqual(["S1", "S4", "S5", "S2"]);
    const ordered = inBuildOrder(backlog);
    expect(ordered.sequence).toEqual(["S1", "S4", "S5", "S2"]);
    expect(ordered.epics[0]!.stories.map((s) => s.id)).toEqual(["S1", "S2", "S3"]);
    expect(buildOrderTable(ordered)).toBe(
      [
        "| # | Story | Epic | Layer | Waits for |",
        "| --- | --- | --- | --- | --- |",
        "| 1 | S1 Story S1 summary (enabler) | E1 | Data model |  |",
        "| 2 | S4 Story S4 summary | E2 | Data model |  |",
        "| 3 | S5 Story S5 summary | E2 | Security and access | S4 |",
        "| 4 | S2 Story S2 summary | E1 | Automation and logic | S5: uses the integration user |",
      ].join("\n"),
    );
    expect(backlogToMarkdown(ordered)).toContain("## Build order\n\n| # | Story |");
    // A backlog with no layers (saved before them) keeps its order and gets no sequence.
    const old = { title: "Old", epics: [epic("E1", [story("S2", { dependsOn: ["S1"] }), story("S1")])] } as Backlog;
    expect(inBuildOrder(old)).toBe(old);
    // Stories in a cycle come last, as written.
    const loop = { title: "Loop", epics: [epic("E1", [story("S1", { layer: "ui", dependsOn: ["S2"] }), story("S2", { layer: "ui", dependsOn: ["S1"] }), story("S3", { layer: "ui" })])] } as Backlog;
    expect(buildSequence(loop)).toEqual(["S3", "S1", "S2"]);
  });

  it("masks what builds, uses and the dependency reasons say, and keeps the ids", () => {
    const backlog = { title: "T", epics: [epic("E1", [story("S1", { builds: ["A"], uses: ["B"], dependsOn: [{ id: "S0", reason: "C" }, "S0"] })])] } as Backlog;
    const out = mapBacklogText(backlog, (t) => t.toLowerCase());
    expect(out.epics[0]!.stories[0]).toMatchObject({ builds: ["a"], uses: ["b"], dependsOn: [{ id: "S0", reason: "c" }, "S0"] });
  });
});
