import {
  type AuditLogger,
  type EnterpriseDecision,
  calculateCredits,
  estimateTokens,
} from "../audit/auditLogger.js";

export interface GatewayRequestContext {
  readonly oauthClientId?: string | undefined;
  readonly enterprise?: EnterpriseDecision | undefined;
  readonly requestId?: string | undefined;
  readonly userId?: string | undefined;
  readonly apiKeyId?: string | undefined;
  readonly ipAddress?: string | undefined;
  readonly userAgent?: string | undefined;
}

export interface ToolInvocationOptions {
  readonly requestContext?: GatewayRequestContext | undefined;
  readonly auditLogger?: AuditLogger | undefined;
}

export class ToolInvocationContext {
  readonly requestContext: GatewayRequestContext | undefined;
  private readonly auditLogger: AuditLogger | undefined;

  constructor(options?: ToolInvocationOptions) {
    this.requestContext = options?.requestContext;
    this.auditLogger = options?.auditLogger;
  }

  async invoke<T>(
    toolName: string,
    arguments_: Record<string, unknown>,
    operation: () => Promise<T>,
  ): Promise<T> {
    const start = performance.now();
    const requestId = this.requestContext?.requestId;
    const userId = this.requestContext?.userId ?? "anonymous";
    const apiKeyId = this.requestContext?.apiKeyId;
    const ipAddress = this.requestContext?.ipAddress;
    const userAgent = this.requestContext?.userAgent;

    const argsJson = JSON.stringify(arguments_);
    const requestBytes = Buffer.byteLength(argsJson, "utf8");
    const inputTokens = estimateTokens(argsJson);

    try {
      const result = await operation();
      const durationMs = performance.now() - start;

      if (this.auditLogger && this.requestContext?.userId) {
        const isError = (result as any)?.isError === true;
        const pending = ["input_required", "task"].includes((result as { resultType?: string })?.resultType ?? "");
        const resultJson = pending ? "{}" : JSON.stringify(result ?? {});
        const responseBytes = Buffer.byteLength(resultJson, "utf8");
        const outputTokens = estimateTokens(resultJson);
        const creditsUsed = pending ? 0 : calculateCredits(toolName, requestBytes, responseBytes);

        void this.auditLogger.log({
          oauthClientId: this.requestContext.oauthClientId,
          requestId,
          userId,
          apiKeyId,
          toolName,
          enterprise: this.requestContext.enterprise,
          status: isError ? "ERROR" : "SUCCESS",
          statusCode: isError ? 500 : pending ? 202 : 200,
          durationMs,
          requestBytes,
          responseBytes,
          inputTokens,
          outputTokens,
          creditsUsed,
          arguments: arguments_,
          ipAddress,
          userAgent,
        });
      }

      return result;
    } catch (error) {
      const durationMs = performance.now() - start;
      if (this.auditLogger && this.requestContext?.userId) {
        const isSecurityViolation =
          (error as any)?.code === "SECURITY_VIOLATION" ||
          (error as any)?.code === "SECRET_EGRESS_BLOCKED" ||
          (error instanceof Error && error.name === "SanitizationViolationError");
        const isForbidden =
          !isSecurityViolation &&
          ((error as any)?.statusCode === 403 ||
            (error instanceof Error &&
              (error.message.includes("outside API key scope") ||
                error.message.includes("not allowed by gateway policy"))));
        const status = isSecurityViolation
          ? "SECURITY_VIOLATION"
          : isForbidden
            ? "FORBIDDEN"
            : "ERROR";
        const statusCode = isSecurityViolation ? 400 : isForbidden ? 403 : 500;

        const errorJson = JSON.stringify({ error: String(error) });
        const responseBytes = Buffer.byteLength(errorJson, "utf8");
        const outputTokens = estimateTokens(errorJson);
        const creditsUsed = calculateCredits(toolName, requestBytes, responseBytes);

        void this.auditLogger.log({
          oauthClientId: this.requestContext.oauthClientId,
          requestId,
          userId,
          apiKeyId,
          toolName,
          enterprise: this.requestContext.enterprise && (error as { code?: string })?.code === "ENTERPRISE_ACCESS_CHANGED"
            ? { ...this.requestContext.enterprise, reason: "authorization_changed" }
            : this.requestContext.enterprise,
          status,
          statusCode,
          durationMs,
          requestBytes,
          responseBytes,
          inputTokens,
          outputTokens,
          creditsUsed,
          arguments: arguments_,
          ipAddress,
          userAgent,
        });
      }
      throw error;
    }
  }
}
