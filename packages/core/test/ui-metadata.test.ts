import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scanProject, type ParseCache, type ParsedComponent, type ParsedMetadata } from "../src/index.js";

// Lightning web and Aura components, Lightning pages, quick actions, business processes,
// custom permissions, custom labels and global value sets: read in detail.

const xml = (type: string, body: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<${type} xmlns="http://soap.sforce.com/2006/04/metadata">\n${body}\n</${type}>\n`;

const SOURCE: Record<string, string> = {
  "sfdx-project.json": JSON.stringify({ packageDirectories: [{ path: "force-app", default: true }] }),
  "force-app/main/default/lwc/policyCard/policyCard.js": `import { LightningElement, wire } from 'lwc';
import getPolicies from '@salesforce/apex/PolicyController.getPolicies';
import other from '@salesforce/apex/ns.Other.method';
import STATUS from '@salesforce/schema/Policy__c.Status__c';
import HOLDER from "@salesforce/schema/Policy__c.Holder__r.Name";
import POLICY from '@salesforce/schema/Policy__c';
import title from '@salesforce/label/c.Policy_Title';
import managedLabel from '@salesforce/label/ns.Their_Label';
import canEdit from '@salesforce/customPermission/Edit_Policies';
import logo from '@salesforce/resourceUrl/Logo';
import { format } from 'c/policyUtils';
// import old from '@salesforce/apex/OldController.run';
/* import older from '@salesforce/apex/OlderController.run'; */
const FIELDS = ['Policy__c.Premium__c', 'not.a.field', "https://example.com/x.y__c"];
export default class PolicyCard extends LightningElement {}
`,
  "force-app/main/default/lwc/policyCard/policyCard.html": `<template>
  <c-policy-row record={policy}></c-policy-row>
  <!-- <c-old-row></c-old-row> -->
  <lightning-card title="x"></lightning-card>
</template>`,
  "force-app/main/default/lwc/policyCard/policyCard.css": `.x { color: red; } /* @salesforce/apex/CssOnly.run */`,
  "force-app/main/default/lwc/policyCard/policyCard.js-meta.xml": xml(
    "LightningComponentBundle",
    `<apiVersion>62.0</apiVersion><isExposed>true</isExposed><masterLabel>Policy card</masterLabel><description>Shows a policy</description>
<targets><target>lightning__RecordPage</target><target>lightning__AppPage</target></targets>
<targetConfigs><targetConfig targets="lightning__RecordPage"><objects><object>Policy__c</object></objects></targetConfig></targetConfigs>`,
  ),
  "force-app/main/default/lwc/policyCard/__tests__/policyCard.test.js": `import run from '@salesforce/apex/TestOnly.run';`,
  "force-app/main/default/lwc/policyRow/policyRow.js": `export default class PolicyRow {}`,
  "force-app/main/default/lwc/policyUtils/policyUtils.js": `export const format = (x) => x;`,
  "force-app/main/default/aura/policyList/policyList.cmp": `<aura:component controller="PolicyController" implements="force:hasRecordId, flexipage:availableForRecordHome">
  <aura:attribute name="policies" type="Policy__c[]"/>
  <aura:attribute name="name" type="String"/>
  <aura:registerEvent name="pick" type="c:policyPicked"/>
  <c:policyCard/>
  <!-- <c:oldList/> -->
  {!v.policy.Status__c} {!$Label.c.Policy_Title}
  <lightning:recordForm fields="Name,Premium__c" />
</aura:component>`,
  "force-app/main/default/aura/policyList/policyListController.js": `({
  init: function (component) {
    $A.createComponent("c:policyRow", {}, function () {});
    var t = $A.get("$Label.c.Other_Label");
    // $A.get("$Label.c.Commented_Label");
  }
})`,
  "force-app/main/default/aura/policyList/policyList.cmp-meta.xml": xml("AuraDefinitionBundle", "<apiVersion>62.0</apiVersion><description>Lists policies</description>"),
  "force-app/main/default/aura/policyPicked/policyPicked.evt": `<aura:event type="APPLICATION"/>`,
  "force-app/main/default/quickActions/Policy__c.New_Claim.quickAction-meta.xml": xml(
    "QuickAction",
    `<label>New claim</label><description>Opens a claim</description><successMessage>Claim saved</successMessage>
<type>Create</type><targetObject>Claim__c</targetObject><targetParentField>Policy__c</targetParentField><targetRecordType>Claim__c.Theft</targetRecordType>
<quickActionLayout><layoutSectionStyle>TwoColumnsLeftToRight</layoutSectionStyle><quickActionLayoutColumns><quickActionLayoutItems><field>Amount__c</field></quickActionLayoutItems></quickActionLayoutColumns></quickActionLayout>
<fieldOverrides><field>Status__c</field><literalValue>Jane Doe secret</literalValue></fieldOverrides>`,
  ),
  "force-app/main/default/quickActions/Policy__c.Edit_Status.quickAction-meta.xml": xml(
    "QuickAction",
    `<label>Edit status</label><type>Update</type><quickActionLayout><quickActionLayoutColumns><quickActionLayoutItems><field>Status__c</field></quickActionLayoutItems></quickActionLayoutColumns></quickActionLayout>`,
  ),
  "force-app/main/default/quickActions/Renew.quickAction-meta.xml": xml("QuickAction", `<label>Renew</label><type>Flow</type><flowDefinition>Policy_Renewal</flowDefinition>`),
  "force-app/main/default/quickActions/Policy__c.Card.quickAction-meta.xml": xml("QuickAction", `<label>Card</label><type>LightningWebComponent</type><lightningWebComponent>policyCard</lightningWebComponent>`),
  "force-app/main/default/flexipages/Policy_Record_Page.flexipage-meta.xml": xml(
    "FlexiPage",
    `<flexiPageRegions>
  <itemInstances><componentInstance><componentName>c:policyCard</componentName>
    <visibilityRule><criteria><leftValue>{!Record.Status__c}</leftValue><operator>EQUAL</operator><rightValue>Open</rightValue></criteria></visibilityRule>
  </componentInstance></itemInstances>
  <itemInstances><componentInstance><componentName>flowruntime:interview</componentName>
    <componentInstanceProperties><name>flowName</name><value>Policy_Renewal</value></componentInstanceProperties>
  </componentInstance></itemInstances>
  <itemInstances><componentInstance><componentName>force:highlightsPanel</componentName>
    <componentInstanceProperties><name>actionNames</name><valueList><valueListItems><value>Policy__c.New_Claim</value></valueListItems><valueListItems><value>Edit</value></valueListItems></valueList></componentInstanceProperties>
  </componentInstance></itemInstances>
  <itemInstances><componentInstance><componentName>flexipage:richText</componentName>
    <componentInstanceProperties><name>richTextValue</name><value>Call Jane Doe on 555-0100</value></componentInstanceProperties>
  </componentInstance></itemInstances>
  <itemInstances><fieldInstance><fieldItem>Record.Premium__c</fieldItem>
    <visibilityRule><criteria><leftValue>{!$Permission.CustomPermission.Edit_Policies}</leftValue><operator>EQUAL</operator><rightValue>true</rightValue></criteria></visibilityRule>
  </fieldInstance></itemInstances>
  <name>main</name><type>Region</type>
</flexiPageRegions>
<masterLabel>Policy record page</masterLabel><description>The policy page</description><sobjectType>Policy__c</sobjectType>
<template><name>flexipage:recordHomeTemplateDesktop</name></template><type>RecordPage</type>`,
  ),
  "force-app/main/default/objects/Policy__c/Policy__c.object-meta.xml": xml("CustomObject", "<label>Policy</label>"),
  "force-app/main/default/objects/Policy__c/fields/Status__c.field-meta.xml": xml(
    "CustomField",
    "<fullName>Status__c</fullName><label>Status</label><type>Picklist</type><valueSet><valueSetName>Policy_Statuses</valueSetName></valueSet>",
  ),
  "force-app/main/default/objects/Policy__c/fields/Premium__c.field-meta.xml": xml("CustomField", "<fullName>Premium__c</fullName><type>Currency</type>"),
  "force-app/main/default/objects/Claim__c/Claim__c.object-meta.xml": xml("CustomObject", "<label>Claim</label>"),
  "force-app/main/default/objects/Claim__c/fields/Amount__c.field-meta.xml": xml("CustomField", "<fullName>Amount__c</fullName><type>Currency</type>"),
  "force-app/main/default/objects/Claim__c/fields/Status__c.field-meta.xml": xml("CustomField", "<fullName>Status__c</fullName><type>Text</type>"),
  "force-app/main/default/objects/Claim__c/fields/Policy__c.field-meta.xml": xml("CustomField", "<fullName>Policy__c</fullName><type>Lookup</type><referenceTo>Policy__c</referenceTo>"),
  "force-app/main/default/objects/Claim__c/recordTypes/Theft.recordType-meta.xml": xml("RecordType", "<fullName>Theft</fullName><active>true</active><label>Theft</label>"),
  "force-app/main/default/objects/Opportunity/businessProcesses/Enterprise.businessProcess-meta.xml": xml(
    "BusinessProcess",
    "<fullName>Enterprise</fullName><description>Big deals</description><isActive>true</isActive><values><fullName>Prospecting</fullName><default>true</default></values><values><fullName>Closed Won</fullName><default>false</default></values>",
  ),
  "force-app/main/default/objects/Opportunity/recordTypes/Big.recordType-meta.xml": xml("RecordType", "<fullName>Big</fullName><active>true</active><businessProcess>Enterprise</businessProcess><label>Big</label>"),
  "force-app/main/default/customPermissions/Edit_Policies.customPermission-meta.xml": xml(
    "CustomPermission",
    "<label>Edit policies</label><description>Can edit</description><isLicensed>false</isLicensed><requiredPermission><customPermission>View_Policies</customPermission><dependency>true</dependency></requiredPermission><requiredPermission><customPermission>Old_Rule</customPermission><dependency>false</dependency></requiredPermission>",
  ),
  "force-app/main/default/customPermissions/View_Policies.customPermission-meta.xml": xml("CustomPermission", "<label>View policies</label><isLicensed>false</isLicensed>"),
  "force-app/main/default/labels/CustomLabels.labels-meta.xml": xml(
    "CustomLabels",
    `<labels><fullName>Policy_Title</fullName><categories>Policy, UI</categories><language>en_US</language><protected>false</protected><shortDescription>Policy title</shortDescription><value>Policy of Jane Doe</value></labels>
<labels><fullName>Unused</fullName><language>en_US</language><protected>true</protected><shortDescription>Unused</shortDescription><value>Nothing</value></labels>`,
  ),
  "force-app/main/default/globalValueSets/Policy_Statuses.globalValueSet-meta.xml": xml(
    "GlobalValueSet",
    `<customValue><fullName>Open</fullName><default>true</default><label>Open</label></customValue>
<customValue><fullName>Closed</fullName><default>false</default><label>Fermé</label><isActive>false</isActive></customValue>
<description>Statuses</description><masterLabel>Policy statuses</masterLabel><sorted>false</sorted>`,
  ),
  "force-app/main/default/classes/PolicyController.cls": "public with sharing class PolicyController { public static String title() { return FeatureManagement.checkPermission('Edit_Policies') && System.FeatureManagement.checkPermission('View_Policies') ? Label.Policy_Title : ''; } }",
  "force-app/main/default/classes/PolicyController.cls-meta.xml": xml("ApexClass", "<apiVersion>62.0</apiVersion>"),
  "force-app/main/default/flows/Policy_Renewal.flow-meta.xml": xml("Flow", "<processType>Flow</processType><status>Active</status>"),
};

/** The same types in metadata format, as an org run retrieves them. */
const MDAPI: Record<string, string> = {
  "src/objects/Opportunity.object": xml(
    "CustomObject",
    "<businessProcesses><fullName>Partner</fullName><isActive>false</isActive><values><fullName>Prospecting</fullName></values></businessProcesses><recordTypes><fullName>Channel</fullName><businessProcess>Partner</businessProcess><label>Channel</label></recordTypes>",
  ),
  "src/labels/CustomLabels.labels": xml("CustomLabels", "<labels><fullName>Greeting</fullName><language>en_US</language><protected>false</protected><shortDescription>Hi</shortDescription><value>Hello</value></labels>"),
  "src/quickActions/Account.Log.quickAction": xml("QuickAction", "<type>LogACall</type><targetObject>Task</targetObject><label>Log</label>"),
  // A standard lookup is named by its relationship: Account for AccountId.
  "src/quickActions/Account.New_Contact.quickAction": xml("QuickAction", "<type>Create</type><targetObject>Contact</targetObject><targetParentField>Account</targetParentField><label>New contact</label>"),
  "src/aura/accountList/accountList.cmp": `<aura:component><c:accountCard/></aura:component>`,
  "src/aura/accountList/accountList.cmp-meta.xml": xml("AuraDefinitionBundle", "<apiVersion>62.0</apiVersion>"),
  "src/lwc/accountCard/accountCard.js": `import NAME from '@salesforce/schema/Account.Name';`,
  "src/lwc/accountCard/accountCard.js-meta.xml": xml("LightningComponentBundle", "<apiVersion>62.0</apiVersion><isExposed>false</isExposed>"),
  "src/flexipages/Account_Page.flexipage": xml("FlexiPage", "<masterLabel>Account</masterLabel><sobjectType>Account</sobjectType><type>RecordPage</type><flexiPageRegions><componentInstances><componentName>c:accountCard</componentName></componentInstances><name>main</name><type>Region</type></flexiPageRegions>"),
  "src/customPermissions/Approve.customPermission": xml("CustomPermission", "<label>Approve</label><connectedApp>Mobile</connectedApp>"),
  "src/globalValueSets/Regions.globalValueSet": xml("GlobalValueSet", "<masterLabel>Regions</masterLabel><customValue><fullName>EU</fullName><default>false</default></customValue>"),
};

let root: string;
const write = (base: string, files: Record<string, string>) => {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(base, rel)), { recursive: true });
    writeFileSync(join(base, rel), content);
  }
};
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "sfui-"));
  write(join(root, "source"), SOURCE);
  write(join(root, "mdapi"), MDAPI);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const edgesOf = (parsed: ParsedMetadata, type: string, name: string) =>
  parsed.edges
    .filter((e) => e.from.type === type && e.from.name === name)
    .map((e) => `${e.kind} ${e.to.type}:${e.to.name}`)
    .sort();
const find = (parsed: ParsedMetadata, type: string, name: string): ParsedComponent | undefined => parsed.components.find((c) => c.type === type && c.name === name);

describe("Lightning components, pages, actions and values", () => {
  it("reads a Lightning web component: its imports, templates and targets, not its tests, comments or styles", async () => {
    const parsed = await scanProject(join(root, "source"));
    expect(parsed.skipped).toEqual([]);
    const card = find(parsed, "LightningComponentBundle", "policyCard")!;
    expect(card).toMatchObject({
      file: "force-app/main/default/lwc/policyCard/policyCard.js",
      label: "Policy card",
      text: "Shows a policy",
      attrs: { exposed: true, targets: ["lightning__AppPage", "lightning__RecordPage"], objects: ["Policy__c"] },
    });
    expect(parsed.components.filter((c) => c.type === "LightningComponentBundle" && c.name === "policyCard")).toHaveLength(1);
    expect(edgesOf(parsed, "LightningComponentBundle", "policyCard")).toEqual([
      "calls ApexClass:PolicyController",
      "calls LightningComponentBundle:policyRow",
      "calls LightningComponentBundle:policyUtils",
      "reads CustomField:Policy__c.Holder__c",
      "reads CustomField:Policy__c.Premium__c",
      "reads CustomField:Policy__c.Status__c",
      "reads CustomLabel:Policy_Title",
      "reads CustomObject:Policy__c",
      "reads CustomPermission:Edit_Policies",
    ].sort());
  });

  it("reads an Aura component: its controller, components, events, labels, objects and fields", async () => {
    const parsed = await scanProject(join(root, "source"));
    const list = find(parsed, "AuraDefinitionBundle", "policyList")!;
    expect(list).toMatchObject({
      file: "force-app/main/default/aura/policyList/policyList.cmp",
      text: "Lists policies",
      attrs: { kind: "component", controller: "PolicyController", implements: ["flexipage:availableForRecordHome", "force:hasRecordId"] },
    });
    expect(edgesOf(parsed, "AuraDefinitionBundle", "policyList")).toEqual([
      "calls ApexClass:PolicyController",
      "calls LightningComponentBundle:policyCard",
      // Named alone, a field is linked where one object alone has it: two have Status__c.
      "reads CustomField:Policy__c.Premium__c",
      "reads CustomLabel:Other_Label",
      "reads CustomLabel:Policy_Title",
      "reads CustomObject:Policy__c",
      "references AuraDefinitionBundle:policyPicked",
      "references LightningComponentBundle:policyRow",
    ].sort());
    expect(find(parsed, "AuraDefinitionBundle", "policyPicked")?.attrs).toEqual({ kind: "event" });
  });

  it("reads quick actions: what they write, show, preset and open, never a preset value", async () => {
    const parsed = await scanProject(join(root, "source"));
    const create = find(parsed, "QuickAction", "Policy__c.New_Claim")!;
    expect(create).toMatchObject({ parent: "Policy__c", label: "New claim", attrs: { actionType: "Create", targetObject: "Claim__c" }, text: "Opens a claim\nClaim saved" });
    expect(JSON.stringify(create)).not.toContain("Jane");
    expect(edgesOf(parsed, "QuickAction", "Policy__c.New_Claim")).toEqual([
      "part_of CustomObject:Policy__c",
      "references RecordType:Claim__c.Theft",
      "shows CustomField:Claim__c.Amount__c",
      "writes CustomField:Claim__c.Policy__c",
      "writes CustomField:Claim__c.Status__c",
      "writes CustomObject:Claim__c",
    ]);
    expect(edgesOf(parsed, "QuickAction", "Policy__c.Edit_Status")).toEqual(["part_of CustomObject:Policy__c", "shows CustomField:Policy__c.Status__c", "writes CustomObject:Policy__c"]);
    expect(edgesOf(parsed, "QuickAction", "Renew")).toEqual(["calls Flow:Policy_Renewal"]);
    expect(edgesOf(parsed, "QuickAction", "Policy__c.Card")).toEqual(["calls LightningComponentBundle:policyCard", "part_of CustomObject:Policy__c"]);
  });

  it("reads a Lightning page: its object, components, fields, flows, actions and visibility, never a property's text", async () => {
    const parsed = await scanProject(join(root, "source"));
    const page = find(parsed, "FlexiPage", "Policy_Record_Page")!;
    expect(page).toMatchObject({
      parent: "Policy__c",
      label: "Policy record page",
      text: "The policy page",
      attrs: { pageType: "RecordPage", object: "Policy__c", template: "flexipage:recordHomeTemplateDesktop", components: 4 },
    });
    expect(JSON.stringify(page)).not.toContain("Jane");
    expect(edgesOf(parsed, "FlexiPage", "Policy_Record_Page")).toEqual([
      "calls Flow:Policy_Renewal",
      "part_of CustomObject:Policy__c",
      "reads CustomField:Policy__c.Status__c",
      "reads CustomPermission:Edit_Policies",
      "shows CustomField:Policy__c.Premium__c",
      "shows LightningComponentBundle:policyCard",
      "shows QuickAction:Policy__c.New_Claim",
    ]);
  });

  it("reads business processes, custom permissions, labels and global value sets, and links what uses them", async () => {
    const parsed = await scanProject(join(root, "source"));
    expect(find(parsed, "BusinessProcess", "Opportunity.Enterprise")).toMatchObject({ parent: "Opportunity", attrs: { active: true, values: 2 }, text: "Big deals\nProspecting\nClosed Won" });
    expect(edgesOf(parsed, "BusinessProcess", "Opportunity.Enterprise")).toEqual(["part_of CustomObject:Opportunity", "references CustomField:Opportunity.StageName"]);
    expect(edgesOf(parsed, "RecordType", "Opportunity.Big")).toEqual(["part_of CustomObject:Opportunity", "references BusinessProcess:Opportunity.Enterprise"]);
    // The object of a folder holding only a business process is still part of the project.
    expect(find(parsed, "CustomObject", "Opportunity")?.missing).toBeUndefined();

    expect(find(parsed, "CustomPermission", "Edit_Policies")).toMatchObject({ label: "Edit policies", attrs: { licensed: false }, text: "Can edit" });
    expect(edgesOf(parsed, "CustomPermission", "Edit_Policies")).toEqual(["references CustomPermission:View_Policies"]);

    expect(find(parsed, "CustomLabels", "CustomLabels")).toMatchObject({ attrs: { labels: 2 } });
    expect(find(parsed, "CustomLabel", "Policy_Title")).toMatchObject({
      parent: "CustomLabels",
      parentType: "CustomLabels",
      attrs: { language: "en_US", protected: false, categories: ["Policy", "UI"] },
      text: "Policy title\nPolicy of Jane Doe",
    });
    expect(find(parsed, "CustomLabel", "Policy_Title")?.missing).toBeUndefined();
    expect(edgesOf(parsed, "ApexClass", "PolicyController")).toEqual(["reads CustomLabel:Policy_Title", "reads CustomPermission:Edit_Policies", "reads CustomPermission:View_Policies"]);
    // A label only used is a placeholder, as before.
    expect(find(parsed, "CustomLabel", "Other_Label")?.missing).toBe(true);

    expect(find(parsed, "GlobalValueSet", "Policy_Statuses")).toMatchObject({ label: "Policy statuses", attrs: { values: 2, inactive: 1, sorted: false }, text: "Statuses\nOpen\nClosed (Fermé)" });
    expect(edgesOf(parsed, "CustomField", "Policy__c.Status__c")).toEqual(["part_of CustomObject:Policy__c", "references GlobalValueSet:Policy_Statuses"]);
  });

  it("reads the same types in metadata format, as an org run retrieves them", async () => {
    const parsed = await scanProject(join(root, "mdapi"));
    expect(parsed.skipped).toEqual([]);
    expect(find(parsed, "BusinessProcess", "Opportunity.Partner")).toMatchObject({ parent: "Opportunity", file: "src/objects/Opportunity.object", attrs: { active: false, values: 1 } });
    expect(edgesOf(parsed, "RecordType", "Opportunity.Channel")).toContain("references BusinessProcess:Opportunity.Partner");
    expect(find(parsed, "CustomLabel", "Greeting")).toMatchObject({ parent: "CustomLabels", file: "src/labels/CustomLabels.labels" });
    expect(find(parsed, "QuickAction", "Account.Log")).toMatchObject({ parent: "Account", attrs: { actionType: "LogACall", targetObject: "Task" } });
    expect(edgesOf(parsed, "QuickAction", "Account.New_Contact")).toEqual(["part_of CustomObject:Account", "writes CustomField:Contact.AccountId", "writes CustomObject:Contact"]);
    expect(edgesOf(parsed, "AuraDefinitionBundle", "accountList")).toEqual(["calls LightningComponentBundle:accountCard"]);
    expect(find(parsed, "LightningComponentBundle", "accountCard")).toMatchObject({ file: "src/lwc/accountCard/accountCard.js", attrs: { exposed: false } });
    expect(edgesOf(parsed, "LightningComponentBundle", "accountCard")).toEqual(["reads CustomField:Account.Name"]);
    expect(edgesOf(parsed, "FlexiPage", "Account_Page")).toEqual(["part_of CustomObject:Account", "shows LightningComponentBundle:accountCard"]);
    expect(edgesOf(parsed, "CustomPermission", "Approve")).toEqual(["references ConnectedApp:Mobile"]);
    expect(find(parsed, "GlobalValueSet", "Regions")?.attrs).toEqual({ values: 1 });
  });

  it("reads a bundle again when any of its files changes, and reuses it when none does", async () => {
    const store = new Map<string, { hash: string; components: ParsedComponent[] }>();
    const cache: ParseCache = {
      get: (file, hash) => (store.get(file)?.hash === hash ? store.get(file)!.components : undefined),
      put: (file, hash, components) => void store.set(file, { hash, components }),
    };
    const dir = join(root, "cached");
    write(dir, { "lwc/a/a.js": "import x from 'c/b';", "lwc/a/a.html": "<template></template>", "lwc/b/b.js": "" });
    const first = await scanProject(dir, { cache });
    expect(first.files).toEqual({ read: 2, reused: 0 });
    const again = await scanProject(dir, { cache });
    expect(again.files).toEqual({ read: 0, reused: 2 });
    write(dir, { "lwc/a/a.html": "<template><c-c></c-c></template>" });
    const changed = await scanProject(dir, { cache });
    expect(changed.files).toEqual({ read: 1, reused: 1 });
    expect(edgesOf(changed, "LightningComponentBundle", "a")).toEqual(["calls LightningComponentBundle:b", "calls LightningComponentBundle:c"]);
  });

  it("links no component to itself, keeps a component's links when its meta file is broken, and reads long code in linear time", async () => {
    const dir = join(root, "edge");
    write(dir, {
      "lwc/treeNode/treeNode.html": "<template><c-tree-node></c-tree-node><c-leaf></c-leaf></template>",
      "lwc/treeNode/treeNode.js": "import self from 'c/treeNode';",
      "lwc/treeNode/treeNode.js-meta.xml": "<LightningComponentBundle><isExposed>true</isExp",
      "lwc/slow/slow.js": `import${" ".repeat(200_000)}x; export${" ".repeat(200_000)}{ y }; const s = "{!${"{!".repeat(100_000)}";`,
      "aura/slow/slow.cmp": `<aura:component>${"{!".repeat(500_000)}</aura:component>`,
    });
    const started = Date.now();
    const parsed = await scanProject(dir);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(edgesOf(parsed, "LightningComponentBundle", "treeNode")).toEqual(["calls LightningComponentBundle:leaf"]);
    expect(find(parsed, "LightningComponentBundle", "treeNode")?.attrs).toEqual({});
    expect(find(parsed, "AuraDefinitionBundle", "slow")).toBeDefined();
  });

  it("keeps a bundle by name when one of its files is too broken to read", async () => {
    const dir = join(root, "broken");
    write(dir, { "aura/x/x.cmp": "<aura:component/>", "aura/x/x.cmp-meta.xml": "<!DOCTYPE x><x/>" });
    const parsed = await scanProject(dir);
    // A broken -meta.xml leaves the markup's links; the component is still there.
    expect(find(parsed, "AuraDefinitionBundle", "x")).toMatchObject({ file: "aura/x/x.cmp", attrs: { kind: "component" } });
  });
});
