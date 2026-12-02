import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z, ZodError, ZodRawShape, ZodType } from "zod";
import { BotConnection } from './bot-connection.js';
import { liveHandler } from './live.js';

type McpResponse = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
  [key: string]: unknown;
};

export interface RegisteredTool {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  run: (args: unknown) => Promise<McpResponse>;
}

export class ToolFactory {
  /** All registered tools, so other parts of the server (e.g. the Qwen brain) can run them. */
  readonly registry = new Map<string, RegisteredTool>();
  /** If another copy of this server already runs the bot, forward tool calls to it (two copies kick each other out). */
  proxyUrl: string | null = null;
  /** Called when that other copy has gone away, so this one can take over. */
  onProxyLost: (() => Promise<void>) | null = null;

  constructor(
    private server: McpServer,
    private connection: BotConnection
  ) {}

  registerTool(
    name: string,
    description: string,
    schema: Record<string, unknown>,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    executor: (args: any) => Promise<McpResponse>,
    options: { noBot?: boolean } = {}
  ): void {
    const run = async (args: unknown): Promise<McpResponse> => {
      if (this.proxyUrl) {
        try {
          const res = await fetch(`${this.proxyUrl}/tool`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, args: args ?? {} }),
          });
          return await res.json() as McpResponse;
        } catch {
          if (this.onProxyLost) await this.onProxyLost();
          if (this.proxyUrl) {
            return { content: [{ type: "text", text: "The Minecraft bot isn't reachable right now." }], isError: true };
          }
        }
      }
      if (!options.noBot) {
        const connectionCheck = await this.connection.checkConnectionAndReconnect();

        if (!connectionCheck.connected) {
          return {
            content: [{ type: "text", text: connectionCheck.message! }],
            isError: true
          };
        }
      }

      try {
        const parsedArgs = this.shouldValidateSchema(schema)
          ? this.parseArgs(schema as ZodRawShape, args)
          : args;
        // The live behaviour code replaces a built-in tool when it has one of the same name
        const liveRun = liveHandler(name);
        if (liveRun) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const out: any = await liveRun(parsedArgs);
          if (out && typeof out === 'object' && Array.isArray(out.content)) return out as McpResponse;
          return this.createResponse(typeof out === 'string' ? out : JSON.stringify(out ?? 'done'));
        }
        return await executor(parsedArgs);
      } catch (error) {
        return this.createErrorResponse(error as Error);
      }
    };
    this.registry.set(name, { name, description, schema, run });
    this.server.tool(name, description, schema, run);
  }

  createResponse(text: string): McpResponse {
    return {
      content: [{ type: "text", text }]
    };
  }

  createErrorResponse(error: Error | string): McpResponse {
    const errorMessage = error instanceof Error ? error.message : error;
    return {
      content: [{ type: "text", text: `Failed: ${errorMessage}` }],
      isError: true
    };
  }

  private shouldValidateSchema(schema: Record<string, unknown>): boolean {
    const values = Object.values(schema);
    if (values.length === 0) {
      return true;
    }

    return values.every((value) => value instanceof ZodType);
  }

  private parseArgs(schema: ZodRawShape, args: unknown): unknown {
    try {
      return z.object(schema).passthrough().parse(args ?? {});
    } catch (error) {
      if (error instanceof ZodError) {
        throw new Error(this.formatZodError(error));
      }
      throw error;
    }
  }

  private formatZodError(error: ZodError): string {
    const details = error.issues
      .map((issue) => {
        const path = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
        return `${path}${issue.message}`;
      })
      .join('; ');

    return `Invalid tool arguments: ${details}`;
  }
}
