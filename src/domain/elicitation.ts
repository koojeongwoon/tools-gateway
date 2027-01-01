import { isIP } from "node:net";
import type { ElicitRequest, ElicitResult, InputRequiredResult } from "@modelcontextprotocol/server";
import { z } from "zod";

export type InputMode = "form" | "url";
export interface InputPolicy {
  form: boolean;
  domains: string[];
}
export interface ClientModes { form: boolean; url: boolean }
export interface InputRound {
  modes: ClientModes;
  state?: string | undefined;
  answers?: Record<string, ElicitResult> | undefined;
}
export interface ClientInput {
  modes: ClientModes;
  state?: string | undefined;
  answers?: Record<string, unknown> | undefined;
}
export type Interactive<T> = T | InputRequiredResult;
export type InputMethod = "tools/call" | "resources/read" | "prompts/get";
export interface InputTarget {
  id: string;
  prefix: string;
  method: InputMethod;
  name: string;
  args: Record<string, unknown>;
  destination?: string | undefined;
}

export class InputRejected extends Error {
  readonly statusCode = 403;
  constructor() { super("MCP input is not permitted, invalid or expired. Start a new request."); }
}

export function requireInput(ok: unknown): asserts ok {
  if (!ok) throw new InputRejected();
}

export const ticketPattern = /^[A-Za-z0-9_-]{43}$/;

// Reject oversized wire objects before allocating a second copy of the entire
// JSON body or passing a huge/deep object to the SDK's schema validation.
export function fitsInputBudget(value: unknown): boolean {
  let remaining = 16 * 1024;
  const text = (s: string) => s.length <= remaining && (remaining -= Buffer.byteLength(JSON.stringify(s))) >= 0;
  const visit = (item: unknown, depth: number): boolean => {
    if (depth > 16 || remaining <= 0) return false;
    if (typeof item === "string") return text(item);
    if (item === null || typeof item === "boolean" || typeof item === "number") {
      return (remaining -= JSON.stringify(item).length) >= 0;
    }
    if (typeof item !== "object") return false;
    remaining -= 2;
    let first = true;
    const array = Array.isArray(item);
    for (const key in item) {
      if (!Object.hasOwn(item, key)) continue;
      if (!first) remaining--;
      first = false;
      if (!array && (!text(key) || --remaining < 0)) return false;
      if (!visit((item as Record<string, unknown>)[key], depth + 1)) return false;
    }
    return remaining >= 0;
  };
  return visit(value, 0);
}

export function canonicalDomain(value: string) {
  const host = value.trim().toLowerCase();
  requireInput(host.length <= 253 && !isIP(host) && host.includes(".")
    && host.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
    && !/(?:^|\.)(?:localhost|local|internal|test|invalid|example|onion|\d+)$/.test(host)
    && URL.canParse("https://" + host) && new URL("https://" + host).hostname === host);
  return host;
}

export function normalizePolicy(input: InputPolicy): InputPolicy {
  requireInput(typeof input.form === "boolean" && Array.isArray(input.domains) && input.domains.length <= 16);
  return { form: input.form, domains: [...new Set(input.domains.map(canonicalDomain))].sort() };
}

export function approvedUrl(raw: string, hosts: string[]) {
  requireInput(raw.length <= 2048 && /^https:\/\/[a-z0-9.-]+(?::443)?(?:[/?]|$)/i.test(raw)
    && !/[\s\\#\u0000-\u001f\u007f]/.test(raw) && URL.canParse(raw));
  const url = new URL(raw);
  requireInput(!url.port && !url.username && !url.password && hosts.includes(canonicalDomain(url.hostname)));
  return url;
}

// Deliberately bounded, primitive-only MCP forms. No remote schema references,
// regular expressions, scriptable formats, nested objects, or hidden fields.
const plain = (max: number) => z.string().min(1).max(max).regex(/^[^\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]+$/);
const fieldId = plain(96).refine(s => s === s.trim() && !/[\r\n\t]/.test(s) && !["__proto__", "constructor", "prototype"].includes(s));
const forbidden = /(?:password|passcode|passwd|secret|api[\s_-]?key|access[\s_-]?token|refresh[\s_-]?token|private[\s_-]?key|credential|card[\s_-]?(?:number|cvv)|security[\s_-]?code|비밀\s*번호|비번|인증\s*(?:번호|코드)|개인\s*키|비밀\s*키|액세스\s*토큰|카드\s*번호)/i;
const labels = { title: plain(160).optional(), description: plain(512).optional() };
const options = z.array(plain(256)).min(1).max(48);
const choices = z.array(z.object({ const: plain(256), title: plain(160) }).strict()).min(1).max(48);
const length = z.number().int().min(0).max(4096);
const property = z.discriminatedUnion("type", [
  z.object({ ...labels, type: z.literal("boolean"), default: z.boolean().optional() }).strict(),
  z.object({ ...labels, type: z.enum(["integer", "number"]), minimum: z.number().optional(),
    maximum: z.number().optional(), default: z.number().optional() }).strict(),
  z.object({ ...labels, type: z.literal("string"), minLength: length.optional(), maxLength: length.optional(),
    format: z.enum(["email", "uri", "date", "date-time"]).optional(), default: z.string().max(4096).optional(),
    enum: options.optional(), enumNames: options.optional(), oneOf: choices.optional() }).strict(),
  z.object({ ...labels, type: z.literal("array"), items: z.union([
    z.object({ type: z.literal("string"), enum: options }).strict(), z.object({ anyOf: choices }).strict(),
  ]), minItems: length.optional(), maxItems: length.optional(), default: options.optional() }).strict(),
]);
const schema = z.object({
  type: z.literal("object"), properties: z.record(fieldId, property), required: z.array(fieldId).max(24).optional(),
  $schema: z.literal("https://json-schema.org/draft/2020-12/schema").optional(),
  additionalProperties: z.literal(false).optional(),
}).strict();
type Field = z.infer<typeof property>;
type Form = z.infer<typeof schema>;
const elicitation = z.object({ method: z.literal("elicitation/create"), params: z.union([
  z.object({ mode: z.literal("form").optional(), message: plain(2400), requestedSchema: schema }).strict(),
  z.object({ mode: z.literal("url"), message: plain(1200), url: z.string().max(2048), elicitationId: plain(128) }).strict(),
]) }).strict();

export interface PromptRule { mode: InputMode; schema?: Form }
export interface Continuation {
  rules: Record<string, PromptRule>;
  upstream?: string | undefined;
  round: number;
  expires: number;
}

function validValue(field: Field, value: unknown): boolean {
  if (field.type === "boolean") return typeof value === "boolean";
  if (field.type === "array") {
    const items = field.items;
    const valid = "enum" in items ? items.enum : items.anyOf.map(option => option.const);
    return Array.isArray(value) && value.length >= (field.minItems ?? 0) && value.length <= Math.min(48, field.maxItems ?? 48)
      && new Set(value).size === value.length && value.every(v => typeof v === "string" && valid.includes(v));
  }
  if (field.type === "string") {
    if (typeof value !== "string" || value.length > 8192) return false;
    const size = [...value].length;
    if (size < (field.minLength ?? 0) || size > (field.maxLength ?? 4096)
        || (field.enum && !field.enum.includes(value)) || (field.oneOf && !field.oneOf.some(o => o.const === value))) return false;
    switch (field.format) {
      case "date": return z.iso.date().safeParse(value).success;
      case "date-time": return z.iso.datetime({ offset: true }).safeParse(value).success;
      case "email": return z.email().safeParse(value).success;
      case "uri": return URL.canParse(value);
      default: return true;
    }
  }
  return typeof value === "number" && Number.isFinite(value) && (field.type !== "integer" || Number.isSafeInteger(value))
    && value >= (field.minimum ?? -Infinity) && value <= (field.maximum ?? Infinity);
}

function checkedForm(form: Form) {
  const fields = Object.entries(form.properties);
  requireInput(fields.length <= 24 && form.required?.every(key => Object.hasOwn(form.properties, key)) !== false
    && (!form.required || new Set(form.required).size === form.required.length));
  for (const [key, field] of fields) {
    requireInput(!forbidden.test([key, field.title, field.description].join(" ").normalize("NFKC"))
      && (field.default === undefined || validValue(field, field.default)));
    if (field.type === "string") {
      requireInput(!(field.enum && field.oneOf) && (field.minLength ?? 0) <= (field.maxLength ?? 4096)
        && (!field.enumNames || field.enumNames.length === field.enum?.length));
      const values = field.enum ?? field.oneOf?.map(item => item.const);
      if (values) requireInput(new Set(values).size === values.length);
    } else if (field.type === "array") {
      const values = "enum" in field.items ? field.items.enum : field.items.anyOf.map(item => item.const);
      requireInput(new Set(values).size === values.length && (field.minItems ?? 0) <= Math.min(values.length, field.maxItems ?? 48));
    } else if (field.type !== "boolean") {
      requireInput((field.minimum ?? -Infinity) <= (field.maximum ?? Infinity));
    }
  }
  return form;
}

export function prepareQuestions(result: InputRequiredResult, modes: ClientModes, policy: InputPolicy, source: string) {
  requireInput(fitsInputBudget(result) && (result.requestState === undefined ||
    typeof result.requestState === "string" && Buffer.byteLength(result.requestState) <= 4096));
  const records = Object.entries(result.inputRequests ?? {});
  requireInput(records.length > 0 && records.length <= 4);
  const requests: Record<string, ElicitRequest> = Object.create(null);
  const rules: Record<string, PromptRule> = Object.create(null);
  for (const [id, input] of records) {
    const parsed = elicitation.safeParse(input);
    requireInput(fieldId.safeParse(id).success && parsed.success);
    const { params } = parsed.data;
    if (params.mode === "url") {
      requireInput(modes.url);
      const url = approvedUrl(params.url, policy.domains);
      requests[id] = { method: "elicitation/create", params: {
        ...params, message: "[" + source + " · " + url.hostname + "] " + params.message,
      } };
      rules[id] = { mode: "url" };
    } else {
      requireInput(modes.form && policy.form);
      const form = checkedForm(params.requestedSchema);
      // A boolean-only preview can mention API keys (e.g. a journal entry
      // about key rotation) without providing a way to submit a credential.
      const confirmationOnly = Object.values(form.properties).every(field => field.type === "boolean");
      requireInput(confirmationOnly || !forbidden.test(params.message.normalize("NFKC")));
      requests[id] = { method: "elicitation/create", params: {
        mode: "form", message: "[" + source + "] " + params.message, requestedSchema: form,
      } } as ElicitRequest;
      rules[id] = { mode: "form", schema: form };
    }
  }
  return { requests, rules };
}

export function validateAnswers(rules: Continuation["rules"], input: Record<string, unknown>, modes: ClientModes) {
  requireInput(fitsInputBudget(input) && Object.keys(rules).length === Object.keys(input).length);
  const answers: Record<string, ElicitResult> = Object.create(null);
  for (const [id, rule] of Object.entries(rules)) {
    requireInput(Object.hasOwn(input, id) && modes[rule.mode]);
    const parsed = z.object({ action: z.enum(["accept", "cancel", "decline"]), content: z.record(
      fieldId, z.union([z.boolean(), z.number(), z.string().max(8192), z.array(z.string().max(256)).max(48)]),
    ).optional() }).strict().safeParse(input[id]);
    requireInput(parsed.success);
    const { action, content } = parsed.data;
    if (action === "accept" && rule.schema) {
      const form = rule.schema;
      const values = content ?? {};
      requireInput((form.required ?? []).every(key => Object.hasOwn(values, key))
        && Object.entries(values).every(([key, value]) =>
          Object.hasOwn(form.properties, key) && validValue(form.properties[key]!, value)));
      answers[id] = { action, content: values };
    } else {
      requireInput(content === undefined);
      answers[id] = { action };
    }
  }
  return answers;
}
