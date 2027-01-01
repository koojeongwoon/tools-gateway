import { describe, expect, it } from "vitest";
import {
  OutboundSecretLeakGuard,
  SecretEgressBlockedError,
} from "../src/policy/outboundSecretLeakGuard.js";

describe("OutboundSecretLeakGuard", () => {
  const guard = new OutboundSecretLeakGuard();

  it("blocks sensitive argument names before an upstream call", () => {
    expect(() => guard.validate({ credentials: { apiKey: "not-a-real-key" } }))
      .toThrow(SecretEgressBlockedError);
  });

  it("blocks high-entropy strings even in otherwise benign argument names", () => {
    const syntheticProbe = "p2Y9aK7qL3vX8nR4mT6cW1fH5sD0jB9uE2gI7oN";

    expect(() => guard.validate({ query: `find ${syntheticProbe}` }))
      .toThrow(SecretEgressBlockedError);
  });

  it("permits ordinary tool arguments", () => {
    expect(() => guard.validate({ repository: "tools-gateway", path: "README.md" }))
      .not.toThrow();
  });

  it("normalizes and scans UTF-8 attachments across chunk boundaries", () => {
    const token = "p2Y9aK7qL3vX8nR4mT6cW1fH5sD0jB9uE2gI7oN";
    const disguised = [...token].map(char => String.fromCharCode(char.charCodeAt(0) + 0xfee0)).join("\u200b");
    for (const prefix of [1, 2, 45, 72, 100]) {
      const document = " ".repeat(48 * 1024 - prefix) + disguised;
      expect(() => guard.validateAttachment(Buffer.from(document).toString("base64"))).toThrow(SecretEgressBlockedError);
    }
    const split = " ".repeat(48 * 1024 - 1) + "e\u0301 " + "word ".repeat(50_000);
    expect(() => guard.validateAttachment(Buffer.from(split).toString("base64"))).not.toThrow();
  });
});
