import type { InputRequiredResult } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { approvedUrl, canonicalDomain, fitsInputBudget, InputRejected, normalizePolicy,
  prepareQuestions, validateAnswers } from "../src/domain/elicitation.js";

const modes = { form: true, url: true };
const policy = { form: true, domains: ["auth.example.org"] };
function request(params: object, method = "elicitation/create") {
  return { resultType: "input_required", inputRequests: { check: { method, params } } } as InputRequiredResult;
}
const form = (properties: object, required = Object.keys(properties)) => ({
  mode: "form", message: "Choices", requestedSchema: { type: "object", properties, required },
});
const prepare = (params: object) => prepareQuestions(request(params), modes, policy, "docs");

describe("MCP input validation", () => {
  it("matches only explicit, canonical HTTPS hosts and neither suffixes nor confusable authorities", () => {
    expect(normalizePolicy({ form: false, domains: [" Auth.EXAMPLE.ORG ", "auth.example.org"] }))
      .toEqual({ form: false, domains: policy.domains });
    expect(approvedUrl("https://AUTH.example.org:443/go?code=xyz", policy.domains).hostname).toBe("auth.example.org");
    for (const host of ["localhost", "a.localhost", "a.internal", "*.example.org", "a.local", "a.exa mple.org",
      "127.0.0.1", "0x7f.0.0.1", "127.1", "2130706433", "[::1]", "auth.example.org.", "x.example.org:443", "https://auth.example.org"]) {
      expect(() => canonicalDomain(host), host).toThrow(InputRejected);
    }
    for (const link of ["https://auth.example.org@elsewhere.org", "http://auth.example.org", "https://auth.example.org:8443",
      "https://x.auth.example.org", "https://auth.example.org.evil.net", "https://auth.example.org\\@elsewhere.org/join",
      "https://auth.example.org/#key", "https://auth.example.org\n", "https://other@auth.example.org"]) {
      expect(() => approvedUrl(link, policy.domains), link).toThrow(InputRejected);
    }
    expect(() => normalizePolicy({ ...policy, domains: Array(17).fill(policy.domains[0]) })).toThrow(InputRejected);
  });

  it("rejects sampling, remote references, hidden identifiers, credential requests and impossible defaults", () => {
    expect(() => prepareQuestions(request({}, "sampling/createMessage"), modes, policy, "docs")).toThrow(InputRejected);
    for (const params of [
      form({ secret: { type: "string" } }), form({ "인증 코드": { type: "integer" } }),
      form({ value: { type: "string", title: "API_KEY" } }), form({ value: { type: "string", format: "password" } }),
      { ...form({ input: { type: "string" } }), message: "Please enter your password" }, form({ a: { type: "object" } }),
      form({ x: { type: "string", $ref: "https://example.org" } }), form({ x: { type: "string", pattern: "(.*)" } }),
      form({ x: { type: "number", minimum: 3, default: 1 } }), form({ x: { type: "integer", minimum: 3, maximum: 1 } }),
      form({ x: { type: "string", enum: ["a", "a"] } }), form({ x: { type: "string", minLength: 5, maxLength: 1 } }),
      form({ constructor: { type: "boolean" } }), form({ "hidden\nfield": { type: "boolean" } }),
      form({ x: { type: "boolean" } }, ["other"]), form(Object.fromEntries(Array.from({ length: 25 }, (_, i) => ["x"+i,{ type: "boolean" }]))),
    ]) expect(() => prepare(params)).toThrow(InputRejected);
  });

  it("accepts an empty confirmation and a boolean preview about API keys, never a missing required check", () => {
    const input = { check: { action: "accept" } };
    expect(validateAnswers(prepare(form({})).rules, input, modes).check).toEqual({ action: "accept", content: {} });
    const { rules } = prepare({ ...form({ confirm: { type: "boolean" } }), message: "Save API key rotation guide?" });
    expect(() => validateAnswers(rules, input, modes)).toThrow(InputRejected);
    expect(validateAnswers(rules, { check: { action: "accept", content: { confirm: true } } }, modes).check!.content)
      .toEqual({ confirm: true });
  });

  it("checks each primitive, bound, enum and exact answer key before resuming", () => {
    const { rules } = prepare(form({
      confirmed: { type: "boolean" }, num: { type: "integer", minimum: 0, maximum: 10 }, day: { type: "string", format: "date" },
      choice: { type: "string", oneOf: [{ const: "one", title: "One" }] },
      tags: { type: "array", items: { type: "string", enum: ["a", "b"] }, minItems: 1 },
      note: { type: "string", maxLength: 2 },
    }));
    const content = { confirmed: true, num: 3, day: "2026-09-13", choice: "one", tags: ["a"], note: "안녕" };
    const check = (data: object) => validateAnswers(rules, { check: { action: "accept", content: data } }, modes);
    expect(check(content).check!.content).toEqual(content);
    for (const invalid of [{ confirmed: "true" }, { num: 3.5 }, { num: -1 }, { num: 11 }, { day: "2026-02-30" },
      { choice: "other" }, { tags: ["x"] }, { tags: [] }, { tags: ["a","a"] }, { note: "💡💡💡" }, { extra: "x" }]) {
      expect(() => check({ ...content, ...invalid })).toThrow(InputRejected);
    }
    expect(() => check({})).toThrow(InputRejected);
    expect(() => validateAnswers(rules, { check: { action: "decline", content } }, modes)).toThrow(InputRejected);
    expect(() => validateAnswers(rules, { check: { action: "cancel" }, other: {} }, modes)).toThrow(InputRejected);
    expect(() => validateAnswers({ check: { mode: "url" } }, { check: { action: "accept", content } }, modes)).toThrow(InputRejected);
  });

  it("bounds UTF-8 and nesting before field validation, including long escaped strings and server state", () => {
    expect(fitsInputBudget({ x: "x".repeat(16376) })).toBe(true);
    expect(fitsInputBudget({ x: "x".repeat(16377) })).toBe(false);
    expect(fitsInputBudget({ x: "한".repeat(6000) })).toBe(false);
    expect(fitsInputBudget(["\n".repeat(8192)])).toBe(false);
    expect(fitsInputBudget(Array.from({length: 20}).reduce(x => [x], "x"))).toBe(false);
    const message = request(form({ x: { type: "boolean" } }));
    expect(() => prepareQuestions({ ...message, requestState: "한".repeat(1400) }, modes, policy, "docs")).toThrow(InputRejected);
    expect(() => prepareQuestions({ ...message, inputRequests: Object.fromEntries(
      Array.from({ length: 5 }, (_, i) => ["r"+i, message.inputRequests!.check!])) }, modes, policy, "docs")).toThrow(InputRejected);
  });
});
