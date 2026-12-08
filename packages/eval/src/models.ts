import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";

/**
 * The model side of an evaluation run. Users bring their own model and keys, so
 * the evaluation runs the same scenarios through several providers and never
 * favours one (goal: satisfying output with any model).
 */
export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema of the arguments, as the MCP server lists it. */
  inputSchema: Record<string, unknown>;
}

export type CallTool = (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;

export interface AgentRun {
  /** The model's last text answer. */
  finalText: string;
  toolCalls: { name: string; args: Record<string, unknown>; isError: boolean }[];
  turns: number;
  /** Every input token, cached or not. */
  inputTokens: number;
  /** The input tokens read from the provider's prompt cache, which cost a tenth or so of the others. */
  cachedInputTokens?: number;
  /** The input tokens written to the cache, which Anthropic bills at 1.25 times the others. */
  cacheWriteTokens?: number;
  outputTokens: number;
  /** Why the loop ended: the model finished, hit the turn limit, or stopped for another reason. */
  stop: "done" | "max_turns" | "max_tokens" | "refusal" | "other";
}

export interface Model {
  /** "provider:model", e.g. "anthropic:claude-opus-5-5". */
  readonly id: string;
  /** Runs an agent loop: the prompt as the user turn, the tools on offer, until the model stops calling tools. */
  runAgent(prompt: string, tools: ToolSpec[], callTool: CallTool, opts?: { maxTurns?: number }): Promise<AgentRun>;
  /** One answer without tools, for the judge. */
  complete(system: string, prompt: string): Promise<string>;
}

const OPENROUTER_URL = "https://openrouter.ai/api/v1";

export const PROVIDERS = {
  anthropic: { env: "ANTHROPIC_API_KEY" },
  openai: { env: "OPENAI_API_KEY" },
  xai: { env: "XAI_API_KEY", baseURL: "https://api.x.ai/v1" },
  /** One key for many vendors' models, named as OpenRouter lists them: "openrouter:anthropic/claude-opus-5.5". */
  openrouter: { env: "OPENROUTER_API_KEY", baseURL: OPENROUTER_URL },
  /**
   * Any OpenAI-compatible endpoint: a LiteLLM proxy (your own keys behind it), vLLM, Ollama or
   * llama.cpp. The model is named as the endpoint lists it: "compatible:claude-opus-5-5".
   * The address comes from OPENAI_COMPATIBLE_BASE_URL; the key is optional (a local server needs none).
   */
  compatible: { env: "OPENAI_COMPATIBLE_API_KEY", urlEnv: "OPENAI_COMPATIBLE_BASE_URL", maxTokensEnv: "OPENAI_COMPATIBLE_MAX_TOKENS", streamEnv: "OPENAI_COMPATIBLE_STREAM" },
} as const;

export type Provider = keyof typeof PROVIDERS;

/** Reasoning efforts an Anthropic model takes, named after @ in its spec: "anthropic:claude-opus-5-5@low". */
export const ANTHROPIC_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type AnthropicEffort = (typeof ANTHROPIC_EFFORTS)[number];

/** A guided run submits each step and may be sent back, so it takes many turns. */
const DEFAULT_MAX_TURNS = 80;
const MAX_TOKENS = 32_000;
/**
 * Anthropic's current models always think, and thinking counts toward max_tokens: at a high effort a
 * turn can think for tens of thousands of tokens before it writes a step's answer. 64,000 leaves room
 * (only the tokens generated are billed; requests stream, so a long answer does not time out).
 */
const ANTHROPIC_MAX_TOKENS = 64_000;

/** Builds a model from "provider:model". Keys come from the provider's usual environment variable. */
export function createModel(spec: string, env: NodeJS.ProcessEnv = process.env, fetchImpl?: typeof fetch): Model {
  const i = spec.indexOf(":");
  const provider = spec.slice(0, i) as Provider;
  const model = spec.slice(i + 1);
  if (i < 1 || !model || !(provider in PROVIDERS)) {
    throw new Error(`Invalid model "${spec}". Use provider:model, with provider one of ${Object.keys(PROVIDERS).join(", ")}.`);
  }
  const p = PROVIDERS[provider];
  const apiKey = env[p.env];
  if (provider === "compatible") return compatibleModel(spec, model, env, fetchImpl);
  if (!apiKey) throw new Error(`${spec} needs the ${p.env} environment variable.`);
  if (provider === "anthropic") {
    // "anthropic:claude-opus-5-5@high": the part after @ is the reasoning effort, sent as output_config.effort.
    const at = model.lastIndexOf("@");
    const effort = at < 0 ? undefined : model.slice(at + 1);
    if (effort !== undefined && !(ANTHROPIC_EFFORTS as readonly string[]).includes(effort)) {
      throw new Error(`Invalid effort "${effort}" in "${spec}". Use one of ${ANTHROPIC_EFFORTS.join(", ")}.`);
    }
    const name = at < 0 ? model : model.slice(0, at);
    if (!name) throw new Error(`Invalid model "${spec}". Use provider:model, with provider one of ${Object.keys(PROVIDERS).join(", ")}.`);
    return new AnthropicModel(spec, name, new Anthropic({ apiKey, fetch: fetchImpl, maxRetries: 6 }), effort as AnthropicEffort | undefined);
  }
  return new OpenAICompatibleModel(
    spec,
    model,
    new OpenAI({
      apiKey,
      fetch: fetchImpl,
      // The SDK reads OPENAI_ORG_ID and OPENAI_PROJECT_ID itself: they are OpenAI's, not another vendor's.
      ...("baseURL" in p ? { baseURL: p.baseURL, organization: null, project: null } : {}),
    }),
    // OpenRouter passes max_tokens on to every vendor (max_completion_tokens is OpenAI's own
    // name), and streams, so that a long answer from any vendor stays under HTTP timeouts.
    provider === "openrouter" ? { maxTokensParam: "max_tokens", stream: true, autoCache: /^~?anthropic\//.test(model) } : {},
  );
}

/**
 * A model behind an OpenAI-compatible endpoint. It streams (long answers stay under HTTP
 * timeouts) and sends max_tokens, the name LiteLLM and local servers all take. A local model
 * with a short context may refuse 32,000 output tokens: OPENAI_COMPATIBLE_MAX_TOKENS lowers it.
 * Some local servers stream chunks the SDK cannot put together (no finish reason, tool calls
 * without an index): OPENAI_COMPATIBLE_STREAM=0 asks for whole answers instead.
 */
function compatibleModel(spec: string, model: string, env: NodeJS.ProcessEnv, fetchImpl?: typeof fetch): Model {
  const p = PROVIDERS.compatible;
  const address = env[p.urlEnv]?.trim();
  if (!address) throw new Error(`${spec} needs the ${p.urlEnv} environment variable, for example http://localhost:4000 for a LiteLLM proxy.`);
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    // The address is not repeated: it may hold something private.
    throw new Error(`${p.urlEnv} is not a web address.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`${p.urlEnv} must start with http:// or https://.`);
  if (url.username || url.password) throw new Error(`${p.urlEnv} must not hold a user name or password: put the key in ${p.env}.`);
  // The SDK adds /chat/completions after the address, so a fragment would hide it from the request.
  if (url.hash) throw new Error(`${p.urlEnv} must not end with a # part.`);
  const limit = env[p.maxTokensEnv]?.trim();
  if (limit && !(/^\d+$/.test(limit) && Number(limit) > 0 && Number(limit) <= 1_000_000)) throw new Error(`${p.maxTokensEnv} must be a whole number from 1 to 1000000.`);
  const maxTokens = limit ? Number(limit) : MAX_TOKENS;
  const stream = env[p.streamEnv]?.trim();
  if (stream && stream !== "0" && stream !== "1") throw new Error(`${p.streamEnv} must be 0 or 1.`);
  return new OpenAICompatibleModel(
    spec,
    model,
    // The SDK needs a key; a server that asks for none ignores this one.
    // OpenAI's own organization and project ids, which the SDK would read from the environment, stay out.
    new OpenAI({ apiKey: env[p.env] || "none", baseURL: url.href.replace(/\/+$/, ""), organization: null, project: null, fetch: fetchImpl }),
    { maxTokensParam: "max_tokens", stream: stream !== "0", maxTokens },
  );
}

/** OpenRouter's routing suffixes, which its model list does not show: "anthropic/x:nitro". */
const OPENROUTER_VARIANTS = /:(?:nitro|floor|online|exacto|thinking|extended|beta)$/;

/**
 * Checks that every OpenRouter model asked for is one OpenRouter lists (its list needs no key),
 * so that a misspelt id fails at once, with the ids of the same vendor to choose from.
 */
export async function checkOpenRouterModels(
  specs: readonly string[],
  fetchImpl: typeof fetch = fetch,
  warn: (message: string) => void = (m) => console.warn(m),
): Promise<void> {
  const wanted = specs.filter((s) => s.startsWith("openrouter:")).map((s) => s.slice("openrouter:".length));
  if (!wanted.length) return;
  let models: { id: string; created: number }[];
  try {
    const response = await fetchImpl(`${OPENROUTER_URL}/models`, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = ((await response.json()) as { data?: { id?: unknown; created?: unknown }[] }).data;
    if (!Array.isArray(data)) throw new Error("no model list in the answer");
    models = data.flatMap((m) => (typeof m.id === "string" ? [{ id: m.id, created: typeof m.created === "number" ? m.created : 0 }] : []));
  } catch (err) {
    // The check only saves a wasted run: without it, a wrong id fails at its first call.
    warn(`OpenRouter's model list could not be read (${(err as Error).message}), so the model ids are not checked.`);
    return;
  }
  const listed = new Set(models.map((m) => m.id));
  const unknown = wanted.filter((w) => !listed.has(w) && !listed.has(w.replace(OPENROUTER_VARIANTS, "")));
  if (!unknown.length) return;
  const lines = unknown.map((u) => {
    const vendor = u.split("/")[0]!;
    const near = models
      .filter((m) => m.id.startsWith(`${vendor}/`))
      .sort((a, b) => b.created - a.created)
      .slice(0, 15)
      .map((m) => m.id);
    return `"${u}" is not a model OpenRouter lists.${near.length ? ` Its newest ${vendor} models: ${near.join(", ")}.` : ""}`;
  });
  throw new Error(lines.join("\n"));
}

export class AnthropicModel implements Model {
  constructor(
    readonly id: string,
    private readonly model: string,
    private readonly client: Anthropic,
    /** Sent as output_config.effort when set; otherwise the model's own default applies. */
    private readonly effort?: AnthropicEffort,
  ) {}

  private get effortParam(): { output_config?: { effort: AnthropicEffort } } {
    return this.effort ? { output_config: { effort: this.effort } } : {};
  }

  async runAgent(prompt: string, specs: ToolSpec[], callTool: CallTool, opts: { maxTurns?: number } = {}): Promise<AgentRun> {
    const tools: Anthropic.Tool[] = specs.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: { ...t.inputSchema, type: "object" } as Anthropic.Tool.InputSchema,
    }));
    const messages: Anthropic.MessageParam[] = [{ role: "user", content: prompt }];
    const run: AgentRun = { finalText: "", toolCalls: [], turns: 0, inputTokens: 0, outputTokens: 0, stop: "max_turns" };
    while (run.turns < (opts.maxTurns ?? DEFAULT_MAX_TURNS)) {
      run.turns++;
      // Streaming keeps long answers (a full design) under HTTP timeouts. The cache marker moves
      // to the end of the conversation at each turn, so each turn reads the turns before it.
      const response = await this.client.messages
        .stream({ model: this.model, max_tokens: ANTHROPIC_MAX_TOKENS, tools, messages, cache_control: { type: "ephemeral" }, ...this.effortParam })
        .finalMessage();
      const read = response.usage.cache_read_input_tokens ?? 0;
      const written = response.usage.cache_creation_input_tokens ?? 0;
      run.inputTokens += response.usage.input_tokens + read + written;
      run.cachedInputTokens = (run.cachedInputTokens ?? 0) + read;
      run.cacheWriteTokens = (run.cacheWriteTokens ?? 0) + written;
      run.outputTokens += response.usage.output_tokens;
      const text = response.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim();
      if (text) run.finalText = text;
      messages.push({ role: "assistant", content: response.content });
      if (response.stop_reason === "pause_turn") continue;
      if (response.stop_reason !== "tool_use") {
        run.stop = response.stop_reason === "end_turn" ? "done" : response.stop_reason === "max_tokens" ? "max_tokens" : response.stop_reason === "refusal" ? "refusal" : "other";
        return run;
      }
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const block of response.content) {
        if (block.type !== "tool_use") continue;
        const args = (block.input ?? {}) as Record<string, unknown>;
        const r = await callTool(block.name, args);
        run.toolCalls.push({ name: block.name, args, isError: r.isError });
        results.push({ type: "tool_result", tool_use_id: block.id, content: r.text, is_error: r.isError });
      }
      messages.push({ role: "user", content: results });
    }
    return run;
  }

  async complete(system: string, prompt: string): Promise<string> {
    const response = await this.client.messages.stream({ model: this.model, max_tokens: ANTHROPIC_MAX_TOKENS, system, messages: [{ role: "user", content: prompt }], ...this.effortParam }).finalMessage();
    // A cut-off or refused answer is the judge's failure, not the model's under test: say so.
    if (response.stop_reason === "max_tokens") throw new Error(`${this.id} stopped at its ${ANTHROPIC_MAX_TOKENS}-token limit before finishing its answer.`);
    if (response.stop_reason === "refusal") throw new Error(`${this.id} declined to answer (refusal${response.stop_details?.category ? `: ${response.stop_details.category}` : ""}).`);
    return response.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
  }
}

/** OpenAI and providers with an OpenAI-compatible API (xAI, OpenRouter, a LiteLLM proxy, a local server). */
export class OpenAICompatibleModel implements Model {
  constructor(
    readonly id: string,
    private readonly model: string,
    private readonly client: OpenAI,
    /**
     * `autoCache`: Anthropic's models through OpenRouter cache only when asked; OpenRouter's
     * top-level cache_control moves the breakpoint to the end of the conversation at each turn.
     * The other vendors cache on their own.
     */
    private readonly options: { maxTokensParam?: "max_tokens" | "max_completion_tokens"; stream?: boolean; autoCache?: boolean; maxTokens?: number } = {},
  ) {}

  /** One completion: streamed and put together when the provider streams, else in one answer. */
  private async chat(body: Pick<OpenAI.Chat.ChatCompletionCreateParamsNonStreaming, "model" | "messages" | "tools">): Promise<OpenAI.Chat.ChatCompletion> {
    const limit = {
      [this.options.maxTokensParam ?? "max_completion_tokens"]: this.options.maxTokens ?? MAX_TOKENS,
      // OpenRouter's own field, passed through as it is.
      ...(this.options.autoCache ? { cache_control: { type: "ephemeral" } } : {}),
    };
    if (!this.options.stream) return this.client.chat.completions.create({ ...body, ...limit });
    const done = await this.client.chat.completions.stream({ ...body, ...limit, stream_options: { include_usage: true } }).finalChatCompletion();
    // The helper adds fields of its own to the message, which is sent back in the next turn.
    return { ...done, choices: done.choices.map(({ message: { parsed: _parsed, ...message }, ...c }) => ({ ...c, message })) } as OpenAI.Chat.ChatCompletion;
  }

  async runAgent(prompt: string, specs: ToolSpec[], callTool: CallTool, opts: { maxTurns?: number } = {}): Promise<AgentRun> {
    const tools: OpenAI.Chat.ChatCompletionTool[] = specs.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: { ...t.inputSchema, type: "object" } },
    }));
    const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [{ role: "user", content: prompt }];
    const run: AgentRun = { finalText: "", toolCalls: [], turns: 0, inputTokens: 0, outputTokens: 0, stop: "max_turns" };
    while (run.turns < (opts.maxTurns ?? DEFAULT_MAX_TURNS)) {
      run.turns++;
      const response = await this.chat({ model: this.model, tools, messages });
      run.inputTokens += response.usage?.prompt_tokens ?? 0;
      const details = response.usage?.prompt_tokens_details as { cached_tokens?: number; cache_write_tokens?: number } | undefined;
      if (details?.cached_tokens !== undefined) run.cachedInputTokens = (run.cachedInputTokens ?? 0) + details.cached_tokens;
      if (details?.cache_write_tokens !== undefined) run.cacheWriteTokens = (run.cacheWriteTokens ?? 0) + details.cache_write_tokens;
      run.outputTokens += response.usage?.completion_tokens ?? 0;
      const choice = response.choices[0];
      if (!choice) {
        run.stop = "other";
        return run;
      }
      const message = choice.message;
      if (message.content?.trim()) run.finalText = message.content.trim();
      messages.push(message);
      const calls = (message.tool_calls ?? []).filter((c) => c.type === "function");
      if (!calls.length) {
        run.stop = choice.finish_reason === "stop" ? "done" : choice.finish_reason === "length" ? "max_tokens" : choice.finish_reason === "content_filter" ? "refusal" : "other";
        return run;
      }
      for (const call of calls) {
        let args: Record<string, unknown> | undefined;
        try {
          args = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
        } catch (err) {
          args = undefined;
          messages.push({ role: "tool", tool_call_id: call.id, content: `Invalid JSON in the tool arguments: ${(err as Error).message}` });
          run.toolCalls.push({ name: call.function.name, args: {}, isError: true });
          continue;
        }
        const result = await callTool(call.function.name, args);
        run.toolCalls.push({ name: call.function.name, args, isError: result.isError });
        messages.push({ role: "tool", tool_call_id: call.id, content: result.text });
      }
    }
    return run;
  }

  async complete(system: string, prompt: string): Promise<string> {
    const response = await this.chat({
      model: this.model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: prompt },
      ],
    });
    return response.choices[0]?.message.content ?? "";
  }
}
