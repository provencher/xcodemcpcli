#!/usr/bin/env node

import { constants as fsConstants } from "node:fs";
import { access, lstat, readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import config from "./app.config.js";
import {
  cancelJobViaDaemon,
  callToolViaDaemon,
  ensureDaemonRunning,
  getDaemonStatus,
  listJobsViaDaemon,
  listToolsViaDaemon,
  printJobStatusViaDaemon,
  startDaemonServer,
  stopDaemon,
  warmDaemonConnection,
  waitForJobViaDaemon,
} from "./daemon.js";
import type { ArgDef, CliContext, CommandDef, ParsedValues } from "./types.js";
import { defineLocalCommand } from "./types.js";

type ParsedCli = {
  positionals: string[];
  flags: Record<string, unknown>;
};

interface DoctorReport {
  name: string;
  version: string;
  commandPath: string | null;
  symlinkTarget: string | null;
  resolvedPath: string | null;
  entryPath: string | null;
  entryModifiedAt: string | null;
  cwd: string;
  daemon: {
    running: boolean;
    protocolVersion?: number;
    pid?: number;
    socketPath: string;
    stateDir: string;
    pidPath: string;
    startLockPath: string;
    activeTicket?: string;
    activeAction?: string;
    activeSince?: string;
    queueDepth: number;
    mcpBusy: boolean;
    connectedServers: string[];
  };
  config: {
    projectPath?: string;
    workspacePath?: string;
    scheme?: string;
    configuration: string;
    derivedDataBasePath: string;
    mcpConnectTimeoutMs: number;
    mcpToolTimeoutMs: number;
    mcpTestToolTimeoutMs?: number;
  };
}

function parseTokens(argv: string[]): ParsedCli {
  const positionals: string[] = [];
  const flags: Record<string, unknown> = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }

    const [key, inlineValue] = token.slice(2).split("=", 2);
    if (inlineValue !== undefined) {
      pushFlagValue(flags, key, inlineValue);
      continue;
    }

    const next = argv[index + 1];
    if (!next || next.startsWith("--")) {
      pushFlagValue(flags, key, true);
      continue;
    }

    pushFlagValue(flags, key, next);
    index += 1;
  }

  return { positionals, flags };
}

function pushFlagValue(flags: Record<string, unknown>, key: string, value: unknown): void {
  const existing = flags[key];
  if (existing === undefined) {
    flags[key] = value;
    return;
  }

  if (Array.isArray(existing)) {
    existing.push(value);
    return;
  }

  flags[key] = [existing, value];
}

function coerceArg(def: ArgDef, raw: unknown): unknown {
  if (raw === undefined) {
    return undefined;
  }

  switch (def.type) {
    case "string":
      return Array.isArray(raw) ? String(raw[raw.length - 1]) : String(raw);

    case "number": {
      const value = Number(Array.isArray(raw) ? raw[raw.length - 1] : raw);
      if (!Number.isFinite(value)) {
        throw new Error(`Argument '${def.name}' must be a number.`);
      }
      return value;
    }

    case "boolean": {
      const value = Array.isArray(raw) ? raw[raw.length - 1] : raw;
      if (typeof value === "boolean") {
        return value;
      }
      if (value === "true" || value === "1" || value === "yes") {
        return true;
      }
      if (value === "false" || value === "0" || value === "no") {
        return false;
      }
      throw new Error(`Argument '${def.name}' must be a boolean.`);
    }

    case "json": {
      const value = Array.isArray(raw) ? raw[raw.length - 1] : raw;
      if (typeof value !== "string") {
        return value;
      }
      try {
        return JSON.parse(value);
      } catch (error) {
        throw new Error(`Argument '${def.name}' must be valid JSON: ${String(error)}`);
      }
    }

    case "string-array":
      return Array.isArray(raw) ? raw.map(String) : [String(raw)];
  }
}

function resolveValues(defs: ArgDef[] = [], parsed: ParsedCli): ParsedValues {
  const values: ParsedValues = {};
  let positionalIndex = 0;

  for (const def of defs) {
    const source = def.source ?? "flag";
    const raw =
      source === "positional" ? parsed.positionals[positionalIndex++] : parsed.flags[def.name];

    if (raw === undefined) {
      if (def.required) {
        throw new Error(`Missing required ${source} '${def.name}'.`);
      }
      continue;
    }

    values[def.name] = coerceArg(def, raw);
  }

  const extraPositionals = parsed.positionals.slice(positionalIndex);
  if (extraPositionals.length > 0) {
    throw new Error(`Unexpected positional arguments: ${extraPositionals.join(" ")}`);
  }

  return values;
}

async function askYesNo(promptText: string): Promise<boolean> {
  const rl = readline.createInterface({ input, output });
  try {
    const answer = (await rl.question(promptText)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

const builtins: CommandDef[] = [
  defineLocalCommand({
    name: "commands",
    description: "List available commands",
    run: (ctx) => {
      for (const command of [...builtins, ...config.commands]) {
        if (command.name !== "daemon-run") {
          ctx.print(`${command.name.padEnd(12)} ${command.description}`);
        }
      }
    },
  }),
  defineLocalCommand({
    name: "config",
    description: "Print resolved Xcode wrapper configuration",
    run: (ctx) => {
      const printable = {
        name: ctx.config.name,
        version: ctx.config.version,
        xcode: ctx.config.xcode,
        servers: ctx.config.servers,
      };
      ctx.print(JSON.stringify(printable, null, 2));
    },
  }),
  defineLocalCommand({
    name: "doctor",
    description: "Print resolved install, build, and daemon diagnostics",
    run: async (ctx) => {
      const report = await buildDoctorReport(ctx);
      if (ctx.globalFlags.json === true) {
        ctx.print(JSON.stringify(report, null, 2));
        return;
      }

      ctx.print(`commandPath: ${report.commandPath ?? "not found on PATH"}`);
      ctx.print(`resolvedPath: ${report.resolvedPath ?? "unresolved"}`);
      if (report.symlinkTarget) {
        ctx.print(`symlinkTarget: ${report.symlinkTarget}`);
      }
      ctx.print(`entryPath: ${report.entryPath}`);
      ctx.print(`version: ${report.version}`);
      ctx.print(`daemonSocket: ${report.daemon.socketPath}`);
      ctx.print(`daemonRunning: ${report.daemon.running ? "yes" : "no"}`);
      if (report.daemon.protocolVersion !== undefined) {
        ctx.print(`daemonProtocol: ${report.daemon.protocolVersion}`);
      }
      if (report.daemon.pid) {
        ctx.print(`daemonPid: ${report.daemon.pid}`);
      }
      if (report.daemon.activeTicket) {
        ctx.print(`activeTicket: ${report.daemon.activeTicket}`);
      }
      if (report.daemon.activeAction) {
        ctx.print(`activeAction: ${report.daemon.activeAction}`);
      }
      if (report.daemon.activeSince) {
        ctx.print(`activeSince: ${report.daemon.activeSince}`);
      }
      ctx.print(`queueDepth: ${report.daemon.queueDepth ?? 0}`);
      ctx.print(`mcpConnectTimeoutMs: ${report.config.mcpConnectTimeoutMs}`);
      ctx.print(`mcpToolTimeoutMs: ${report.config.mcpToolTimeoutMs}`);
      if (report.config.mcpTestToolTimeoutMs !== undefined) {
        ctx.print(`mcpTestToolTimeoutMs: ${report.config.mcpTestToolTimeoutMs}`);
      }
      if (report.entryModifiedAt) {
        ctx.print(`entryModifiedAt: ${report.entryModifiedAt}`);
      }
    },
  }),
  defineLocalCommand({
    name: "tools",
    description: "List available tools from the daemon-backed Xcode MCP session",
    run: async (ctx) => {
      await listToolsViaDaemon(ctx);
    },
  }),
  defineLocalCommand({
    name: "call",
    description: "Call a raw Xcode MCP tool through the daemon",
    args: [
      { name: "tool", source: "positional", type: "string", required: true },
      { name: "input", type: "json" },
    ],
    run: async (ctx, values) => {
      const toolName = String(values.tool);

      if (ctx.globalFlags.yes !== true) {
        const allowed = await ctx.confirm(`Run ${ctx.config.xcode.mcpServer}:${toolName}? [y/N] `);
        if (!allowed) {
          ctx.print("cancelled");
          return;
        }
      }

      await callToolViaDaemon(
        ctx,
        toolName,
        (values.input ?? {}) as Record<string, unknown>,
      );
    },
  }),
  defineLocalCommand({
    name: "job",
    description: "Inspect or control a queued build/test job ticket",
    args: [
      { name: "action", source: "positional", type: "string", required: true },
      { name: "ticket", source: "positional", type: "string" },
      { name: "request-key", type: "string" },
    ],
    run: async (ctx, values) => {
      const action = String(values.action);

      switch (action) {
        case "list":
          await listJobsViaDaemon(ctx);
          return;
        case "status":
          await printJobStatusViaDaemon(ctx, resolveJobLocator(values));
          return;
        case "wait":
          await waitForJobViaDaemon(ctx, resolveJobLocator(values));
          return;
        case "cancel":
          await cancelJobViaDaemon(ctx, resolveJobLocator(values));
          return;
        default:
          throw new Error(`Unknown job action '${action}'. Use list, status, wait, or cancel.`);
      }
    },
  }),
  defineLocalCommand({
    name: "daemon",
    description: "Manage the local xcodemcpcli daemon",
    args: [{ name: "action", source: "positional", type: "string", required: true }],
    run: async (ctx, values) => {
      const action = String(values.action);

      switch (action) {
        case "start": {
          await ensureDaemonRunning(ctx.config);
          await warmDaemonConnection(ctx.config);
          const status = await getDaemonStatus(ctx.config);
          ctx.print(JSON.stringify(status, null, 2));
          return;
        }
        case "status": {
          const status = await getDaemonStatus(ctx.config);
          ctx.print(JSON.stringify(status, null, 2));
          return;
        }
        case "stop": {
          const status = await stopDaemon(ctx.config);
          ctx.print(JSON.stringify(status, null, 2));
          return;
        }
        default:
          throw new Error(`Unknown daemon action '${action}'. Use start, status, or stop.`);
      }
    },
  }),
  defineLocalCommand({
    name: "daemon-run",
    description: "Internal daemon entrypoint",
    run: async () => {
      await startDaemonServer(config);
    },
  }),
];

const allCommands = [...builtins, ...config.commands];
const registry = new Map(allCommands.map((command) => [command.name, command]));

function printHelp(): void {
  console.log(`${config.name} ${config.version}`);
  console.log("");
  console.log("Usage:");
  console.log(`  ${config.name} <command> [args] [--json]`);
  console.log("");
  console.log("Commands:");
  for (const command of allCommands) {
    if (command.name !== "daemon-run") {
      console.log(`  ${command.name.padEnd(12)} ${command.description}`);
    }
  }
  console.log("");
  console.log("Global flags:");
  console.log("  --json               Print raw JSON output");
  console.log("  --refresh            Refresh the cached MCP tool list");
  console.log("  --yes                Skip confirmation prompts for raw tool calls");
  console.log("  --async              Enqueue build/launch/test work and return a job ticket immediately");
  console.log("  --request-key        Reuse an existing queued/running job for the same key");
  console.log("  --full-issues        Print all build/test issues instead of the compact summary");
  console.log("  --max-issues         Limit visible failures/tests in compact output (default: 5)");
  console.log("  --max-error-lines    Limit error lines per failed test in compact output (default: 3)");
  console.log("  --warnings           Warning display mode: none, count, or full (default: count)");
  console.log("");
  console.log("Examples:");
  console.log("  xcodemcpcli daemon start");
  console.log("  xcodemcpcli doctor");
  console.log("  xcodemcpcli init --scheme MyApp");
  console.log("  xcodemcpcli build");
  console.log("  xcodemcpcli launch");
  console.log("  xcodemcpcli tests classes --match MyFeatureTests");
  console.log("  xcodemcpcli build --async --request-key my-build");
  console.log("  xcodemcpcli job list");
  console.log("  xcodemcpcli job status <ticket>");
  console.log("  xcodemcpcli job status --request-key <key>");
  console.log("  xcodemcpcli job cancel <ticket>");
  console.log("  xcodemcpcli test AppTests/MyFeatureTests");
  console.log("  xcodemcpcli test --only-testing AppTests/MyFeatureTests/testExample");
  console.log("  xcodemcpcli call list_schemes --input '{\"projectPath\":\"/path/App.xcodeproj\"}'");
}

function printCommandHelp(commandName: string): void {
  switch (commandName) {
    case "init":
      console.log("Usage:");
      console.log("  xcodemcpcli init --scheme <name> [--project-path <path> | --workspace-path <path>]");
      console.log("  xcodemcpcli init --scheme <name> --output path/to/xcodemcpcli.config.json");
      console.log("");
      console.log("Behavior:");
      console.log("  Writes an xcodemcpcli.config.json file for the current Xcode project.");
      console.log("  If one .xcworkspace or .xcodeproj is found in the current directory, it is used automatically.");
      console.log("  Pass --force to overwrite an existing config file.");
      console.log("");
      console.log("Examples:");
      console.log("  xcodemcpcli init --scheme MyApp");
      console.log("  xcodemcpcli init --scheme MyApp --workspace-path ./MyApp.xcworkspace");
      console.log("  xcodemcpcli init --scheme MyApp --mcp-url http://127.0.0.1:3000/mcp");
      return;
    case "job":
      console.log("Usage:");
      console.log("  xcodemcpcli job list");
      console.log("  xcodemcpcli job status <ticket>");
      console.log("  xcodemcpcli job status --request-key <key>");
      console.log("  xcodemcpcli job wait <ticket>");
      console.log("  xcodemcpcli job wait --request-key <key>");
      console.log("  xcodemcpcli job cancel <ticket>");
      console.log("  xcodemcpcli job cancel --request-key <key>");
      console.log("");
      console.log("Notes:");
      console.log("  Use build --async, launch --async, or test --async to get a ticket.");
      console.log("  Use job list when you do not know the current ticket.");
      console.log("  Use --request-key to resolve the latest job for that key.");
      return;
    case "launch":
      console.log("Usage:");
      console.log("  xcodemcpcli launch [--async]");
      console.log("");
      console.log("Behavior:");
      console.log("  Runs a queued build, quits matching DerivedData app processes, then opens the newest built .app bundle.");
      console.log("");
      console.log("Examples:");
      console.log("  xcodemcpcli launch");
      console.log("  xcodemcpcli launch --async --request-key app-debug");
      return;
    case "test":
      console.log("Usage:");
      console.log("  xcodemcpcli test <selector> [--async]");
      console.log("  xcodemcpcli test --only-testing <selector> [--async]");
      console.log("");
      console.log("Notes:");
      console.log("");
      console.log("Examples:");
      console.log("  xcodemcpcli test AppTests/MyFeatureTests");
      console.log("  xcodemcpcli test AppTests/MyFeatureTests --async");
      return;
    case "build":
      console.log("Usage:");
      console.log("  xcodemcpcli build [--async]");
      console.log("");
      console.log("Notes:");
      console.log("");
      console.log("Examples:");
      console.log("  xcodemcpcli build");
      console.log("  xcodemcpcli build --async --request-key app-build");
      return;
    case "daemon":
      console.log("Usage:");
      console.log("  xcodemcpcli daemon start");
      console.log("  xcodemcpcli daemon status");
      console.log("  xcodemcpcli daemon stop");
      return;
    default:
      printHelp();
  }
}

async function buildDoctorReport(ctx: CliContext): Promise<DoctorReport> {
  const commandPath = await findCommandOnPath(ctx.config.name);
  const symlinkTarget = commandPath ? await tryReadlink(commandPath) : null;
  const resolvedPath = commandPath ? await tryRealpath(commandPath) : null;
  const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
  const entryModifiedAt = entryPath ? await getFileModifiedAt(entryPath) : null;
  const daemonStatus = await getDaemonStatus(ctx.config);
  const daemonRoot = path.resolve(ctx.config.xcode.daemonStateDir);

  return {
    name: ctx.config.name,
    version: ctx.config.version,
    commandPath,
    symlinkTarget,
    resolvedPath,
    entryPath,
    entryModifiedAt,
    cwd: process.cwd(),
    daemon: {
      running: daemonStatus.running,
      protocolVersion: daemonStatus.protocolVersion,
      pid: daemonStatus.pid,
      socketPath: daemonStatus.socketPath,
      stateDir: daemonRoot,
      pidPath: path.join(daemonRoot, "daemon.pid"),
      startLockPath: path.join(daemonRoot, "daemon.start.lock"),
      activeTicket: daemonStatus.activeTicket,
      activeAction: daemonStatus.activeAction,
      activeSince: daemonStatus.activeSince,
      queueDepth: daemonStatus.queueDepth ?? 0,
      mcpBusy: daemonStatus.mcpBusy ?? false,
      connectedServers: daemonStatus.connectedServers ?? [],
    },
    config: {
      projectPath: ctx.config.xcode.projectPath,
      workspacePath: ctx.config.xcode.workspacePath,
      scheme: ctx.config.xcode.scheme,
      configuration: ctx.config.xcode.configuration,
      derivedDataBasePath: ctx.config.xcode.derivedDataBasePath,
      mcpConnectTimeoutMs: ctx.config.xcode.mcpConnectTimeoutMs,
      mcpToolTimeoutMs: ctx.config.xcode.mcpToolTimeoutMs,
      mcpTestToolTimeoutMs: ctx.config.xcode.mcpTestToolTimeoutMs,
    },
  };
}

async function findCommandOnPath(commandName: string): Promise<string | null> {
  const pathValue = process.env.PATH;
  if (!pathValue) {
    return null;
  }

  for (const directory of pathValue.split(path.delimiter)) {
    if (!directory) {
      continue;
    }

    const candidate = path.join(directory, commandName);
    try {
      await access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }

  return null;
}

async function tryReadlink(filePath: string): Promise<string | null> {
  try {
    const fileStat = await lstat(filePath);
    if (!fileStat.isSymbolicLink()) {
      return null;
    }
    return await readlink(filePath);
  } catch {
    return null;
  }
}

async function tryRealpath(filePath: string): Promise<string | null> {
  try {
    return await realpath(filePath);
  } catch {
    return null;
  }
}

async function getFileModifiedAt(filePath: string): Promise<string | null> {
  try {
    const fileStat = await stat(filePath);
    return fileStat.mtime.toISOString();
  } catch {
    return null;
  }
}

async function executeCommand(
  def: CommandDef,
  ctx: CliContext,
  parsed: ParsedCli,
): Promise<void> {
  const values = resolveValues(def.args ?? [], parsed);

  if (def.kind === "local") {
    await def.run(ctx, values);
    return;
  }

  throw new Error(`Unsupported command kind '${def.kind}'.`);
}

function requiredString(value: unknown, name: string): string {
  if (typeof value === "string" && value.trim()) {
    return value;
  }

  throw new Error(`Missing required positional '${name}'.`);
}

function resolveJobLocator(values: ParsedValues): { ticket?: string; requestKey?: string } {
  const ticket =
    typeof values.ticket === "string" && values.ticket.trim() ? values.ticket.trim() : undefined;
  const requestKey =
    typeof values["request-key"] === "string" && values["request-key"].trim()
      ? values["request-key"].trim()
      : undefined;

  if (ticket && requestKey) {
    throw new Error("Pass either a ticket or --request-key, not both.");
  }

  if (!ticket && !requestKey) {
    throw new Error("Missing required positional 'ticket'.");
  }

  return { ticket, requestKey };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);

  if (argv.length === 0 || argv[0] === "--help") {
    printHelp();
    return;
  }

  if (argv[0] === "help") {
    if (argv[1]) {
      printCommandHelp(argv[1]);
      return;
    }

    printHelp();
    return;
  }

  const [commandName, ...rest] = argv;
  const parsed = parseTokens(rest);

  const command = registry.get(commandName);
  if (!command) {
    printHelp();
    throw new Error(`Unknown command '${commandName}'.`);
  }

  const ctx: CliContext = {
    config,
    print: (...data) => console.log(...data),
    error: (...data) => console.error(...data),
    confirm: askYesNo,
    globalFlags: parsed.flags,
  };

  if (parsed.flags.help === true) {
    printCommandHelp(commandName);
    return;
  }

  await executeCommand(command, ctx, parsed);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
