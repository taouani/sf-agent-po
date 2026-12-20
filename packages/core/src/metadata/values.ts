// Values and switches the rest of the org names: custom labels, global value sets and custom
// permissions. Label values and picklist values are people's words: they go to `text`.

import type { ParsedComponent, Ref } from "./model.js";
import { bool, list, obj, str } from "./xml.js";

const joinText = (...parts: (string | undefined)[]) => parts.filter((p): p is string => !!p && p.trim() !== "").join("\n");
const prune = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && !(Array.isArray(v) && v.length === 0)));
const NAME = /^[A-Za-z_]\w*$/;

/**
 * A custom labels file ("CustomLabels"): the file itself, and each label in it as a
 * CustomLabel, part of the file, which the Apex, pages and components that use it read. A
 * label's value and short description go to `text`; its language, whether it is protected
 * and its categories to attrs.
 */
export function readCustomLabels(name: string, root: Record<string, unknown>, file: string): ParsedComponent[] {
  const labels = list(root.labels).map(obj).filter((l) => NAME.test(str(l.fullName) ?? ""));
  const out: ParsedComponent[] = [{ type: "CustomLabels", name, file, attrs: { labels: labels.length }, text: "" }];
  for (const l of labels) {
    out.push({
      type: "CustomLabel",
      name: str(l.fullName)!,
      parent: name,
      parentType: "CustomLabels",
      file,
      attrs: prune({
        language: str(l.language),
        protected: bool(l.protected),
        categories: str(l.categories)?.split(",").map((c) => c.trim()).filter(Boolean),
      }),
      text: joinText(str(l.shortDescription), str(l.value)),
    });
  }
  return out;
}

/** Picklist values as text: "Gold (Gold customers)" when the label differs, else the value. */
const valuesText = (values: Record<string, unknown>[]) =>
  values.map((v) => {
    const value = str(v.fullName);
    const label = str(v.label);
    return label && value && label !== value ? `${value} (${label})` : (value ?? label);
  });

/**
 * A global value set: a picklist's values shared by several fields, which reference it
 * (their attrs' `valueSetName`). How many values it has goes to attrs, the values to `text`.
 */
export function readGlobalValueSet(name: string, root: Record<string, unknown>, file: string): ParsedComponent {
  const values = list(root.customValue).map(obj);
  const active = values.filter((v) => bool(v.isActive) !== false);
  return {
    type: "GlobalValueSet",
    name,
    label: str(root.masterLabel),
    file,
    attrs: prune({ values: values.length, inactive: values.length - active.length || undefined, sorted: bool(root.sorted) }),
    text: joinText(str(root.description), ...valuesText(values)),
  };
}

/**
 * A custom permission: what code, pages, components and validation can check. It references
 * the custom permissions it needs turned on with it (a requirement with `dependency` false is
 * not one), and the connected app it belongs to.
 * Permission sets and profiles grant it.
 */
export function readCustomPermission(name: string, root: Record<string, unknown>, file: string): ParsedComponent {
  const refs: Ref[] = [];
  for (const r of list(root.requiredPermission).map(obj)) {
    const n = str(r.customPermission);
    if (n && NAME.test(n) && bool(r.dependency) !== false) refs.push({ kind: "references", type: "CustomPermission", name: n });
  }
  const app = str(root.connectedApp);
  if (app && NAME.test(app)) refs.push({ kind: "references", type: "ConnectedApp", name: app });
  return {
    type: "CustomPermission",
    name,
    label: str(root.label),
    file,
    attrs: prune({ licensed: bool(root.isLicensed) }),
    refs,
    text: joinText(str(root.description)),
  };
}
