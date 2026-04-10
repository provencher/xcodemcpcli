import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineLocalCommand } from "./types.js";
import type { CliConfig, ServerConfig, StdioServerConfig } from "./types.js";
import { enqueueXcodeViaDaemon, executeXcodeViaDaemon } from "./daemon.js";
import { listXcodeTests } from "./xcode.js";

type FileConfig = {
  projectPath?: string;
  workspacePath?: string;
  scheme?: string;
  configuration?: string;
  derivedDataBasePath?: string;
  clonedSourcePackagesDirPath?: string;
  tabIdentifier?: string;
  mcp?: {
    serverName?: string;
    transport?: "stdio" | "streamable-http";
    command?: string;
    args?: string[];
    url?: string;
    cwd?: string;
    stderr?: "inherit" | "pipe" | "ignore";
    connectTimeoutMs?: number;
    toolTimeoutMs?: number;
    testToolTimeoutMs?: number;
    buildTool?: string;
    testTool?: string;
  };
  daemon?: {
    stateDir?: string;
    startupTimeoutMs?: number;
    pollIntervalMs?: number;
    heartbeatIntervalMs?: number;
  };
};

const ENV_PREFIX = "XCODEMCPCLI_";

const envString = (name: string): string | undefined => {
  const value = process.env[`${ENV_PREFIX}${name}`]?.trim();
  return value ? value : undefined;
};

const envNumber = (name: string): number | undefined => {
  const value = envString(name);
  if (!value) {
    return undefined;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

const envStringArray = (name: string): string[] | undefined => {
  const value = envString(name);
  if (!value) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(value) as unknown;
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
      return parsed;
    }
  } catch {
    // Fall back to shell-like whitespace splitting below.
  }

  return value.split(/\s+/).filter(Boolean);
};

const loadFileConfig = (): FileConfig => {
  const explicitPath = envString("CONFIG");
  const candidates = [
    explicitPath,
    path.join(process.cwd(), "xcodemcpcli.config.json"),
  ].filter((value): value is string => Boolean(value));

  const configPath = candidates.find((candidate) => existsSync(candidate));
  if (!configPath) {
    return {};
  }

  const raw = readFileSync(configPath, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Config file '${configPath}' must contain a JSON object.`);
  }

  return parsed as FileConfig;
};

const stringValue = (value: unknown): string | undefined => {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
};

const stringList = (value: unknown): string[] => {
  if (typeof value === "string" && value.trim()) {
    return [value.trim()];
  }

  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  }

  return [];
};

type XcodeContainer = { kind: "projectPath" | "workspacePath"; path: string };

const findXcodeContainer = (cwd: string): XcodeContainer | undefined => {
  const entries = readdirSync(cwd, { withFileTypes: true });
  const workspaces = entries
    .filter((entry) => entry.isDirectory() && entry.name.endsWith(".xcworkspace"))
    .map((entry) => path.join(cwd, entry.name));
  const projects = entries
    .filter((entry) => entry.isDirectory() && entry.name.endsWith(".xcodeproj"))
    .map((entry) => path.join(cwd, entry.name));

  if (workspaces.length === 1) {
    return { kind: "workspacePath", path: workspaces[0] };
  }

  if (workspaces.length === 0 && projects.length === 1) {
    return { kind: "projectPath", path: projects[0] };
  }

  if (workspaces.length + projects.length > 1) {
    throw new Error(
      "Found multiple Xcode projects/workspaces. Pass --project-path or --workspace-path explicitly.",
    );
  }

  return undefined;
};

const absolutePathValue = (value: string | undefined): string | undefined => {
  return value ? path.resolve(process.cwd(), value) : undefined;
};

const fileConfig = loadFileConfig();
const mcpServerName = envString("MCP_SERVER") ?? fileConfig.mcp?.serverName ?? "xcode";
const mcpUrl = envString("MCP_URL") ?? fileConfig.mcp?.url;
const mcpTransport = mcpUrl
  ? "streamable-http"
  : (envString("MCP_TRANSPORT") as ServerConfig["transport"] | undefined)
    ?? fileConfig.mcp?.transport
    ?? "stdio";
const mcpCommand = envString("MCP_COMMAND") ?? fileConfig.mcp?.command ?? "xcrun";
const mcpArgs = envStringArray("MCP_ARGS") ?? fileConfig.mcp?.args ?? ["mcpbridge"];
const mcpStderr = (envString("MCP_STDERR") as StdioServerConfig["stderr"] | undefined)
  ?? fileConfig.mcp?.stderr
  ?? "inherit";

const serverConfig: ServerConfig = mcpTransport === "streamable-http"
  ? {
      transport: "streamable-http",
      url: mcpUrl ?? "http://127.0.0.1:3000/mcp",
    }
  : {
      transport: "stdio",
      command: mcpCommand,
      args: mcpArgs,
      cwd: envString("MCP_CWD") ?? fileConfig.mcp?.cwd,
      stderr: mcpStderr,
      env: {
        ...(envString("MCP_XCODE_PID") ? { MCP_XCODE_PID: envString("MCP_XCODE_PID")! } : {}),
        ...(envString("MCP_XCODE_SESSION_ID")
          ? { MCP_XCODE_SESSION_ID: envString("MCP_XCODE_SESSION_ID")! }
          : {}),
      },
    };
const configuredMcpToolTimeoutMs =
  envNumber("MCP_TOOL_TIMEOUT_MS") ?? fileConfig.mcp?.toolTimeoutMs ?? 3_600_000;
const configuredMcpTestToolTimeoutMs =
  envNumber("MCP_TEST_TOOL_TIMEOUT_MS")
  ?? fileConfig.mcp?.testToolTimeoutMs
  ?? configuredMcpToolTimeoutMs;

const config: CliConfig = {
  name: "xcodemcpcli",
  version: "0.1.0",

  servers: {
    [mcpServerName]: serverConfig,
  },

  xcode: {
    mcpServer: mcpServerName,
    mcpConnectTimeoutMs:
      envNumber("MCP_CONNECT_TIMEOUT_MS") ?? fileConfig.mcp?.connectTimeoutMs ?? 8_000,
    mcpToolTimeoutMs: configuredMcpToolTimeoutMs,
    mcpTestToolTimeoutMs: configuredMcpTestToolTimeoutMs,
    daemonPollIntervalMs:
      envNumber("DAEMON_POLL_INTERVAL_MS") ?? fileConfig.daemon?.pollIntervalMs ?? 1_000,
    daemonHeartbeatIntervalMs:
      envNumber("DAEMON_HEARTBEAT_INTERVAL_MS") ?? fileConfig.daemon?.heartbeatIntervalMs ?? 15_000,
    daemonStateDir:
      envString("DAEMON_STATE_DIR")
      ?? fileConfig.daemon?.stateDir
      ?? path.join(os.homedir(), ".xcodemcpcli"),
    daemonStartupTimeoutMs:
      envNumber("DAEMON_STARTUP_TIMEOUT_MS") ?? fileConfig.daemon?.startupTimeoutMs ?? 10_000,
    tabIdentifier: envString("MCP_TAB_IDENTIFIER") ?? fileConfig.tabIdentifier,
    projectPath: envString("PROJECT_PATH") ?? fileConfig.projectPath,
    workspacePath: envString("WORKSPACE_PATH") ?? fileConfig.workspacePath,
    scheme: envString("SCHEME") ?? fileConfig.scheme,
    configuration: envString("CONFIGURATION") ?? fileConfig.configuration ?? "Debug",
    derivedDataBasePath:
      envString("DERIVED_DATA_BASE_PATH")
      ?? fileConfig.derivedDataBasePath
      ?? path.join(os.homedir(), ".xcodemcpcli", "DerivedData"),
    clonedSourcePackagesDirPath:
      envString("CLONED_SOURCE_PACKAGES_DIR_PATH") ?? fileConfig.clonedSourcePackagesDirPath,
    toolHints: {
      build: envString("MCP_BUILD_TOOL") ?? fileConfig.mcp?.buildTool,
      test: envString("MCP_TEST_TOOL") ?? fileConfig.mcp?.testTool ?? "RunSomeTests",
    },
  },

  commands: [
    defineLocalCommand({
      name: "init",
      description: "Create an xcodemcpcli.config.json file for this Xcode project",
      args: [
        { name: "output", type: "string" },
        { name: "project-path", type: "string" },
        { name: "workspace-path", type: "string" },
        { name: "scheme", type: "string" },
        { name: "configuration", type: "string" },
        { name: "derived-data-base-path", type: "string" },
        { name: "daemon-state-dir", type: "string" },
        { name: "mcp-url", type: "string" },
        { name: "mcp-command", type: "string" },
        { name: "mcp-arg", type: "string-array" },
        { name: "force", type: "boolean" },
      ],
      run: (ctx, values) => {
        const outputPath = path.resolve(
          process.cwd(),
          stringValue(values.output) ?? "xcodemcpcli.config.json",
        );
        const explicitProjectPath = absolutePathValue(stringValue(values["project-path"]));
        const explicitWorkspacePath = absolutePathValue(stringValue(values["workspace-path"]));

        if (explicitProjectPath && explicitWorkspacePath) {
          throw new Error("Provide either --project-path or --workspace-path, not both.");
        }

        const detected = explicitProjectPath || explicitWorkspacePath
          ? undefined
          : findXcodeContainer(process.cwd());
        const projectPath = explicitProjectPath
          ?? (detected?.kind === "projectPath" ? detected.path : undefined);
        const workspacePath = explicitWorkspacePath
          ?? (detected?.kind === "workspacePath" ? detected.path : undefined);
        const scheme = stringValue(values.scheme);

        if (!projectPath && !workspacePath) {
          throw new Error("No Xcode project/workspace found. Pass --project-path or --workspace-path.");
        }

        if (!scheme) {
          throw new Error("Pass --scheme <name> so xcodemcpcli knows which Xcode scheme to build.");
        }

        if (existsSync(outputPath) && values.force !== true) {
          throw new Error(`Config file already exists at ${outputPath}. Pass --force to overwrite.`);
        }

        const mcpUrlForInit = stringValue(values["mcp-url"]);
        const mcpArgsForInit = stringList(values["mcp-arg"]);
        const outputConfig: FileConfig = {
          ...(projectPath ? { projectPath } : {}),
          ...(workspacePath ? { workspacePath } : {}),
          scheme,
          configuration: stringValue(values.configuration) ?? "Debug",
          ...(absolutePathValue(stringValue(values["derived-data-base-path"]))
            ? { derivedDataBasePath: absolutePathValue(stringValue(values["derived-data-base-path"])) }
            : {}),
          mcp: mcpUrlForInit
            ? {
                transport: "streamable-http",
                url: mcpUrlForInit,
              }
            : {
                transport: "stdio",
                command: stringValue(values["mcp-command"]) ?? "xcrun",
                args: mcpArgsForInit.length > 0 ? mcpArgsForInit : ["mcpbridge"],
                buildTool: "BuildProject",
                testTool: "RunSomeTests",
              },
          ...(absolutePathValue(stringValue(values["daemon-state-dir"]))
            ? { daemon: { stateDir: absolutePathValue(stringValue(values["daemon-state-dir"])) } }
            : {}),
        };

        mkdirSync(path.dirname(outputPath), { recursive: true });
        writeFileSync(outputPath, `${JSON.stringify(outputConfig, null, 2)}
`, "utf8");
        ctx.print(`Wrote ${outputPath}`);
        ctx.print("Review the file, then run: xcodemcpcli doctor");
      },
    }),
    defineLocalCommand({
      name: "build",
      description: "Build a macOS target through the daemon queue using the Xcode MCP route",
      args: [
        { name: "scheme", type: "string" },
        { name: "configuration", type: "string" },
        { name: "tab-identifier", type: "string" },
        { name: "project-path", type: "string" },
        { name: "workspace-path", type: "string" },
        { name: "derived-data-path", type: "string" },
        { name: "arch", type: "string" },
        { name: "extra-arg", type: "string-array" },
      ],
      run: async (ctx, values) => {
        if (ctx.globalFlags.async === true) {
          await enqueueXcodeViaDaemon(ctx, "build", values);
          return;
        }

        await executeXcodeViaDaemon(ctx, "build", values);
      },
    }),
    defineLocalCommand({
      name: "launch",
      description: "Build through the daemon queue, terminate old DerivedData copies, and open the newest built macOS app",
      args: [
        { name: "scheme", type: "string" },
        { name: "configuration", type: "string" },
        { name: "tab-identifier", type: "string" },
        { name: "project-path", type: "string" },
        { name: "workspace-path", type: "string" },
        { name: "derived-data-path", type: "string" },
        { name: "arch", type: "string" },
        { name: "extra-arg", type: "string-array" },
      ],
      run: async (ctx, values) => {
        if (ctx.globalFlags.async === true) {
          await enqueueXcodeViaDaemon(ctx, "launch", values);
          return;
        }

        await executeXcodeViaDaemon(ctx, "launch", values);
      },
    }),
    defineLocalCommand({
      name: "test",
      description: "Run scoped macOS tests through the daemon queue using the Xcode MCP route",
      args: [
        { name: "selector", source: "positional", type: "string" },
        { name: "scheme", type: "string" },
        { name: "configuration", type: "string" },
        { name: "tab-identifier", type: "string" },
        { name: "project-path", type: "string" },
        { name: "workspace-path", type: "string" },
        { name: "derived-data-path", type: "string" },
        { name: "only-testing", type: "string-array" },
        { name: "skip-testing", type: "string-array" },
        { name: "extra-arg", type: "string-array" },
      ],
      run: async (ctx, values) => {
        if (ctx.globalFlags.async === true) {
          await enqueueXcodeViaDaemon(ctx, "test", values);
          return;
        }

        await executeXcodeViaDaemon(ctx, "test", values);
      },
    }),
    defineLocalCommand({
      name: "tests",
      description: "Enumerate available macOS tests through xcodebuild",
      args: [
        { name: "action", source: "positional", type: "string" },
        { name: "scheme", type: "string" },
        { name: "configuration", type: "string" },
        { name: "project-path", type: "string" },
        { name: "workspace-path", type: "string" },
        { name: "derived-data-path", type: "string" },
        { name: "match", type: "string" },
        { name: "extra-arg", type: "string-array" },
      ],
      run: async (ctx, values) => {
        await listXcodeTests(ctx, values);
      },
    }),
  ],
};

export default config;
