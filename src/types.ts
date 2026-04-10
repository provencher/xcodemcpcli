import type { McpManager, ToolInfo } from "./mcp.js";

export type ParsedValues = Record<string, unknown>;
export type ArgType = "string" | "number" | "boolean" | "json" | "string-array";
export type ArgSource = "positional" | "flag";
export type XcodeActionName = "build" | "test" | "launch";
export type DaemonJobState = "queued" | "running" | "completed" | "failed" | "canceled";

export interface ArgDef {
  name: string;
  type: ArgType;
  source?: ArgSource;
  required?: boolean;
  description?: string;
}

interface BaseCommandDef {
  name: string;
  description: string;
  args?: ArgDef[];
}

export interface LocalCommandDef extends BaseCommandDef {
  kind: "local";
  run: (ctx: CliContext, values: ParsedValues) => Promise<void> | void;
}

export interface McpCommandDef extends BaseCommandDef {
  kind: "mcp";
  server: string;
  tool: string;
  confirm?: "always" | "never";
  toInput?: (
    values: ParsedValues,
    ctx: CliContext,
    tool: ToolInfo | null,
  ) => Record<string, unknown>;
}

export type CommandDef = LocalCommandDef | McpCommandDef;

export interface StdioServerConfig {
  transport: "stdio";
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  stderr?: "inherit" | "pipe" | "ignore";
}

export interface StreamableHttpServerConfig {
  transport: "streamable-http";
  url: string;
}

export type ServerConfig = StdioServerConfig | StreamableHttpServerConfig;

export interface XcodeToolHints {
  build?: string;
  test?: string;
}

export interface XcodeConfig {
  mcpServer: string;
  mcpConnectTimeoutMs: number;
  mcpToolTimeoutMs: number;
  mcpTestToolTimeoutMs?: number;
  daemonPollIntervalMs?: number;
  daemonHeartbeatIntervalMs?: number;
  daemonStateDir: string;
  daemonStartupTimeoutMs: number;
  tabIdentifier?: string;
  projectPath?: string;
  workspacePath?: string;
  scheme?: string;
  configuration: string;
  derivedDataBasePath: string;
  clonedSourcePackagesDirPath?: string;
  toolHints: XcodeToolHints;
}

export interface CliConfig {
  name: string;
  version: string;
  servers: Record<string, ServerConfig>;
  xcode: XcodeConfig;
  commands: CommandDef[];
}

export interface CliContext {
  config: CliConfig;
  mcp?: McpManager;
  print: (...data: unknown[]) => void;
  error: (...data: unknown[]) => void;
  confirm: (prompt: string) => Promise<boolean>;
  globalFlags: Record<string, unknown>;
}

export interface ToolResultContentItem {
  type?: string;
  text?: string;
  name?: string;
  uri?: string;
  mimeType?: string;
  [key: string]: unknown;
}

export interface ToolResultLike {
  structuredContent?: unknown;
  content?: ToolResultContentItem[];
  isError?: boolean;
  [key: string]: unknown;
}

export interface XcodeInvocationOptions {
  scheme?: string;
  configuration?: string;
  tabIdentifier?: string;
  projectPath?: string;
  workspacePath?: string;
  derivedDataPath: string;
  arch?: string;
  extraArgs: string[];
  onlyTesting?: string[];
  skipTesting?: string[];
}

export interface XcodeExecutionReport {
  route: "mcp";
  result: ToolResultLike;
  logs: string[];
}

export interface JobStatusResult {
  ticket: string;
  requestKey?: string;
  action: XcodeActionName;
  state: DaemonJobState;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  queuePosition: number | null;
  route?: "mcp";
  resultIsError?: boolean;
  error?: string;
}

export interface JobWaitResult {
  job: JobStatusResult;
  report?: XcodeExecutionReport;
}

export interface JobListResult {
  jobs: JobStatusResult[];
}

export interface DaemonStatusResult {
  running: boolean;
  protocolVersion?: number;
  pid?: number;
  socketPath: string;
  mcpBusy?: boolean;
  connectedServers?: string[];
  activeTicket?: string;
  activeAction?: XcodeActionName;
  activeSince?: string;
  queueDepth?: number;
}

export const defineLocalCommand = (
  def: Omit<LocalCommandDef, "kind">,
): LocalCommandDef => ({
  kind: "local",
  ...def,
});

export const defineMcpCommand = (
  def: Omit<McpCommandDef, "kind" | "confirm"> & Pick<Partial<McpCommandDef>, "confirm">,
): McpCommandDef => ({
  kind: "mcp",
  confirm: "always",
  ...def,
});
