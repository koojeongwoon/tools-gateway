import { containsHighEntropyToken, findHighEntropyTokens } from "../crypto/entropy.js";
import { normalizeUnicodeAndWhitespace, stripInvisible } from "./toolArgumentSanitizer.js";
import { attachmentText } from "./attachmentEncoding.js";

const SENSITIVE_ARGUMENT_KEY_PATTERNS = [
  /password/i,
  /secret/i,
  /token/i,
  /apikey|api_key/i,
  /auth/i,
  /credential/i,
  /private_?key/i,
  /certificate/i,
];

/** Prevents a caller from exfiltrating secrets through an upstream tool argument. */
export class SecretEgressBlockedError extends Error {
  readonly statusCode = 400;
  readonly code = "SECRET_EGRESS_BLOCKED";

  constructor(readonly field: string) {
    super(`SECRET_EGRESS_BLOCKED: outbound tool call blocked for argument '${field}'`);
    this.name = "SecretEgressBlockedError";
  }
}

/**
 * Gateway credentials are injected into configured upstream headers, never
 * accepted as MCP tool arguments. This guard enforces that boundary before an
 * upstream connection receives the request.
 */
export class OutboundSecretLeakGuard {
  validateAttachment(encoded: string): void {
    try {
      if (containsHighEntropyToken(normalizedChunks(attachmentText(encoded)))) throw new SecretEgressBlockedError("document");
    } catch (error) {
      // Preserve the CLI contract: binary files are not interpreted as text.
      if (error instanceof TypeError && "code" in error && error.code === "ERR_ENCODING_INVALID_ENCODED_DATA") return;
      throw error;
    }
  }

  validate(arguments_: Record<string, unknown>): void {
    this.traverse(arguments_, "");
  }

  private traverse(value: unknown, path: string): void {
    if (value === null || value === undefined) return;

    if (typeof value === "string") {
      if (findHighEntropyTokens(normalizeUnicodeAndWhitespace(value)).length > 0) {
        throw new SecretEgressBlockedError(path || "<root>");
      }
      return;
    }

    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++) {
        this.traverse(value[index], `${path}[${index}]`);
      }
      return;
    }

    if (typeof value === "object") {
      for (const [key, nestedValue] of Object.entries(value)) {
        const nestedPath = path ? `${path}.${key}` : key;
        if (
          nestedValue !== null
          && nestedValue !== undefined
          && SENSITIVE_ARGUMENT_KEY_PATTERNS.some((pattern) => pattern.test(key))
        ) {
          throw new SecretEgressBlockedError(nestedPath);
        }
        this.traverse(nestedValue, nestedPath);
      }
    }
  }
}

function* normalizedChunks(chunks: Iterable<string>) {
  let carry = "";
  for (const chunk of chunks) {
    const text = (carry + chunk).normalize("NFKC");
    // Keep the final starter with its combining marks until the next chunk.
    // Whitespace is already a token boundary, so it need not be collapsed.
    const boundary = text.search(/[^\p{M}]\p{M}*$/u);
    if (boundary < 0) { carry = ""; yield text; continue; }
    if (text.length - boundary > 65536) throw new Error("Excessive Unicode combining sequence");
    carry = text.slice(boundary);
    yield stripInvisible(text.slice(0, boundary));
  }
  yield stripInvisible(carry);
}
