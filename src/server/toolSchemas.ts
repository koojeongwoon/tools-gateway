import {
  fromJsonSchema,
  type JsonSchemaType,
  type JsonSchemaValidator,
  type jsonSchemaValidator,
  type Tool,
} from "@modelcontextprotocol/server";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv";

// The SDK default validator keeps every distinct schema object for the lifetime
// of the process. Delegated upstreams return fresh objects on each MCP request.
export class ToolSchemas {
  private readonly ajv = new AjvJsonSchemaValidator();

  forTool(tool: Pick<Tool, "inputSchema" | "outputSchema">) {
    const input = tool.inputSchema as JsonSchemaType;
    const output = tool.outputSchema as JsonSchemaType | undefined;
    // Register named schemas up front so other tools can resolve their $refs.
    const validator = input.$id !== undefined || output?.$id !== undefined
      ? this.ajv
      : deferToolCompilation(this.ajv);
    return {
      inputSchema: fromJsonSchema(input, validator),
      ...(output ? { outputSchema: fromJsonSchema(output, validator) } : {}),
    };
  }
}

// Discovery needs only the JSON definitions. Compile both schemas on first
// use, before an invalid output contract could allow a side-effecting call.
function deferToolCompilation(ajv: jsonSchemaValidator): jsonSchemaValidator {
  const pending: Array<() => void> = [];
  return {
    getValidator<T>(schema: JsonSchemaType): JsonSchemaValidator<T> {
      let validate: JsonSchemaValidator<T>;
      pending.push(() => { validate = ajv.getValidator<T>(schema); });
      return (value) => {
        if (pending.length) {
          try {
            for (const compile of pending) compile();
          } catch {
            throw new Error("Invalid upstream tool schema");
          }
          pending.length = 0;
        }
        return validate(value);
      };
    },
  };
}
