import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpError, CallToolResultSchema, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv-provider.js";
import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation/types.js";
import type { CliConfig, ServerConfig } from "./types.js";

export interface ToolInfo {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
}

type Transport = StdioClientTransport | StreamableHTTPClientTransport;

interface Session {
  client: Client;
  transport: Transport;
  toolsCache?: ToolInfo[];
}

export class McpManager {
  private readonly sessions = new Map<string, Session>();
  private readonly jsonSchemaValidator = new AjvJsonSchemaValidator();

  constructor(private readonly config: CliConfig) {}

  async getSession(serverName: string): Promise<Session> {
    const existing = this.sessions.get(serverName);
    if (existing) {
      return existing;
    }

    const server = this.config.servers[serverName];
    if (!server) {
      throw new Error(`Unknown server '${serverName}'`);
    }

    const client = new Client({
      name: this.config.name,
      version: this.config.version,
    });

    const transport = this.createTransport(server);
    await withTimeout(
      client.connect(transport),
      this.config.xcode.mcpConnectTimeoutMs,
      `connect to MCP server '${serverName}'`,
      async () => {
        await transport.close();
      },
    );

    const session: Session = { client, transport };
    this.sessions.set(serverName, session);
    return session;
  }

  async listTools(serverName: string, refresh = false): Promise<ToolInfo[]> {
    const session = await this.getSession(serverName);

    if (!refresh && session.toolsCache) {
      return session.toolsCache;
    }

    const result = await withTimeout(
      session.client.listTools(),
      this.config.xcode.mcpConnectTimeoutMs,
      `list tools on MCP server '${serverName}'`,
    );
    session.toolsCache = result.tools.map((tool) => ({
      name: tool.name,
      title: (tool as { title?: string }).title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      outputSchema: (tool as { outputSchema?: unknown }).outputSchema,
    }));

    return session.toolsCache;
  }

  async getTool(serverName: string, toolName: string): Promise<ToolInfo | null> {
    const tools = await this.listTools(serverName);
    return tools.find((tool) => tool.name === toolName) ?? null;
  }

  async callTool(
    serverName: string,
    toolName: string,
    input: Record<string, unknown>,
    timeoutMs = this.config.xcode.mcpToolTimeoutMs,
  ): Promise<unknown> {
    const session = await this.getSession(serverName);
    const tool = await this.getTool(serverName, toolName);

    const result = await withTimeout(
      session.client.request({
        method: "tools/call",
        params: {
          name: toolName,
          arguments: input,
        },
      }, CallToolResultSchema, {
        timeout: timeoutMs,
      }),
      timeoutMs,
      `call MCP tool '${toolName}' on server '${serverName}'`,
    );

    return validateAndNormalizeToolResult(toolName, tool?.outputSchema, result);
  }

  async closeAll(): Promise<void> {
    await Promise.allSettled(
      [...this.sessions.values()].map(async ({ transport }) => {
        await transport.close();
      }),
    );
    this.sessions.clear();
  }

  getConnectedServers(): string[] {
    return [...this.sessions.keys()].sort();
  }

  private createTransport(server: ServerConfig): Transport {
    if (server.transport === "stdio") {
      return new StdioClientTransport({
        command: server.command,
        args: server.args ?? [],
        cwd: server.cwd,
        env: mergeEnv(server.env),
        stderr: server.stderr ?? "inherit",
      });
    }

    return new StreamableHTTPClientTransport(new URL(server.url));
  }
}

export function validateAndNormalizeToolResult(
  toolName: string,
  outputSchema: unknown,
  result: unknown,
): unknown {
  const normalizedResult = normalizeToolCallResult(toolName, result);
  if (
    !outputSchema ||
    typeof outputSchema !== "object" ||
    !normalizedResult ||
    typeof normalizedResult !== "object"
  ) {
    return normalizedResult;
  }

  const maybeStructured = (normalizedResult as { structuredContent?: unknown; isError?: boolean }).structuredContent;
  const isError = (normalizedResult as { isError?: boolean }).isError === true;
  if (isError || maybeStructured === undefined) {
    return normalizedResult;
  }

  const validator = new AjvJsonSchemaValidator().getValidator(outputSchema as JsonSchemaType);
  const validationResult = validator(maybeStructured);
  if (!validationResult.valid) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Structured content does not match the tool's output schema: ${validationResult.errorMessage}`,
    );
  }

  return normalizedResult;
}

export function normalizeToolCallResult(toolName: string, result: unknown): unknown {
  if (!result || typeof result !== "object") {
    return result;
  }

  const record = result as Record<string, unknown>;
  const structured = record.structuredContent;
  if (!structured || typeof structured !== "object") {
    return result;
  }

  if (toolName === "RunSomeTests" || toolName === "RunAllTests") {
    const normalizedStructured = normalizeTestToolStructuredContent(structured as Record<string, unknown>);
    if (normalizedStructured !== structured) {
      return {
        ...record,
        structuredContent: normalizedStructured,
      };
    }
  }

  return result;
}

function normalizeTestToolStructuredContent(data: Record<string, unknown>): Record<string, unknown> {
  const results = data.results;
  if (!Array.isArray(results)) {
    return data;
  }

  let changed = false;
  const normalizedResults = results.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return item;
    }

    const entry = item as Record<string, unknown>;
    const next = { ...entry };

    if (!Array.isArray(entry.errors)) {
      next.errors = normalizeTestEntryErrors(entry);
      changed = true;
    }

    if (typeof entry.displayName !== "string" && typeof entry.identifier === "string") {
      next.displayName = entry.identifier;
      changed = true;
    }

    return next;
  });

  if (!changed) {
    return data;
  }

  return {
    ...data,
    results: normalizedResults,
  };
}

function normalizeTestEntryErrors(entry: Record<string, unknown>): string[] {
  if (Array.isArray(entry.errors)) {
    return entry.errors.filter((value): value is string => typeof value === "string");
  }

  if (typeof entry.error === "string" && entry.error.trim()) {
    return [entry.error];
  }

  if (
    String(entry.state ?? "").toLowerCase() === "failed" &&
    typeof entry.message === "string" &&
    entry.message.trim()
  ) {
    return [entry.message];
  }

  return [];
}

function mergeEnv(extraEnv?: Record<string, string>): Record<string, string> {
  const merged: Record<string, string> = {};

  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }

  if (extraEnv) {
    Object.assign(merged, extraEnv);
  }

  return merged;
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  onTimeout?: () => Promise<void> | void,
): Promise<T> {
  let timeoutId: NodeJS.Timeout | undefined;

  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timeoutId = setTimeout(async () => {
          try {
            await onTimeout?.();
          } catch {
            // Ignore timeout cleanup failures and surface the timeout itself.
          }

          reject(new Error(`Timed out after ${timeoutMs}ms while trying to ${label}.`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}
