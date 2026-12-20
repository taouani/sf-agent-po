// What users see and click: Lightning web components, Aura components, Lightning pages
// (FlexiPages) and quick actions. What their code imports and their markup uses is linked;
// their text is not kept, except a description.

import type { ComponentType, ParsedComponent, Ref } from "./model.js";
import { attr, between, MAX_MARKUP_LENGTH, tags, withoutComments } from "./markup.js";
import { isCustomName, isStandardObject } from "./objects.js";
import { bool, list, obj, parseMetadataXml, str } from "./xml.js";

const joinText = (...parts: (string | undefined)[]) => parts.filter((p): p is string => !!p && p.trim() !== "").join("\n");
const prune = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && !(Array.isArray(v) && v.length === 0)));
const NAME = /^[A-Za-z_]\w*$/;
const CUSTOM_FIELD = /^[A-Za-z_]\w*__(?:c|pc)$/i;
/** Either kind of component, Aura first: `<c:foo>` in Aura markup and "c:foo" in a page can be both. */
const LIGHTNING: readonly ComponentType[] = ["AuraDefinitionBundle", "LightningComponentBundle"];
const WEB_FIRST: readonly ComponentType[] = ["LightningComponentBundle", "AuraDefinitionBundle"];

/** A list of refs that keeps each one once. */
function refList() {
  const refs: Ref[] = [];
  const seen = new Set<string>();
  const add = (ref: Ref) => {
    const id = JSON.stringify(ref).toLowerCase();
    if (!seen.has(id)) {
      seen.add(id);
      refs.push(ref);
    }
  };
  return { refs, add };
}

/**
 * JavaScript with its comments blanked out, strings kept, in one pass. A regular expression
 * literal holding a quote can throw it off; the worst that does is keep a comment.
 */
export function jsWithoutComments(code: string): string {
  const out: string[] = [];
  let from = 0;
  let i = 0;
  while (i < code.length) {
    const ch = code[i]!;
    if (ch === "/" && (code[i + 1] === "/" || code[i + 1] === "*")) {
      out.push(code.slice(from, i), " ");
      const end = code[i + 1] === "/" ? code.indexOf("\n", i + 2) : code.indexOf("*/", i + 2);
      i = from = end < 0 ? code.length : code[i + 1] === "/" ? end : end + 2;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < code.length && code[j] !== ch && !(ch !== "`" && code[j] === "\n")) j += code[j] === "\\" ? 2 : 1;
      i = Math.min(j + 1, code.length);
    } else i++;
  }
  out.push(code.slice(from));
  return out.join("");
}

/** "c-policy-card" (a tag in a template) is the component policyCard. */
const fromKebab = (tag: string) => tag.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/**
 * A JS file's import sources: `... from "x"` (imports and re-exports), `import "x"` and
 * `import("x")`. Each pattern has one run of spaces at most, so long ones cost linear time.
 */
function importsOf(code: string): string[] {
  const out: string[] = [];
  for (const m of code.matchAll(/\bfrom\s*["']([^"'\n]+)["']/g)) out.push(m[1]!);
  for (const m of code.matchAll(/\bimport\s*(?:\(\s*)?["']([^"'\n]+)["']/g)) out.push(m[1]!);
  return out;
}

/** The refs without those to the component itself: a recursive template, a self-import. */
const notSelf = (refs: Ref[], type: ComponentType, name: string) =>
  refs.filter((r) => !("type" in r && (typeof r.type === "string" ? [r.type] : r.type).includes(type) && r.name.toLowerCase() === name.toLowerCase()));

/** What a Lightning web component's JavaScript imports: Apex, fields, labels, permissions, resources, other components. */
function readLwcImports(code: string, add: (ref: Ref) => void): void {
  for (const source of importsOf(code)) {
    const scoped = /^@salesforce\/(\w+)\/(.+)$/.exec(source);
    if (scoped) {
      const [, kind, rest] = scoped as unknown as [string, string, string];
      const parts = rest.split(".");
      switch (kind) {
        case "apex":
        case "apexContinuation":
          // Class.method; ns.Class.method is a managed package's class.
          if (parts.length === 2 && NAME.test(parts[0]!)) add({ kind: "calls", type: "ApexClass", name: parts[0]! });
          break;
        case "schema":
          if (parts.every((p) => NAME.test(p))) add(parts.length > 1 ? { kind: "reads", object: parts[0]!, path: parts.slice(1).join(".") } : { kind: "reads", object: parts[0]! });
          break;
        case "label":
          // c.My_Label; ns.Label is a managed package's.
          if (parts.length === 2 && parts[0] === "c" && NAME.test(parts[1]!)) add({ kind: "reads", type: "CustomLabel", name: parts[1]! });
          break;
        case "customPermission":
          if (NAME.test(rest)) add({ kind: "reads", type: "CustomPermission", name: rest });
          break;
        case "resourceUrl":
          if (NAME.test(rest)) add({ kind: "reads", type: "StaticResource", name: rest, known: true });
          break;
        case "messageChannel":
          if (NAME.test(rest)) add({ kind: "references", type: "LightningMessageChannel", name: rest, known: true });
          break;
      }
      continue;
    }
    const local = /^c\/([A-Za-z_]\w*)$/.exec(source);
    if (local) add({ kind: "calls", type: "LightningComponentBundle", name: local[1]! });
  }
  // getRecord({ fields: ["Policy__c.Status__c"] }): a field named in a string, with its object.
  for (const m of code.matchAll(/["'`]([A-Za-z_]\w*)\.([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)["'`]/g)) {
    const [, object, path] = m as unknown as [string, string, string];
    if ((isCustomName(object) || isStandardObject(object)) && CUSTOM_FIELD.test(path.split(".").at(-1)!)) add({ kind: "reads", object, path });
  }
}

/**
 * A Lightning web component from its bundle's files, by their path inside the bundle
 * ("policyCard.js", "templates/row.html"). Its JavaScript links the Apex methods, fields,
 * objects, labels, custom permissions, static resources, message channels and components it
 * imports, and fields named in strings with their object ("Policy__c.Status__c"); its
 * templates link the child components they use (<c-policy-row>). Its .js-meta.xml says where
 * it can be placed (attrs `exposed`, `targets`, `objects`).
 */
export function readLwc(name: string, files: Readonly<Record<string, string>>, file: string): ParsedComponent {
  const size = Object.values(files).reduce((n, t) => n + t.length, 0);
  if (size > MAX_MARKUP_LENGTH) return { type: "LightningComponentBundle", name, file, attrs: { tooLarge: true }, text: "" };
  const { refs, add } = refList();
  const attrs: Record<string, unknown> = {};
  let label: string | undefined;
  let text = "";
  const meta = files[`${name}.js-meta.xml`];
  let root: Record<string, unknown> | undefined;
  try {
    root = meta ? obj(parseMetadataXml(meta).LightningComponentBundle) : undefined;
  } catch {
    // A broken .js-meta.xml leaves the code's links.
  }
  if (root) {
    label = str(root.masterLabel);
    text = joinText(str(root.description));
    const targets = list(obj(root.targets).target).map(str).filter((t): t is string => !!t);
    const objects = new Set<string>();
    for (const config of list(obj(root.targetConfigs).targetConfig).map(obj)) {
      for (const o of list(obj(config.objects).object).map(str)) if (o && NAME.test(o)) objects.add(o);
    }
    Object.assign(attrs, prune({ exposed: bool(root.isExposed), targets: targets.sort(), objects: [...objects].sort() }));
  }
  for (const [path, content] of Object.entries(files)) {
    if (/\.(js|ts)$/i.test(path)) readLwcImports(jsWithoutComments(content), add);
    else if (/\.html$/i.test(path)) {
      for (const m of withoutComments(content).matchAll(/<c-([a-z0-9][a-z0-9_-]*)/gi)) add({ kind: "calls", type: "LightningComponentBundle", name: fromKebab(m[1]!.toLowerCase()) });
    }
  }
  return { type: "LightningComponentBundle", name, ...(label ? { label } : {}), file, attrs, refs: notSelf(refs, "LightningComponentBundle", name), text };
}

/** Aura markup files and the kind of bundle each makes. */
const AURA_KINDS: Readonly<Record<string, string>> = { cmp: "component", app: "application", evt: "event", intf: "interface", tokens: "tokens" };

/**
 * An Aura component, application, event or interface from its bundle's files. Its markup
 * links its Apex controller, the components it uses (<c:policyCard>), what it extends or
 * handles ("c:policyEvent"), labels ($Label.c.Name), static resources, the custom objects its
 * attributes are typed by, and custom fields its expressions and field attributes name (by
 * name alone: the record behind `v.policy` is not known). Its JavaScript links labels and the
 * components it creates. `implements` (force:hasRecordId, flexipage:availableForRecordHome...)
 * says where it can be placed.
 */
export function readAura(name: string, files: Readonly<Record<string, string>>, file: string): ParsedComponent {
  const size = Object.values(files).reduce((n, t) => n + t.length, 0);
  if (size > MAX_MARKUP_LENGTH) return { type: "AuraDefinitionBundle", name, file, attrs: { tooLarge: true }, text: "" };
  const { refs, add } = refList();
  const attrs: Record<string, unknown> = {};
  let text = "";
  const shared = (code: string) => {
    for (const m of code.matchAll(/\$Label\.c\.([A-Za-z_]\w*)/g)) add({ kind: "reads", type: "CustomLabel", name: m[1]! });
    for (const m of code.matchAll(/\$Resource\.([A-Za-z_]\w*)/g)) add({ kind: "reads", type: "StaticResource", name: m[1]!, known: true });
    for (const m of code.matchAll(/["']c:([A-Za-z_]\w*)["']/g)) add({ kind: "references", type: LIGHTNING, name: m[1]! });
  };
  for (const [path, content] of Object.entries(files)) {
    const ext = /\.([a-z]+)$/i.exec(path)?.[1]?.toLowerCase();
    if (path.endsWith("-meta.xml")) {
      try {
        text = joinText(text, str(obj(parseMetadataXml(content).AuraDefinitionBundle).description));
      } catch {
        // A broken -meta.xml leaves the markup's links.
      }
      continue;
    }
    if (ext === "js") {
      shared(jsWithoutComments(content));
      continue;
    }
    const markupKind = ext && Object.hasOwn(AURA_KINDS, ext);
    if (!markupKind && ext !== "design") continue;
    const markup = withoutComments(content);
    const lower = markup.toLowerCase();
    if (markupKind && path === `${name}.${ext}`) {
      attrs.kind = AURA_KINDS[ext!];
      const head = tags(markup, lower, [`aura:${attrs.kind}`])[0];
      if (head) {
        const controller = attr(head, "controller");
        // "Foo" or "c.Foo"; "ns.Foo" is a managed package's class.
        const cls = controller?.replace(/^c\./, "");
        if (cls && NAME.test(cls)) {
          attrs.controller = cls;
          add({ kind: "calls", type: "ApexClass", name: cls });
        }
        const implemented = attr(head, "implements")?.split(",").map((s) => s.trim()).filter(Boolean);
        if (implemented?.length) attrs.implements = implemented.sort();
      }
    }
    for (const m of markup.matchAll(/<c:([A-Za-z_]\w*)/g)) add({ kind: "calls", type: LIGHTNING, name: m[1]! });
    shared(markup);
    for (const tag of tags(markup, lower, ["aura:attribute"])) {
      const type = attr(tag, "type")?.replace(/\[\]$/, "").replace(/^List<(.+)>$/i, "$1");
      if (type && NAME.test(type) && /__c$/i.test(type)) add({ kind: "reads", object: type });
    }
    for (const expression of [...between(markup, "{!", "}", 2000), ...between(markup, "{#", "}", 2000)]) {
      for (const f of expression.matchAll(/\.\s*([A-Za-z_]\w*__(?:c|pc))\b/gi)) add({ kind: "reads", field: f[1]! });
    }
    for (const m of markup.matchAll(/\b(?:fieldName|fields)\s*=\s*["']([^"'{}]{1,2000})["']/gi)) {
      for (const f of m[1]!.split(",")) if (CUSTOM_FIELD.test(f.trim())) add({ kind: "reads", field: f.trim() });
    }
  }
  return { type: "AuraDefinitionBundle", name, file, attrs, refs: notSelf(refs, "AuraDefinitionBundle", name), text };
}

/** "c:policyCard" is this project's component policyCard; "force:highlightsPanel" is Salesforce's. */
const ownComponent = (n: string | undefined) => (n && /^c:[A-Za-z_]\w*$/.test(n) ? n.slice(2) : undefined);

/**
 * A Lightning page (FlexiPage): the object a record page is for (its parent), the project's
 * components it places (`shows`), the fields it shows, the flows it runs, the actions it
 * lists (dynamic actions), and the fields and custom permissions its visibility rules test.
 * Property values are not kept: a rich text component holds people's words.
 */
export function readFlexiPage(name: string, root: Record<string, unknown>, file: string): ParsedComponent {
  const { refs, add } = refList();
  const object = str(root.sobjectType);
  const recordPath = (value: string | undefined) => {
    // {!Record.Status__c}, Record.Owner.Name
    const m = value && /^(?:\{!\s*)?Record\.([A-Za-z_][\w.]*?)\s*\}?$/.exec(value.trim());
    return m?.[1];
  };
  const visibility = (rule: unknown) => {
    for (const c of list(obj(rule).criteria).map(obj)) {
      const left = str(c.leftValue);
      const path = recordPath(left);
      if (path && object) add({ kind: "reads", object, path });
      const permission = left && /\$Permission\.CustomPermission\.([A-Za-z_]\w*)/.exec(left);
      if (permission) add({ kind: "reads", type: "CustomPermission", name: permission[1]!, known: true });
    }
  };
  let components = 0;
  for (const region of list(root.flexiPageRegions).map(obj)) {
    const items: Record<string, unknown>[] = [...list(region.itemInstances).map(obj), ...list(region.componentInstances).map((c) => ({ componentInstance: c }))];
    for (const item of items) {
      const instance = obj(item.componentInstance);
      const component = str(instance.componentName);
      if (component) {
        components++;
        const own = ownComponent(component);
        if (own) add({ kind: "shows", type: WEB_FIRST, name: own });
        for (const p of list(instance.componentInstanceProperties).map(obj)) {
          const prop = str(p.name);
          const value = str(p.value);
          if (component === "flowruntime:interview" && prop === "flowName" && value && NAME.test(value)) add({ kind: "calls", type: "Flow", name: value });
          if (prop === "actionNames") {
            for (const v of list(obj(p.valueList).valueListItems).map((x) => str(obj(x).value))) {
              if (v && /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)?$/.test(v)) add({ kind: "shows", type: "QuickAction", name: v, known: true });
            }
          }
        }
        visibility(instance.visibilityRule);
      }
      const field = obj(item.fieldInstance);
      const path = recordPath(str(field.fieldItem));
      if (path && object) add({ kind: "shows", object, path });
      visibility(field.visibilityRule);
    }
  }
  return {
    type: "FlexiPage",
    name,
    ...(object ? { parent: object } : {}),
    label: str(root.masterLabel),
    file,
    attrs: prune({ pageType: str(root.type), object, template: str(obj(root.template).name), components: components || undefined }),
    refs,
    text: joinText(str(root.description)),
  };
}

/**
 * A quick action ("Account.New_Case", or "Log_a_Call" for a global one): part of its object,
 * it writes the records it creates or updates, shows the fields of its layout, writes the
 * fields it presets (not their values: a literal can be data) and the lookup to its parent,
 * and calls the flow, page or component it opens. Its record type is referenced.
 */
export function readQuickAction(name: string, root: Record<string, unknown>, file: string): ParsedComponent {
  const { refs, add } = refList();
  const dot = name.indexOf(".");
  const parent = dot > 0 ? name.slice(0, dot) : undefined;
  const type = str(root.type);
  // An update action changes the record it is on; a create action makes a target record.
  const target = str(root.targetObject) ?? (type === "Update" ? parent : undefined);
  if (target && (type === "Create" || type === "Update")) add({ kind: "writes", object: target });
  if (target) {
    for (const column of list(obj(root.quickActionLayout).quickActionLayoutColumns).map(obj)) {
      for (const item of list(column.quickActionLayoutItems).map(obj)) {
        const f = str(item.field);
        if (f && NAME.test(f)) add({ kind: "shows", object: target, path: f });
      }
    }
    for (const o of list(root.fieldOverrides).map(obj)) {
      const f = str(o.field);
      if (f && NAME.test(f)) add({ kind: "writes", object: target, path: f });
    }
    // A custom lookup by its field (Policy__c), a standard one by its relationship (Account for AccountId).
    const parentField = str(root.targetParentField);
    if (parentField && NAME.test(parentField)) add({ kind: "writes", object: target, path: isCustomName(parentField) || /id$/i.test(parentField) ? parentField : `${parentField}Id` });
    const recordType = str(root.targetRecordType);
    if (recordType) add({ kind: "references", type: "RecordType", name: recordType.includes(".") ? recordType : `${target}.${recordType}` });
  }
  const flow = str(root.flowDefinition);
  if (flow && NAME.test(flow)) add({ kind: "calls", type: "Flow", name: flow });
  const page = str(root.page);
  if (page && NAME.test(page)) add({ kind: "calls", type: "ApexPage", name: page });
  const aura = str(root.lightningComponent)?.replace(/^c:/, "");
  if (aura && NAME.test(aura)) add({ kind: "calls", type: LIGHTNING, name: aura });
  const lwc = str(root.lightningWebComponent)?.replace(/^c:/, "");
  if (lwc && NAME.test(lwc)) add({ kind: "calls", type: "LightningComponentBundle", name: lwc });
  return {
    type: "QuickAction",
    name,
    ...(parent ? { parent } : {}),
    label: str(root.label),
    file,
    attrs: prune({ actionType: type, targetObject: target }),
    refs,
    text: joinText(str(root.description), str(root.successMessage)),
  };
}
