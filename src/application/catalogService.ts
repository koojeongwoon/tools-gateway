import type { GetPromptResult, Prompt, ReadResourceResult, Resource } from "@modelcontextprotocol/client";
import type { Binding, Catalog } from "../domain/catalog.js";
import type { ToolInvocationContext } from "../domain/toolInvocationContext.js";
import type { CatalogSource, Exchange } from "../domain/upstreamConnection.js";
import { base64Size } from "../policy/attachmentEncoding.js";
import { OutboundSecretLeakGuard } from "../policy/outboundSecretLeakGuard.js";
import { ToolArgumentSanitizer } from "../policy/toolArgumentSanitizer.js";
import { sanitizeToolResult } from "../policy/toolOutputSanitizer.js";

interface CatalogDirectory {
  source(id: string, prefix: string): CatalogSource | undefined;
}

const input = new ToolArgumentSanitizer({ strict: true });
const secrets = new OutboundSecretLeakGuard();
const clean = (s: string): string => sanitizeToolResult(s);

function describe(item: Prompt | Resource) {
  return {
    ...(item.title && { title: clean(item.title.slice(0, 256)) }),
    ...(item.description && { description: clean(item.description.slice(0, 4096)) }),
  };
}

/** A request-local view. Reads, prompt arguments and generated content never enter the discovery cache. */
export class CatalogListing {
  constructor(
    protected readonly directory: CatalogDirectory,
    readonly visible: Catalog,
  ) {}

  private async listed<T>(bindings: Binding[], load: (source: CatalogSource) => Promise<T[]>, key: (item: T) => string) {
    const indices = new Map<string, Map<string, T>>();
    const matches: Array<{ binding: Binding; item: T }> = [];
    for (const binding of bindings) {
      let index = indices.get(binding.id);
      if (!index) {
        const source = this.directory.source(binding.id, binding.prefix);
        if (!source) continue;
        index = new Map((await load(source)).map(item => [key(item), item]));
        indices.set(binding.id, index);
      }
      const item = index.get(binding.target);
      if (item) matches.push({ binding, item });
    }
    return matches;
  }

  async resources(ctx: Exchange): Promise<Resource[]> {
    const rows = await this.listed(this.visible.resources, source => source.listResources(ctx), item => item.uri);
    return rows.map(({ binding, item }) => ({
      ...describe(item), uri: binding.exposed, name: clean(item.name.slice(0, 256)),
      ...(item.mimeType && { mimeType: item.mimeType }), ...(item.size !== undefined && { size: item.size }),
    }));
  }

  async prompts(ctx: Exchange): Promise<Prompt[]> {
    const rows = await this.listed(this.visible.prompts, source => source.listPrompts(ctx), item => item.name);
    return rows.map(({ binding, item }) => ({
      ...describe(item), name: binding.exposed,
      ...(item.arguments && { arguments: item.arguments.map(arg => ({
        name: arg.name, required: arg.required, ...describe(arg),
      })) }),
    }));
  }
}

export class CatalogService extends CatalogListing {
  constructor(
    directory: CatalogDirectory,
    visible: Catalog,
    private readonly audit: ToolInvocationContext,
    private readonly recheck: (grant: string) => Promise<void>,
  ) {
    super(directory, visible);
  }

  async read(uri: string, ctx: Exchange): Promise<ReadResourceResult> {
    const binding = this.visible.resources.find(entry => entry.exposed === uri);
    if (!binding) throw new Error("Unknown resource");
    return this.audit.invoke(binding.grant, {}, async () => {
      const source = this.resolve(binding);
      await this.recheck(binding.grant);
      const result = await source.readResource(binding.target, ctx);
      const budget = new ContentBudget();
      return { contents: result.contents.map(item => {
        if (item.uri !== binding.target) throw new Error("Unexpected resource URI");
        const common = { uri, ...(item.mimeType && { mimeType: item.mimeType }) };
        return "text" in item ? { ...common, text: budget.text(item.text) }
          : { ...common, blob: budget.binary(item.blob) };
      }) };
    });
  }

  async prompt(name: string, args: Record<string, string>, ctx: Exchange): Promise<GetPromptResult> {
    const binding = this.visible.prompts.find(entry => entry.exposed === name);
    if (!binding) throw new Error("Unknown prompt");
    return this.audit.invoke(binding.grant, { argumentCount: Object.keys(args).length }, async () => {
      input.validate(args);
      secrets.validate(args);
      const source = this.resolve(binding);
      await this.recheck(binding.grant);
      const result = await source.getPrompt(binding.target, args, ctx);
      const budget = new ContentBudget();
      return {
        ...(result.description && { description: clean(result.description.slice(0, 4096)) }),
        messages: result.messages.map(({ role, content }) => {
          if (content.type === "text") return { role, content: { type: content.type, text: budget.text(content.text) } };
          if (content.type === "image" || content.type === "audio") {
            return { role, content: { type: content.type, data: budget.binary(content.data), mimeType: content.mimeType } };
          }
          // A prompt grant must not implicitly grant an embedded resource or link.
          throw new Error("Unexpected prompt content");
        }),
      };
    });
  }

  private resolve(binding: Binding) {
    const source = this.directory.source(binding.id, binding.prefix);
    if (!source) throw new Error("Missing catalog source");
    return source;
  }
}

class ContentBudget {
  private remaining = 2 * 1024 * 1024;
  private check(value: string) {
    this.remaining -= Buffer.byteLength(value);
    if (this.remaining < 0) throw new Error("Catalog content exceeds limit");
  }
  text(value: string) {
    this.check(value);
    return clean(value);
  }
  binary(value: unknown) {
    if (typeof value !== "string") throw new Error("Missing binary content");
    this.check(value);
    if (base64Size(value) === undefined) throw new Error("Invalid binary content");
    return value;
  }
}
