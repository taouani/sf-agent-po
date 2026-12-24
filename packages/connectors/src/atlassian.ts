import { htmlToText } from "./files.js";
import type { NewDocument } from "@sf-agent-po/core";

export interface AtlassianConfig {
  /** e.g. https://your-company.atlassian.net */
  siteUrl: string;
  email: string;
  apiToken: string;
}

export function atlassianConfigFromEnv(env = process.env): AtlassianConfig | undefined {
  const { ATLASSIAN_SITE_URL, ATLASSIAN_EMAIL, ATLASSIAN_API_TOKEN } = env;
  if (!ATLASSIAN_SITE_URL || !ATLASSIAN_EMAIL || !ATLASSIAN_API_TOKEN) return undefined;
  return { siteUrl: ATLASSIAN_SITE_URL.replace(/\/+$/, ""), email: ATLASSIAN_EMAIL, apiToken: ATLASSIAN_API_TOKEN };
}

const JIRA_FIELDS = ["summary", "description", "status", "issuetype", "priority", "labels", "parent", "fixVersions", "components"];

export class AtlassianError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** What Jira said was wrong, one line per problem ("customfield_10100: Team is required."), when it said. */
    readonly detail?: string[],
  ) {
    super(message);
  }
}

/** The problems a Jira error body names: its error messages, and each field's message. */
export function jiraErrorDetail(body: string): string[] | undefined {
  try {
    const r = JSON.parse(body) as { errorMessages?: unknown; errors?: unknown };
    const lines = [
      ...(Array.isArray(r.errorMessages) ? r.errorMessages.filter((m): m is string => typeof m === "string") : []),
      ...(r.errors && typeof r.errors === "object" ? Object.entries(r.errors as Record<string, unknown>).filter(([, m]) => typeof m === "string").map(([f, m]) => `${f}: ${m as string}`) : []),
    ]
      .map((l) => l.replace(/\s+/g, " ").trim().slice(0, 300))
      .filter(Boolean);
    return lines.length ? lines.slice(0, 20) : undefined;
  } catch {
    return undefined;
  }
}

/** A field Jira asks for when an issue of a type is created in a project. */
export interface CreateField {
  id: string;
  name: string;
  required: boolean;
  /** Jira fills it when it is left out. */
  hasDefault: boolean;
  /** "string", "number", "option", "array of option", "user"... */
  type: string;
  /** The values Jira allows, by name, when it lists them (at most 30). */
  allowed: { id?: string; name: string }[];
  allowedCount: number;
}

export interface IssueState {
  updated: string;
  summary: string;
  parentKey?: string;
  labels: string[];
  /** Atlassian Document Format (in clear: compared in memory, never stored or returned). */
  description?: unknown;
  /** Given its field: the story points Jira holds. */
  points?: number;
}

/** A story as Jira holds it now (in clear: compared in memory, never stored or returned). */
export interface JiraStory {
  summary: string;
  /** Atlassian Document Format. */
  description?: unknown;
  /** Jira's status category (to do, in progress, done), not the status name, which a team writes. */
  status?: "new" | "indeterminate" | "done";
  updated: string;
  points?: number;
}

export interface PublishedPage {
  pageId: string;
  url: string;
  version: number;
}

/**
 * Jira and Confluence Cloud over REST with an API token. The write methods are
 * only called from publish tools, after the user approved a preview.
 */
export class AtlassianClient {
  constructor(
    private readonly config: AtlassianConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async request(path: string, init: RequestInit = {}): Promise<any> {
    const auth = Buffer.from(`${this.config.email}:${this.config.apiToken}`).toString("base64");
    const res = await this.fetchImpl(`${this.config.siteUrl}${path}`, {
      ...init,
      // A form sets its own content type, with the boundary.
      headers: { Authorization: `Basic ${auth}`, Accept: "application/json", ...(init.body instanceof FormData ? {} : { "Content-Type": "application/json" }), ...init.headers },
    });
    if (!res.ok) {
      const body = await res.text();
      throw new AtlassianError(`Atlassian request ${path} failed with ${res.status}: ${body.slice(0, 500)}`, res.status, jiraErrorDetail(body));
    }
    // Updates and links answer 204 or 201 with an empty body.
    const body = await res.text();
    return body ? JSON.parse(body) : undefined;
  }

  /**
   * One read call that needs a valid login: the current user in Jira, one space in
   * Confluence. For `doctor`; throws AtlassianError with the status when refused.
   */
  async ping(product: "jira" | "confluence"): Promise<void> {
    await this.request(product === "jira" ? "/rest/api/3/myself" : "/wiki/api/v2/spaces?limit=1");
  }

  /** Follows nextPageToken until maxResults issues are collected or Jira reports the last page. */
  async searchIssues(jql: string, maxResults = 50): Promise<NewDocument[]> {
    const docs: NewDocument[] = [];
    let nextPageToken: string | undefined;
    do {
      const r = await this.request("/rest/api/3/search/jql", {
        method: "POST",
        body: JSON.stringify({ jql, fields: JIRA_FIELDS, maxResults: Math.min(maxResults - docs.length, 100), nextPageToken }),
      });
      docs.push(...(r.issues ?? []).map((i: any) => this.issueToDocument(i)));
      nextPageToken = r.isLast ? undefined : r.nextPageToken;
    } while (nextPageToken && docs.length < maxResults);
    return docs.slice(0, maxResults);
  }

  async getIssue(key: string): Promise<NewDocument> {
    const r = await this.request(`/rest/api/3/issue/${encodeURIComponent(key)}?fields=${JIRA_FIELDS.join(",")}`);
    return this.issueToDocument(r);
  }

  async getPage(idOrUrl: string): Promise<NewDocument> {
    const id = confluencePageId(idOrUrl);
    const r = await this.request(`/wiki/api/v2/pages/${id}?body-format=storage`);
    return {
      kind: "confluence",
      title: r.title,
      source: `${this.config.siteUrl}/wiki${r._links?.webui ?? `/pages/${id}`}`,
      content: htmlToText(r.body?.storage?.value ?? ""),
      metadata: { pageId: id, spaceId: r.spaceId, version: r.version?.number },
    };
  }

  /** A project, with its standard issue types and, apart, its sub-task types (sites name them differently). */
  async getProject(projectKey: string): Promise<{ key: string; name: string; issueTypes: string[]; subtaskTypes: string[] }> {
    const r = await this.request(`/rest/api/3/project/${encodeURIComponent(projectKey)}`);
    const types = (r.issueTypes ?? []) as { name: string; subtask?: boolean }[];
    return { key: r.key, name: r.name, issueTypes: types.filter((t) => !t.subtask).map((t) => t.name), subtaskTypes: types.filter((t) => t.subtask).map((t) => t.name) };
  }

  /** Every entry of a paged createmeta listing, by id once; stops on the last page even when Jira gives no total. */
  private async pages<T extends { id?: string; fieldId?: string }>(path: string, entries: (r: any) => unknown): Promise<T[]> {
    const PAGE = 200;
    const out = new Map<string, T>();
    for (let startAt = 0; startAt < 1_000; ) {
      const r = await this.request(`${path}?maxResults=${PAGE}&startAt=${startAt}`);
      const page = (Array.isArray(entries(r)) ? entries(r) : []) as T[];
      const before = out.size;
      for (const e of page) out.set(String(e.fieldId ?? e.id ?? out.size), e);
      startAt += page.length;
      const total = typeof r.total === "number" ? r.total : undefined;
      if (!page.length || out.size === before || r.isLast === true || (total !== undefined ? startAt >= total : page.length < (r.maxResults ?? PAGE))) break;
    }
    return [...out.values()];
  }

  /** The fields Jira asks for when an issue of `issueType` is created in a project. */
  async createFields(projectKey: string, issueType: string): Promise<CreateField[]> {
    const project = encodeURIComponent(projectKey);
    const base = `/rest/api/3/issue/createmeta/${project}/issuetypes`;
    const list = await this.pages<{ id: string; name: string }>(base, (r) => r.issueTypes ?? r.createMetaIssueType ?? r.values ?? r.results);
    const type = list.find((t) => t.name === issueType);
    if (!type) throw new Error(`Project ${projectKey} has no issue type "${issueType}". Available: ${list.map((t) => t.name).join(", ")}.`);
    const fields = await this.pages<any>(`${base}/${encodeURIComponent(type.id)}`, (r) => r.fields ?? r.values ?? r.results);
    return fields.map((f) => {
      const schema = f.schema ?? {};
      const values = (Array.isArray(f.allowedValues) ? f.allowedValues : []) as any[];
      return {
        id: String(f.fieldId ?? f.key ?? ""),
        name: String(f.name ?? ""),
        required: f.required === true,
        hasDefault: f.hasDefaultValue === true,
        type: schema.type === "array" ? `array of ${schema.items ?? "value"}` : String(schema.type ?? "unknown"),
        allowed: values.slice(0, 30).map((v) => ({ ...(v.id !== undefined ? { id: String(v.id) } : {}), name: String(v.name ?? v.value ?? v.key ?? v.id ?? "") })),
        allowedCount: values.length,
      };
    });
  }

  async createIssue(fields: Record<string, unknown>): Promise<{ key: string; url: string }> {
    const r = await this.request("/rest/api/3/issue", { method: "POST", body: JSON.stringify({ fields }) });
    return { key: r.key, url: `${this.config.siteUrl}/browse/${r.key}` };
  }

  /** What an issue looks like in Jira now: used to detect edits, show what an update replaces, and keep other teams' labels. */
  async getIssueState(key: string, pointsField?: string): Promise<IssueState> {
    if (pointsField !== undefined && !/^customfield_\d+$/.test(pointsField)) throw new Error(`Not a custom field id: ${pointsField}`);
    const fields = ["updated", "summary", "parent", "labels", "description", ...(pointsField ? [pointsField] : [])].join(",");
    const r = await this.request(`/rest/api/3/issue/${encodeURIComponent(key)}?fields=${fields}`);
    const f = r.fields ?? {};
    const points = pointsField ? f[pointsField] : undefined;
    return {
      updated: String(f.updated ?? ""),
      summary: f.summary ?? "",
      parentKey: f.parent?.key,
      labels: f.labels ?? [],
      ...(f.description != null && { description: f.description }),
      ...(typeof points === "number" && { points }),
    };
  }

  /**
   * Stories as Jira holds them now, to compare with what was published, 100 per call: summary,
   * description (ADF), status category and, given its field, story points. A key Jira does not
   * return (deleted, or not visible to this login) is left out of the map.
   */
  async getStories(keys: readonly string[], pointsField?: string): Promise<Map<string, JiraStory>> {
    if (pointsField !== undefined && !/^customfield_\d+$/.test(pointsField)) throw new Error(`Not a custom field id: ${pointsField}`);
    const fields = ["summary", "description", "status", "updated", ...(pointsField ? [pointsField] : [])];
    const out = new Map<string, JiraStory>();
    for (let i = 0; i < keys.length; i += 100) {
      const r = await this.request("/rest/api/3/issue/bulkfetch", { method: "POST", body: JSON.stringify({ issueIdsOrKeys: keys.slice(i, i + 100), fields }) });
      for (const issue of r?.issues ?? []) {
        const f = issue.fields ?? {};
        const points = pointsField ? f[pointsField] : undefined;
        const category = f.status?.statusCategory?.key;
        out.set(String(issue.key), {
          summary: String(f.summary ?? ""),
          description: f.description ?? undefined,
          ...(["new", "indeterminate", "done"].includes(category) && { status: category as JiraStory["status"] }),
          updated: String(f.updated ?? ""),
          ...(typeof points === "number" && { points }),
        });
      }
    }
    return out;
  }

  async updateIssue(key: string, fields: Record<string, unknown>): Promise<{ key: string; url: string }> {
    await this.request(`/rest/api/3/issue/${encodeURIComponent(key)}`, { method: "PUT", body: JSON.stringify({ fields }) });
    return { key, url: `${this.config.siteUrl}/browse/${key}` };
  }

  /**
   * Records that `blocker` blocks `blocked`, using Jira's default "Blocks" link type.
   * In this endpoint the inward issue is the one that blocks and the outward
   * issue the one that is blocked, the reverse of what the field names suggest.
   */
  async linkBlocks(blocker: string, blocked: string): Promise<void> {
    await this.request("/rest/api/3/issueLink", {
      method: "POST",
      body: JSON.stringify({ type: { name: "Blocks" }, inwardIssue: { key: blocker }, outwardIssue: { key: blocked } }),
    });
  }

  async getSpaceId(spaceKey: string): Promise<string> {
    const r = await this.request(`/wiki/api/v2/spaces?keys=${encodeURIComponent(spaceKey)}`);
    const id = r.results?.[0]?.id;
    if (!id) throw new Error(`Confluence space "${spaceKey}" was not found or is not visible to this account.`);
    return String(id);
  }

  async getPageSummary(idOrUrl: string): Promise<{ pageId: string; title: string; spaceId: string; version: number; url: string }> {
    const id = confluencePageId(idOrUrl);
    const r = await this.request(`/wiki/api/v2/pages/${id}`);
    return { pageId: id, title: r.title, spaceId: String(r.spaceId), version: r.version?.number ?? 1, url: this.pageUrl(r, id) };
  }

  async createPage(input: { spaceId: string; parentId?: string; title: string; storage: string }): Promise<PublishedPage> {
    const r = await this.request("/wiki/api/v2/pages", {
      method: "POST",
      body: JSON.stringify({
        spaceId: input.spaceId,
        status: "current",
        title: input.title,
        ...(input.parentId ? { parentId: input.parentId } : {}),
        body: { representation: "storage", value: input.storage },
      }),
    });
    return { pageId: String(r.id), url: this.pageUrl(r, String(r.id)), version: r.version?.number ?? 1 };
  }

  /**
   * Replaces a page's title and body. `expectedVersion` is the version the user
   * saw in the preview; Confluence rejects the update with 409 if the page has
   * moved on since, so edits made in between are never silently overwritten.
   */
  async updatePage(input: { pageId: string; expectedVersion: number; title: string; storage: string; message?: string }): Promise<PublishedPage> {
    let r;
    try {
      r = await this.request(`/wiki/api/v2/pages/${input.pageId}`, {
        method: "PUT",
        body: JSON.stringify({
          id: input.pageId,
          status: "current",
          title: input.title,
          body: { representation: "storage", value: input.storage },
          version: { number: input.expectedVersion + 1, message: input.message ?? "Updated by sf-agent-po" },
        }),
      });
    } catch (err) {
      if (err instanceof AtlassianError && err.status === 409) {
        throw new Error(`The page changed in Confluence after the preview (it is no longer at version ${input.expectedVersion}). Nothing was written. Publish again to see the page as it is now.`);
      }
      throw err;
    }
    return { pageId: input.pageId, url: this.pageUrl(r, input.pageId), version: r.version?.number ?? input.expectedVersion + 1 };
  }

  /**
   * Adds a file to a page, or a new version of the page's file with that name. Returns the
   * file's version, which a macro showing it names. The page's own version does not change.
   */
  async attachFile(input: { pageId: string; name: string; mediaType: string; content: string }): Promise<{ version: number }> {
    const form = new FormData();
    form.append("file", new Blob([input.content], { type: input.mediaType }), input.name);
    form.append("minorEdit", "true");
    const r = await this.request(`/wiki/rest/api/content/${encodeURIComponent(input.pageId)}/child/attachment`, {
      method: "PUT",
      headers: { "X-Atlassian-Token": "no-check" },
      body: form,
    });
    const file = (r?.results ?? []).find((f: any) => f?.title === input.name);
    const version = Number(file?.version?.number);
    // A macro naming a wrong version would show an old diagram without a word.
    if (!Number.isInteger(version) || version < 1) throw new Error(`Confluence did not return the version of the attached file ${input.name}.`);
    return { version };
  }

  private pageUrl(page: any, id: string): string {
    return `${this.config.siteUrl}/wiki${page._links?.webui ?? `/pages/viewpage.action?pageId=${id}`}`;
  }

  private issueToDocument(issue: any): NewDocument {
    const f = issue.fields ?? {};
    const header = [
      `Type: ${f.issuetype?.name ?? "?"}`,
      `Status: ${f.status?.name ?? "?"}`,
      f.priority ? `Priority: ${f.priority.name}` : undefined,
      f.parent ? `Parent: ${f.parent.key} ${f.parent.fields?.summary ?? ""}`.trim() : undefined,
      f.labels?.length ? `Labels: ${f.labels.join(", ")}` : undefined,
      f.fixVersions?.length ? `Fix versions: ${f.fixVersions.map((v: any) => v.name).join(", ")}` : undefined,
    ].filter(Boolean);
    return {
      kind: "jira",
      title: `${issue.key} ${f.summary ?? ""}`.trim(),
      source: `${this.config.siteUrl}/browse/${issue.key}`,
      content: `${header.join("\n")}\n\n${adfToText(f.description)}`.trim(),
      metadata: { key: issue.key, type: f.issuetype?.name, status: f.status?.name },
    };
  }
}

export function confluencePageId(idOrUrl: string): string {
  if (/^\d+$/.test(idOrUrl)) return idOrUrl;
  const m = idOrUrl.match(/\/pages\/(?:edit-v2\/|edit\/)?(\d+)/) ?? idOrUrl.match(/[?&]pageId=(\d+)/);
  if (!m) {
    throw new Error(`Could not find a Confluence page id in "${idOrUrl}". Use the page id or the full page URL (short /x/ links are not supported).`);
  }
  return m[1]!;
}

/** Converts Atlassian Document Format (Jira rich text) to plain text. */
export function adfToText(node: any): string {
  if (!node) return "";
  if (typeof node === "string") return node;
  const children = (node.content ?? []).map(adfToText);
  switch (node.type) {
    case "text": {
      const href = node.marks?.find((m: any) => m.type === "link")?.attrs?.href;
      return href && href !== node.text ? `${node.text} (${href})` : (node.text ?? "");
    }
    case "hardBreak":
      return "\n";
    case "paragraph":
      return children.join("") + "\n\n";
    case "heading":
      return `${"#".repeat(node.attrs?.level ?? 1)} ${children.join("")}\n\n`;
    case "bulletList":
    case "orderedList":
      return children.join("") + "\n";
    case "listItem":
      return `- ${children.join("").trim()}\n`;
    case "taskList":
    case "decisionList":
      return children.join("") + "\n";
    case "taskItem":
      return `- [${node.attrs?.state === "DONE" ? "x" : " "}] ${children.join("").trim()}\n`;
    case "decisionItem":
      return `- Decision: ${children.join("").trim()}\n`;
    case "inlineCard":
    case "blockCard":
    case "embedCard":
      return node.attrs?.url ?? "";
    case "status":
      return `[${node.attrs?.text ?? ""}]`;
    case "date":
      return node.attrs?.timestamp ? new Date(Number(node.attrs.timestamp)).toISOString().slice(0, 10) : "";
    case "emoji":
      return node.attrs?.text ?? node.attrs?.shortName ?? "";
    case "codeBlock":
      return "```\n" + children.join("") + "\n```\n\n";
    case "tableRow":
      return `| ${children.map((c: string) => c.trim()).join(" | ")} |\n`;
    case "mention":
      return node.attrs?.text ?? "";
    default:
      return children.join("");
  }
}
