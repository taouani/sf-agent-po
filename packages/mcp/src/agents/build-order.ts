// The Salesforce build order: the layers a backlog is built in, each standing on the ones before
// it. The Product Owner orders epics and stories by it (PO_PRACTICES), so that a story never comes
// before the components it needs: the data model first, then access, then the logic, then what
// users see, and the transition last.

export const LAYER_IDS = ["data-model", "security", "automation", "ui", "integration", "reporting", "data-migration", "go-live"] as const;
export type LayerId = (typeof LAYER_IDS)[number];

export interface BuildLayer {
  id: LayerId;
  name: string;
  /** What the layer holds, as the agent reads it. */
  holds: string;
}

export const BUILD_LAYERS: readonly BuildLayer[] = [
  { id: "data-model", name: "Data model", holds: "objects, fields, record types, picklists and global value sets, relationships, validation rules" },
  { id: "security", name: "Security and access", holds: "object and field access in permission sets and groups, the sharing model and sharing rules, and shared setup such as named credentials" },
  { id: "automation", name: "Automation and logic", holds: "record-triggered, scheduled and autolaunched flows, Apex classes and triggers, platform events, in their order of execution" },
  { id: "ui", name: "User interface", holds: "page layouts, Lightning record and app pages, Lightning web components, quick actions, screen flows" },
  { id: "integration", name: "Integrations", holds: "APIs, callouts, external services, middleware mappings" },
  { id: "reporting", name: "Reporting", holds: "report types, reports, dashboards, list views" },
  { id: "data-migration", name: "Data migration", holds: "data loads, cleansing, reconciliation" },
  { id: "go-live", name: "UAT and go-live", holds: "user acceptance testing, training and change management, deployment and cutover" },
];

/** The build order as one line of the backlog practices. */
export const BUILD_ORDER_PRACTICE = `- **Salesforce build order.** Build in layers, each standing on the ones before it: ${BUILD_LAYERS.map((l, i) => `${i + 1}. ${l.name} ("${l.id}": ${l.holds})`).join("; ")}. Give each story the layer it builds in. A story never comes before the stories that build what it needs: the fields before the flow that sets them, the permission set before the page that shows them. User interface, integrations and reporting can run side by side once the logic they use is built.`;
