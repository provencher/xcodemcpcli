import { readdir, readFile, stat } from "node:fs/promises";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import type {
  CliConfig,
  CliContext,
  ParsedValues,
  ToolResultContentItem,
  ToolResultLike,
  XcodeExecutionReport,
  XcodeInvocationOptions,
} from "./types.js";
import type { McpManager, ToolInfo } from "./mcp.js";

export type XcodeAction = "build" | "test" | "launch";
type McpRoutedAction = Exclude<XcodeAction, "launch">;

interface RouteOutcome {
  route: "mcp";
  result: ToolResultLike;
}

interface BuiltAppCandidate {
  appPath: string;
  executablePath: string;
  modifiedAtMs: number;
  nameScore: number;
}

interface ProcessMatch {
  pid: number;
  command: string;
}

interface SpawnResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface XcodeExecutionContext {
  config: CliConfig;
  mcp: McpManager;
  globalFlags: Record<string, unknown>;
  log: (message: string) => void;
}

const TOOL_NAME_HINTS: Record<McpRoutedAction, string[]> = {
  build: ["build", "macos_build", "macos.build", "build_macos"],
  test: ["test", "macos_test", "macos.test", "test_macos"],
};

const TOOL_DESCRIPTION_HINTS: Record<McpRoutedAction, string[]> = {
  build: ["build macos", "build mac os", "macos build", "build macos app"],
  test: ["test macos", "test mac os", "macos test", "test macos target"],
};


const DEFAULT_MAX_ISSUES = 5;
const DEFAULT_MAX_ERROR_LINES = 3;

type WarningMode = "none" | "count" | "full";

interface RenderOptions {
  fullIssues: boolean;
  maxIssues: number;
  maxErrorLines: number;
  warningMode: WarningMode;
}

export async function executeXcodeCommand(
  ctx: CliContext,
  action: XcodeAction,
  values: ParsedValues,
): Promise<void> {
  if (!ctx.mcp) {
    throw new Error("MCP manager is required to execute Xcode commands directly.");
  }

  const report = await invokeXcodeCommand(
    {
      config: ctx.config,
      mcp: ctx.mcp,
      globalFlags: ctx.globalFlags,
      log: (message) => ctx.error(message),
    },
    action,
    values,
  );

  renderToolResult(ctx, report.result);
  if (report.result.isError) {
    process.exitCode = 1;
  }
}

export async function invokeXcodeCommand(
  ctx: XcodeExecutionContext,
  action: XcodeAction,
  values: ParsedValues,
): Promise<XcodeExecutionReport> {
  const options = resolveInvocationOptions(ctx, action, values);

  const report = action === "launch"
    ? await invokeBuildThenLocalLaunch(ctx, options)
    : await invokeRoutedXcodeAction(ctx, action, options);

  for (const message of report.logs) {
    ctx.log(message);
  }

  return report;
}

async function invokeRoutedXcodeAction(
  ctx: XcodeExecutionContext,
  action: McpRoutedAction,
  options: XcodeInvocationOptions,
): Promise<XcodeExecutionReport> {
  const logs: string[] = [];
  const outcome = await runViaMcp(ctx, action, options);

  logs.push(`Route: mcp (${ctx.config.servers[ctx.config.xcode.mcpServer]?.transport ?? "stdio"})`);

  return {
    route: outcome.route,
    result: outcome.result,
    logs,
  };
}

export function validateXcodeCommandInput(
  ctx: Pick<XcodeExecutionContext, "config" | "globalFlags">,
  action: XcodeAction,
  values: ParsedValues,
): void {
  resolveInvocationOptions(ctx, action, values);
}

export function resolveDerivedDataPath(basePath: string): string {
  return path.resolve(basePath);
}


async function invokeBuildThenLocalLaunch(
  ctx: XcodeExecutionContext,
  options: XcodeInvocationOptions,
): Promise<XcodeExecutionReport> {
  const buildStartedAt = Date.now();
  const buildReport = await invokeRoutedXcodeAction(ctx, "build", options);
  const logs = [...buildReport.logs];

  if (isFailedBuildOrToolResult(buildReport.result)) {
    logs.push("Build phase failed; skipping local app launch.");
    return {
      ...buildReport,
      result: {
        ...buildReport.result,
        isError: true,
      },
      logs,
    };
  }

  const launchOutcome = await launchLatestBuiltApp(ctx, options, buildReport.result, buildStartedAt);
  logs.push(...launchOutcome.logs);

  return {
    route: buildReport.route,
    result: launchOutcome.result,
    logs,
  };
}

async function launchLatestBuiltApp(
  ctx: XcodeExecutionContext,
  options: XcodeInvocationOptions,
  buildResult: ToolResultLike,
  buildStartedAt: number,
): Promise<{ result: ToolResultLike; logs: string[] }> {
  let app = await findBuiltAppFromResult(buildResult, options);
  let appSource = "MCP build result";
  if (!app) {
    app = await findBuiltAppFromLatestBuildLog(ctx, options, buildStartedAt);
    appSource = "MCP build log";
  }
  if (!app) {
    app = await findLatestBuiltApp(options, { modifiedAfterMs: buildStartedAt });
    appSource = "DerivedData scan";
  }

  if (!app) {
    return {
      logs: [
        `Local launch skipped: no .app bundle named '${options.scheme}.app' was found under DerivedData after the build.`,
      ],
      result: launchErrorResult(
        "Launch failed.",
        `No .app bundle was found for scheme '${options.scheme}' under the configured or Xcode DerivedData products directories.`,
      ),
    };
  }

  const terminated = await terminateExistingBuiltAppProcesses(app, options);
  const openResult = await spawnText(resolveAppLaunchCommand(), [app.appPath]);
  const logs = [
    `Local launch app: ${app.appPath}`,
    `Local launch app source: ${appSource}`,
    ...(appSource === "DerivedData scan" && app.modifiedAtMs < buildStartedAt
      ? ["Local launch note: selected app predates this launch build because no fresher matching app bundle was found."]
      : []),
    ...(terminated.length > 0
      ? [`Terminated existing DerivedData app process${terminated.length === 1 ? "" : "es"}: ${terminated.join(", ")}.`]
      : []),
    `Route: local launch (${resolveAppLaunchCommand()})`,
  ];

  if (openResult.code !== 0) {
    const message = openResult.stderr || openResult.stdout || `open exited with code ${openResult.code}`;
    return {
      logs,
      result: launchErrorResult("Launch failed.", message, app.appPath),
    };
  }

  return {
    logs,
    result: {
      isError: false,
      structuredContent: {
        buildResult: "Launch succeeded.",
        appPath: app.appPath,
        terminatedProcessIds: terminated,
      },
      content: [
        {
          type: "text",
          text: `Launched ${app.appPath}`,
        },
      ],
    },
  };
}

function launchErrorResult(buildResult: string, message: string, appPath?: string): ToolResultLike {
  return {
    isError: true,
    structuredContent: {
      buildResult,
      ...(appPath ? { appPath } : {}),
      errors: [
        {
          classification: "error",
          message,
          ...(appPath ? { filePath: appPath } : {}),
        },
      ],
    },
    content: [
      {
        type: "text",
        text: message,
      },
    ],
  };
}

function isFailedBuildOrToolResult(result: ToolResultLike): boolean {
  if (result.isError) {
    return true;
  }

  const structured = asRecord(result.structuredContent);
  if (!structured || !("buildResult" in structured)) {
    return false;
  }

  return isErrorResult(structured);
}

function resolveInvocationOptions(
  ctx: Pick<XcodeExecutionContext, "config" | "globalFlags">,
  action: XcodeAction,
  values: ParsedValues,
): XcodeInvocationOptions {
  const scheme = stringValue(values.scheme) ?? ctx.config.xcode.scheme;
  if (!scheme) {
    throw new Error(missingSchemeMessage());
  }

  const projectPath = stringValue(values["project-path"]) ?? ctx.config.xcode.projectPath;
  const workspacePath = stringValue(values["workspace-path"]) ?? ctx.config.xcode.workspacePath;
  validateProjectWorkspaceSelection(projectPath, workspacePath);

  const derivedDataBasePath =
    stringValue(values["derived-data-path"]) ?? ctx.config.xcode.derivedDataBasePath;

  const extraArgs = buildExtraArgs(ctx, action, values);
  const onlyTesting = selectorList(values["selector"], values["only-testing"]);
  const skipTesting = stringList(values["skip-testing"]);

  if (action === "test" && onlyTesting.length === 0) {
    throw new Error("Scoped testing is required. Pass a selector or --only-testing <TestClass[/testMethod]>.");
  }

  return {
    scheme,
    configuration: stringValue(values.configuration) ?? ctx.config.xcode.configuration,
    tabIdentifier: stringValue(values["tab-identifier"]) ?? ctx.config.xcode.tabIdentifier,
    projectPath,
    workspacePath,
    derivedDataPath: resolveDerivedDataPath(derivedDataBasePath),
    arch: stringValue(values.arch),
    extraArgs,
    onlyTesting,
    skipTesting,
  };
}

function missingSchemeMessage(): string {
  return "Missing Xcode scheme. Pass --scheme <name>, set XCODEMCPCLI_SCHEME, or add scheme to xcodemcpcli.config.json.";
}

function validateProjectWorkspaceSelection(projectPath?: string, workspacePath?: string): void {
  if (projectPath && workspacePath) {
    throw new Error("Provide either --project-path or --workspace-path, not both.");
  }
}

function buildExtraArgs(
  ctx: Pick<XcodeExecutionContext, "config">,
  action: XcodeAction,
  values: ParsedValues,
): string[] {
  const extraArgs: string[] = [];

  if (ctx.config.xcode.clonedSourcePackagesDirPath) {
    extraArgs.push(
      "-clonedSourcePackagesDirPath",
      ctx.config.xcode.clonedSourcePackagesDirPath,
    );
  }

  extraArgs.push("-skipPackageUpdates");

  for (const selector of selectorList(values["selector"], values["only-testing"])) {
    extraArgs.push(`-only-testing:${selector}`);
  }

  for (const selector of stringList(values["skip-testing"])) {
    extraArgs.push(`-skip-testing:${selector}`);
  }

  const userArgs = values["extra-arg"];
  if (Array.isArray(userArgs)) {
    for (const value of userArgs) {
      extraArgs.push(String(value));
    }
  } else if (typeof userArgs === "string") {
    extraArgs.push(userArgs);
  }

  return extraArgs;
}

async function runViaMcp(
  ctx: XcodeExecutionContext,
  action: McpRoutedAction,
  options: XcodeInvocationOptions,
): Promise<RouteOutcome> {
  const server = ctx.config.xcode.mcpServer;
  const tool = await resolveMcpTool(ctx, action);

  if (!tool) {
    throw new Error(`Unable to resolve a macOS '${action}' tool on MCP server '${server}'.`);
  }

  const invocationStartedAt = Date.now();
  let resolvedOptions = options;
  if (toolSupportsTabIdentifier(tool) && !options.tabIdentifier) {
    const resolvedTab = await resolvePreferredTabIdentifier(ctx, server, options);
    if (resolvedTab) {
      ctx.log(`Using tabIdentifier '${resolvedTab}' for MCP ${action} run.`);
      resolvedOptions = { ...options, tabIdentifier: resolvedTab };
    }
  }

  let result: ToolResultLike;
  if (shouldSplitMcpTestRequest(action, tool.name, resolvedOptions)) {
    ctx.log(
      `Splitting ${resolvedOptions.onlyTesting?.length ?? 0} selectors into sequential MCP test calls.`,
    );
    result = await runSplitMcpTests(ctx, server, tool, resolvedOptions);
  } else {
    result = await callMcpXcodeTool(ctx, server, tool, action, resolvedOptions);
  }

  const maxStaleRetries = 3;
  const staleRetryDelayMs = 2000;
  for (let attempt = 0; attempt < maxStaleRetries; attempt++) {
    if (!(await isStaleMcpResult(result, invocationStartedAt))) {
      break;
    }

    if (attempt > 0) {
      ctx.log(`Waiting ${staleRetryDelayMs}ms before retry ${attempt + 1}/${maxStaleRetries}...`);
      await new Promise((resolve) => setTimeout(resolve, staleRetryDelayMs));
    }

    ctx.log(`Retrying MCP '${action}' (attempt ${attempt + 1}/${maxStaleRetries}) because the returned result is stale or from a previous cancelled action.`);
    result = await callMcpXcodeTool(ctx, server, tool, action, resolvedOptions);
  }

  if (isCancelledBuildResult(result)) {
    throw new Error(
      "Xcode returned a cancelled state after multiple retries. "
      + "This usually means Xcode is reporting the result of a previously cancelled action rather than running a new one. "
      + "Try triggering the action directly in Xcode first, then retry.",
    );
  }

  result = await enrichMcpResultWithBuildLog(ctx, action, resolvedOptions, result);

  return {
    route: "mcp",
    result,
  };
}

function isRunSomeTestsTool(toolName: string): boolean {
  return toolName === "RunSomeTests";
}

function toolSupportsTabIdentifier(tool: ToolInfo): boolean {
  const properties = getSchemaProperties(tool.inputSchema);
  return properties.has("tabIdentifier")
    || properties.has("tab-identifier")
    || properties.has("tab_identifier");
}

function shouldSplitMcpTestRequest(
  action: XcodeAction,
  toolName: string,
  options: XcodeInvocationOptions,
): boolean {
  return action === "test"
    && isRunSomeTestsTool(toolName)
    && (options.onlyTesting?.length ?? 0) > 1;
}

async function callMcpXcodeTool(
  ctx: XcodeExecutionContext,
  server: string,
  tool: ToolInfo,
  action: XcodeAction,
  options: XcodeInvocationOptions,
): Promise<ToolResultLike> {
  const timeoutMs = getMcpToolTimeoutMs(ctx, action);
  let result = (await ctx.mcp.callTool(
    server,
    tool.name,
    shapeToolInput(tool, options),
    timeoutMs,
  )) as ToolResultLike;

  if (action === "test" && result.isError) {
    const retriedOptions = retryOptionsWithSelectorParens(options, result);
    if (retriedOptions) {
      ctx.log("Retrying MCP 'test' with () appended to the selector method.");
      result = (await ctx.mcp.callTool(
        server,
        tool.name,
        shapeToolInput(tool, retriedOptions),
        timeoutMs,
      )) as ToolResultLike;
    }
  }

  if (result.isError && !options.tabIdentifier) {
    const tabIdentifier = extractRequiredTabIdentifier(result);
    if (tabIdentifier) {
      ctx.log(`Retrying MCP '${action}' with tabIdentifier '${tabIdentifier}'.`);
      result = (await ctx.mcp.callTool(
        server,
        tool.name,
        shapeToolInput(tool, { ...options, tabIdentifier }),
        timeoutMs,
      )) as ToolResultLike;
    }
  }

  return result;
}

function getMcpToolTimeoutMs(
  ctx: XcodeExecutionContext,
  action: XcodeAction,
): number {
  if (action === "test") {
    return ctx.config.xcode.mcpTestToolTimeoutMs ?? ctx.config.xcode.mcpToolTimeoutMs;
  }

  return ctx.config.xcode.mcpToolTimeoutMs;
}

function retryOptionsWithSelectorParens(
  options: XcodeInvocationOptions,
  result: ToolResultLike,
): XcodeInvocationOptions | null {
  if (!isTestSelectorResolutionError(extractToolText(result) ?? "")) {
    return null;
  }

  const selectors = options.onlyTesting ?? [];
  if (selectors.length === 0) {
    return null;
  }

  const updatedSelectors = selectors.map(appendMethodParensToSelector);
  const changed = updatedSelectors.some((selector, index) => selector !== selectors[index]);
  if (!changed) {
    return null;
  }

  return {
    ...options,
    onlyTesting: updatedSelectors,
  };
}

function appendMethodParensToSelector(selector: string): string {
  const slashIndex = selector.indexOf("/");
  if (slashIndex === -1) {
    return selector;
  }

  const target = selector.slice(0, slashIndex);
  const identifier = selector.slice(slashIndex + 1);
  if (!identifier || identifier.endsWith(")")) {
    return selector;
  }

  const methodIndex = identifier.lastIndexOf("/");
  if (methodIndex === -1) {
    return selector;
  }

  const className = identifier.slice(0, methodIndex);
  const methodName = identifier.slice(methodIndex + 1);
  if (!methodName || methodName.endsWith(")")) {
    return selector;
  }

  return `${target}/${className}/${methodName}()`;
}

async function runSplitMcpTests(
  ctx: XcodeExecutionContext,
  server: string,
  tool: ToolInfo,
  options: XcodeInvocationOptions,
): Promise<ToolResultLike> {
  const selectors = options.onlyTesting ?? [];
  const results: ToolResultLike[] = [];

  for (const selector of selectors) {
    const result = await callMcpXcodeTool(
      ctx,
      server,
      tool,
      "test",
      {
        ...options,
        onlyTesting: [selector],
      },
    );
    results.push(await enrichMcpResultWithBuildLog(ctx, "test", {
      ...options,
      onlyTesting: [selector],
    }, result));
  }

  return mergeSplitTestResults(results);
}

function mergeSplitTestResults(results: ToolResultLike[]): ToolResultLike {
  if (results.length === 0) {
    return {
      isError: true,
      content: [{ type: "text", text: "No MCP test results were returned." }],
    };
  }

  if (results.length === 1) {
    return results[0];
  }

  const structuredResults = results
    .map((result) => asRecord(result.structuredContent))
    .filter((item): item is Record<string, unknown> => Boolean(item));

  if (structuredResults.length !== results.length) {
    return {
      isError: results.some((result) => result.isError),
      content: results.flatMap((result) => result.content ?? []),
    };
  }

  const mergedCounts: Record<string, number> = {};
  const mergedResults: Array<Record<string, unknown>> = [];
  const fullSummaryPaths: string[] = [];
  const buildLogPaths: string[] = [];
  const buildLogEntries: Array<Record<string, unknown>> = [];

  for (const structured of structuredResults) {
    const counts = asRecord(structured.counts);
    if (counts) {
      for (const [key, value] of Object.entries(counts)) {
        mergedCounts[key] = (mergedCounts[key] ?? 0) + numberValue(value);
      }
    }

    if (Array.isArray(structured.results)) {
      mergedResults.push(...structured.results.filter(
        (item): item is Record<string, unknown> => Boolean(asRecord(item)),
      ));
    }

    const fullSummaryPath = stringValue(structured.fullSummaryPath);
    if (fullSummaryPath) {
      fullSummaryPaths.push(fullSummaryPath);
    }

    const buildLogPath = stringValue(structured.buildLogPath);
    if (buildLogPath) {
      buildLogPaths.push(buildLogPath);
    }

    if (Array.isArray(structured.buildLogEntries)) {
      buildLogEntries.push(...structured.buildLogEntries.filter(
        (item): item is Record<string, unknown> => Boolean(asRecord(item)),
      ));
    }
  }

  const uniqueSummaryPaths = [...new Set(fullSummaryPaths)];
  const uniqueBuildLogPaths = [...new Set(buildLogPaths)];

  return {
    isError: results.some((result) => result.isError),
    structuredContent: {
      summary: `${mergedCounts.total ?? mergedResults.length} tests processed across ${results.length} MCP runs.`,
      schemeName: structuredResults.find((item) => typeof item.schemeName === "string")?.schemeName,
      activeTestPlanName: structuredResults.find((item) => typeof item.activeTestPlanName === "string")?.activeTestPlanName,
      counts: mergedCounts,
      results: mergedResults,
      truncated: structuredResults.some((item) => item.truncated === true),
      totalResults: mergedResults.length,
      ...(uniqueSummaryPaths.length === 1 ? { fullSummaryPath: uniqueSummaryPaths[0] } : {}),
      ...(uniqueSummaryPaths.length > 1 ? { fullSummaryPaths: uniqueSummaryPaths } : {}),
      ...(buildLogEntries.length > 0 ? { buildLogEntries } : {}),
      ...(uniqueBuildLogPaths.length === 1 ? { buildLogPath: uniqueBuildLogPaths[0] } : {}),
      ...(uniqueBuildLogPaths.length > 1 ? { buildLogPaths: uniqueBuildLogPaths } : {}),
    },
    content: results.flatMap((result) => result.content ?? []),
  };
}

async function resolvePreferredTabIdentifier(
  ctx: XcodeExecutionContext,
  server: string,
  options: Pick<XcodeInvocationOptions, "projectPath" | "workspacePath">,
): Promise<string | null> {
  try {
    const result = (await ctx.mcp.callTool(server, "XcodeListWindows", {})) as ToolResultLike;
    const tabs = parseXcodeWindowTabs(result);
    if (tabs.length === 0) {
      return null;
    }

    const preferredPaths = [
      options.workspacePath,
      options.projectPath,
      ctx.config.xcode.workspacePath,
      ctx.config.xcode.projectPath,
    ]
      .map((value) => normalizeComparablePath(value))
      .filter((value): value is string => Boolean(value));

    for (const preferredPath of preferredPaths) {
      const exact = tabs.find((tab) => normalizeComparablePath(tab.workspacePath) === preferredPath);
      if (exact) {
        return exact.tabIdentifier;
      }
    }

    return tabs[0]?.tabIdentifier ?? null;
  } catch {
    return null;
  }
}

function parseXcodeWindowTabs(result: ToolResultLike): Array<{ tabIdentifier: string; workspacePath?: string }> {
  const structured = asRecord(result.structuredContent);
  const text = stringValue(structured?.message) ?? extractToolText(result) ?? "";
  const tabs: Array<{ tabIdentifier: string; workspacePath?: string }> = [];

  for (const line of text.split("\n")) {
    const tabMatch = line.match(/tabIdentifier:\s*([^,\s]+)/);
    if (!tabMatch) {
      continue;
    }
    const workspaceMatch = line.match(/workspacePath:\s*(.+?)\s*$/);
    tabs.push({
      tabIdentifier: tabMatch[1],
      workspacePath: workspaceMatch?.[1]?.trim(),
    });
  }

  return tabs;
}

function normalizeComparablePath(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? path.resolve(value).toLowerCase() : null;
}

function parseTestSelectors(selectors: string[]): Array<{ targetName: string; testIdentifier: string }> {
  return selectors.map((selector) => {
    const slashIndex = selector.indexOf("/");
    if (slashIndex === -1) {
      // No slash: treat the whole thing as targetName with empty identifier (run whole target)
      return { targetName: selector, testIdentifier: selector };
    }
    return {
      targetName: selector.slice(0, slashIndex),
      testIdentifier: selector.slice(slashIndex + 1),
    };
  });
}

async function resolveMcpTool(
  ctx: XcodeExecutionContext,
  action: McpRoutedAction,
): Promise<ToolInfo | null> {
  const server = ctx.config.xcode.mcpServer;
  const tools = await ctx.mcp.listTools(server, ctx.globalFlags.refresh === true);
  const hint = ctx.config.xcode.toolHints[action];

  if (hint) {
    const exact = tools.find((tool) => tool.name === hint);
    if (exact) {
      return exact;
    }
  }

  const scored = tools
    .map((tool) => ({ tool, score: scoreTool(tool, action, hint) }))
    .filter((item) => item.score > 0)
    .sort((left, right) => right.score - left.score);

  return scored[0]?.tool ?? null;
}

function scoreTool(tool: ToolInfo, action: McpRoutedAction, hint?: string): number {
  const normalizedName = normalizeText(tool.name);
  const normalizedTitle = normalizeText(tool.title);
  const normalizedDescription = normalizeText(tool.description);
  let score = 0;

  if (hint && tool.name === hint) {
    score += 100;
  }

  for (const candidate of TOOL_NAME_HINTS[action]) {
    if (normalizedName === normalizeText(candidate)) {
      score += 40;
    }
    if (normalizedName.includes(normalizeText(candidate))) {
      score += 20;
    }
  }

  if (normalizedName.startsWith(action)) {
    score += 15;
  } else if (normalizedName.includes(action)) {
    score += 10;
  }

  // Deprioritize read-only/query tools (e.g. GetBuildLog, ListWindows) that happen
  // to contain the action keyword but are not the action themselves.
  if (/^(get|list|read|show|fetch)/.test(normalizedName)) {
    score -= 20;
  }

  if (normalizedName.includes("macos")) {
    score += 10;
  }

  for (const text of [normalizedTitle, normalizedDescription]) {
    if (!text) {
      continue;
    }

    for (const candidate of TOOL_DESCRIPTION_HINTS[action]) {
      if (text.includes(candidate)) {
        score += 25;
      }
    }
  }

  return score;
}

function shapeToolInput(
  tool: ToolInfo,
  options: XcodeInvocationOptions,
): Record<string, unknown> {
  // RunSomeTests uses a completely different input schema: tabIdentifier + tests[] array.
  if (isRunSomeTestsTool(tool.name)) {
    return shapeRunSomeTestsInput(options);
  }

  const schemaProperties = getSchemaProperties(tool.inputSchema);

  const canonical: Record<string, unknown> = {
    scheme: options.scheme,
    configuration: options.configuration,
    tabIdentifier: options.tabIdentifier,
    projectPath: options.projectPath,
    workspacePath: options.workspacePath,
    derivedDataPath: options.derivedDataPath,
    arch: options.arch,
    extraArgs: options.extraArgs,
  };

  const aliases: Record<string, string[]> = {
    scheme: ["scheme"],
    configuration: ["configuration"],
    tabIdentifier: ["tabIdentifier", "tab-identifier", "tab_identifier"],
    projectPath: ["projectPath", "project-path", "project_path"],
    workspacePath: ["workspacePath", "workspace-path", "workspace_path"],
    derivedDataPath: ["derivedDataPath", "derived-data-path", "derived_data_path"],
    arch: ["arch"],
    extraArgs: ["extraArgs", "extra-args", "extra_args"],
  };

  const input: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(canonical)) {
    if (value === undefined) {
      continue;
    }

    const propertyName = resolveSchemaPropertyName(schemaProperties, aliases[key] ?? [key]);
    if (propertyName) {
      input[propertyName] = value;
    }
  }

  return input;
}

function shapeRunSomeTestsInput(options: XcodeInvocationOptions): Record<string, unknown> {
  const tests = parseTestSelectors(options.onlyTesting ?? []);
  const input: Record<string, unknown> = { tests };
  if (options.tabIdentifier) {
    input.tabIdentifier = options.tabIdentifier;
  }
  return input;
}

function getSchemaProperties(inputSchema: unknown): Set<string> {
  if (!inputSchema || typeof inputSchema !== "object") {
    return new Set();
  }

  const properties = (inputSchema as { properties?: Record<string, unknown> }).properties;
  return new Set(properties ? Object.keys(properties) : []);
}

function resolveSchemaPropertyName(
  properties: Set<string>,
  candidates: string[],
): string | undefined {
  for (const candidate of candidates) {
    if (properties.has(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

async function spawnText(command: string, args: string[]): Promise<SpawnResult> {
  return new Promise<SpawnResult>((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });

    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        code: code ?? 0,
        stdout,
        stderr,
      });
    });
  });
}

async function spawnJsonTool(command: string, args: string[]): Promise<ToolResultLike> {
  const result = await spawnText(command, args);
  const trimmedStdout = result.stdout.trim();
  const trimmedStderr = result.stderr.trim();

  if (trimmedStdout) {
    try {
      const parsed = JSON.parse(trimmedStdout) as ToolResultLike;
      if (result.code && !parsed.isError) {
        parsed.isError = true;
      }
      if (trimmedStderr) {
        parsed.content = [...(parsed.content ?? []), { type: "text", text: trimmedStderr }];
      }
      return parsed;
    } catch {
      // Fall through to wrapping plain text output.
    }
  }

  return {
    isError: result.code !== 0,
    content: [
      ...(trimmedStdout ? [{ type: "text", text: trimmedStdout }] : []),
      ...(trimmedStderr ? [{ type: "text", text: trimmedStderr }] : []),
    ],
  };
}

async function findBuiltAppFromResult(
  result: ToolResultLike,
  options: XcodeInvocationOptions,
): Promise<BuiltAppCandidate | null> {
  return findBestBuiltAppFromPaths(collectAppPathsFromValue(result.structuredContent), options);
}

async function findBuiltAppFromLatestBuildLog(
  ctx: XcodeExecutionContext,
  options: XcodeInvocationOptions,
  buildStartedAt: number,
): Promise<BuiltAppCandidate | null> {
  const tabIdentifier = options.tabIdentifier
    ?? await resolvePreferredTabIdentifier(ctx, ctx.config.xcode.mcpServer, options);
  if (!tabIdentifier) {
    return null;
  }

  try {
    const logResult = (await ctx.mcp.callTool(ctx.config.xcode.mcpServer, "GetBuildLog", {
      tabIdentifier,
      severity: "error",
    })) as ToolResultLike;
    const structured = asRecord(logResult.structuredContent);
    const fullLogPath = stringValue(structured?.fullLogPath);
    if (!fullLogPath) {
      return findBuiltAppFromResult(logResult, options);
    }

    const logText = await readFile(fullLogPath, "utf8");
    return findBestBuiltAppFromPaths(collectAppPathsFromString(logText), options, {
      modifiedAfterMs: buildStartedAt,
    });
  } catch {
    return null;
  }
}

async function findBestBuiltAppFromPaths(
  appPaths: string[],
  options: Pick<XcodeInvocationOptions, "configuration" | "scheme">,
  constraints: { modifiedAfterMs?: number } = {},
): Promise<BuiltAppCandidate | null> {
  const candidates: BuiltAppCandidate[] = [];
  for (const appPath of appPaths) {
    const candidate = await buildAppCandidate(appPath, options);
    if (candidate) {
      candidates.push(candidate);
    }
  }

  sortBuiltAppCandidates(candidates, constraints);
  return candidates[0] ?? null;
}

function collectAppPathsFromValue(value: unknown, paths = new Set<string>()): string[] {
  if (typeof value === "string") {
    for (const appPath of collectAppPathsFromString(value)) {
      paths.add(path.resolve(appPath));
    }
    return [...paths];
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      collectAppPathsFromValue(item, paths);
    }
    return [...paths];
  }

  const record = asRecord(value);
  if (record) {
    for (const item of Object.values(record)) {
      collectAppPathsFromValue(item, paths);
    }
  }

  return [...paths];
}

function collectAppPathsFromString(value: string): string[] {
  const paths = new Set<string>();
  for (const match of value.matchAll(/\/(?:\\ |[^\s])+?\.app/g)) {
    const appPath = match[0].replace(/\\ /g, " ");
    if (path.isAbsolute(appPath)) {
      paths.add(path.resolve(appPath));
    }
  }
  return [...paths];
}

async function findLatestBuiltApp(
  options: XcodeInvocationOptions,
  constraints: { modifiedAfterMs?: number } = {},
): Promise<BuiltAppCandidate | null> {
  const roots = await resolveProductSearchRoots(options);
  const candidates: BuiltAppCandidate[] = [];

  for (const root of roots) {
    candidates.push(...await collectBuiltAppCandidates(root, options, 0));
  }

  sortBuiltAppCandidates(candidates, constraints);

  return candidates[0] ?? null;
}

function sortBuiltAppCandidates(
  candidates: BuiltAppCandidate[],
  constraints: { modifiedAfterMs?: number } = {},
): void {
  candidates.sort((left, right) => {
    const leftFresh = constraints.modifiedAfterMs !== undefined && left.modifiedAtMs >= constraints.modifiedAfterMs ? 1 : 0;
    const rightFresh = constraints.modifiedAfterMs !== undefined && right.modifiedAtMs >= constraints.modifiedAfterMs ? 1 : 0;
    if (leftFresh !== rightFresh) {
      return rightFresh - leftFresh;
    }
    if (left.nameScore !== right.nameScore) {
      return right.nameScore - left.nameScore;
    }
    return right.modifiedAtMs - left.modifiedAtMs;
  });
}

async function resolveProductSearchRoots(options: XcodeInvocationOptions): Promise<string[]> {
  const configuredProductsRoot = path.join(options.derivedDataPath, "Build", "Products");
  const roots = [configuredProductsRoot];
  const defaultDerivedDataRoot = path.join(os.homedir(), "Library", "Developer", "Xcode", "DerivedData");
  const relevantDefaultDerivedDataPrefixes = defaultDerivedDataFolderPrefixes(options);

  try {
    const entries = await readdir(defaultDerivedDataRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (
        entry.isDirectory()
        && relevantDefaultDerivedDataPrefixes.some((prefix) => entry.name.startsWith(`${prefix}-`))
      ) {
        roots.push(path.join(defaultDerivedDataRoot, entry.name, "Build", "Products"));
      }
    }
  } catch {
    // The configured DerivedData directory is enough for daemon-driven builds.
  }

  return [...new Set(roots.map((root) => path.resolve(root)))];
}

function defaultDerivedDataFolderPrefixes(
  options: Pick<XcodeInvocationOptions, "projectPath" | "scheme" | "workspacePath">,
): string[] {
  const projectOrWorkspaceName = path.basename(
    options.workspacePath ?? options.projectPath ?? "",
    path.extname(options.workspacePath ?? options.projectPath ?? ""),
  );

  return [...new Set([projectOrWorkspaceName, options.scheme].filter((value): value is string => Boolean(value)))];
}

async function collectBuiltAppCandidates(
  directory: string,
  options: Pick<XcodeInvocationOptions, "configuration" | "scheme">,
  depth: number,
): Promise<BuiltAppCandidate[]> {
  if (depth > 5) {
    return [];
  }

  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }

  const candidates: BuiltAppCandidate[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }

    const child = path.join(directory, entry.name);
    if (entry.name === `${options.scheme}.app`) {
      const candidate = await buildAppCandidate(child, options);
      if (candidate) {
        candidates.push(candidate);
      }
      continue;
    }

    if (entry.name.endsWith(".app")) {
      continue;
    }

    candidates.push(...await collectBuiltAppCandidates(child, options, depth + 1));
  }

  return candidates;
}

async function buildAppCandidate(
  appPath: string,
  options: Pick<XcodeInvocationOptions, "configuration" | "scheme">,
): Promise<BuiltAppCandidate | null> {
  const appName = path.basename(appPath, ".app");
  const executablePath = path.join(appPath, "Contents", "MacOS", appName);
  const appInfo = await tryStat(appPath);
  if (!appInfo) {
    return null;
  }

  const executableInfo = await tryStat(executablePath);
  const modifiedAtMs = Math.max(appInfo.mtimeMs, executableInfo?.mtimeMs ?? 0, await collectMaxModifiedAtMs(appPath));
  const configuration = options.configuration ?? "Debug";
  const normalizedAppPath = appPath.split(path.sep).join("/");
  let nameScore = 0;
  if (appName === options.scheme) {
    nameScore += 1000;
  }
  if (normalizedAppPath.includes(`/Build/Products/${configuration}/`)) {
    nameScore += 100;
  }

  return {
    appPath,
    executablePath,
    modifiedAtMs,
    nameScore,
  };
}

async function terminateExistingBuiltAppProcesses(
  app: BuiltAppCandidate,
  options: Pick<XcodeInvocationOptions, "derivedDataPath" | "scheme">,
): Promise<number[]> {
  const matches = await findBuiltAppProcesses(app, options);
  const pids = matches
    .map((match) => match.pid)
    .filter((pid) => pid !== process.pid);

  if (pids.length === 0) {
    return [];
  }

  for (const pid of pids) {
    sendSignal(pid, "SIGTERM");
  }
  await waitForPidsToExit(pids, 2500);

  const remaining = await filterLivePids(pids);
  for (const pid of remaining) {
    sendSignal(pid, "SIGKILL");
  }
  await waitForPidsToExit(remaining, 1000);

  return pids;
}

async function findBuiltAppProcesses(
  app: BuiltAppCandidate,
  options: Pick<XcodeInvocationOptions, "derivedDataPath" | "scheme">,
): Promise<ProcessMatch[]> {
  const ps = await spawnText("/bin/ps", ["-axo", "pid=,command="]);
  if (ps.code !== 0) {
    return [];
  }

  const appName = path.basename(app.appPath);
  const executableName = path.basename(app.executablePath);
  const derivedDataPath = path.resolve(options.derivedDataPath);
  const selectedExecutablePath = path.resolve(app.executablePath);
  const sameDerivedDataExecutableSuffix = path.join(appName, "Contents", "MacOS", executableName);

  return ps.stdout
    .split(/\r?\n/)
    .map(parsePsLine)
    .filter((match): match is ProcessMatch => Boolean(match))
    .filter((match) => {
      const executablePath = extractAppExecutableCommandPath(match.command, executableName);
      return executablePath === selectedExecutablePath
        || (
          Boolean(executablePath)
          && executablePath!.startsWith(`${derivedDataPath}${path.sep}`)
          && executablePath!.endsWith(sameDerivedDataExecutableSuffix)
        );
    });
}

function parsePsLine(line: string): ProcessMatch | null {
  const match = line.trim().match(/^(\d+)\s+(.+)$/);
  if (!match) {
    return null;
  }

  const pid = Number(match[1]);
  return Number.isFinite(pid) ? { pid, command: match[2] } : null;
}

function extractAppExecutableCommandPath(command: string, executableName: string): string | null {
  const suffix = path.join("Contents", "MacOS", executableName);
  const suffixIndex = command.indexOf(suffix);
  if (suffixIndex === -1) {
    return null;
  }

  return command.slice(0, suffixIndex + suffix.length);
}

function sendSignal(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // The app already exited.
  }
}

async function waitForPidsToExit(pids: number[], timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await filterLivePids(pids)).length === 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function filterLivePids(pids: number[]): Promise<number[]> {
  const live: number[] = [];
  for (const pid of pids) {
    if (isLivePid(pid)) {
      live.push(pid);
    }
  }
  return live;
}

function isLivePid(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function collectMaxModifiedAtMs(targetPath: string, depth = 0): Promise<number> {
  const info = await tryStat(targetPath);
  if (!info) {
    return 0;
  }

  let maxModifiedAtMs = info.mtimeMs;
  if (depth >= 8) {
    return maxModifiedAtMs;
  }

  let entries;
  try {
    entries = await readdir(targetPath, { withFileTypes: true });
  } catch {
    return maxModifiedAtMs;
  }

  for (const entry of entries) {
    const childPath = path.join(targetPath, entry.name);
    if (entry.isDirectory()) {
      maxModifiedAtMs = Math.max(maxModifiedAtMs, await collectMaxModifiedAtMs(childPath, depth + 1));
      continue;
    }

    const childInfo = await tryStat(childPath);
    if (childInfo) {
      maxModifiedAtMs = Math.max(maxModifiedAtMs, childInfo.mtimeMs);
    }
  }

  return maxModifiedAtMs;
}

async function tryStat(filePath: string): Promise<{ mtimeMs: number } | null> {
  try {
    return await stat(filePath);
  } catch {
    return null;
  }
}

function resolveAppLaunchCommand(): string {
  return process.env.XCODEMCPCLI_APP_LAUNCH_COMMAND?.trim() || "/usr/bin/open";
}

function isTestSelectorResolutionError(message: string): boolean {
  const normalized = message.toLowerCase();
  return normalized.startsWith("test '")
    || normalized.includes("test not found")
    || normalized.includes("not found in target");
}

function extractToolText(result: ToolResultLike): string | null {
  const texts = (result.content ?? [])
    .filter((item) => item.type === "text" && typeof item.text === "string")
    .map((item) => item.text?.trim())
    .filter((item): item is string => Boolean(item));

  return texts.length > 0 ? texts.join("\n") : null;
}

async function enrichMcpResultWithBuildLog(
  ctx: XcodeExecutionContext,
  action: XcodeAction,
  options: XcodeInvocationOptions,
  result: ToolResultLike,
): Promise<ToolResultLike> {
  if (!shouldAttachBuildLog(action, result)) {
    return result;
  }

  const server = ctx.config.xcode.mcpServer;
  const tabIdentifier = options.tabIdentifier ?? await resolvePreferredTabIdentifier(ctx, server, options);
  if (!tabIdentifier) {
    return result;
  }

  try {
    const logResult = (await ctx.mcp.callTool(server, "GetBuildLog", {
      tabIdentifier,
      severity: "error",
    })) as ToolResultLike;

    if (logResult.isError) {
      return result;
    }

    const structured = asRecord(logResult.structuredContent);
    if (!structured || !Array.isArray(structured.buildLogEntries) || structured.buildLogEntries.length === 0) {
      return result;
    }

    return mergeBuildLogIntoResult(result, structured);
  } catch {
    return result;
  }
}

function shouldAttachBuildLog(action: XcodeAction, result: ToolResultLike): boolean {
  if (action !== "test") {
    return false;
  }

  const structured = asRecord(result.structuredContent);
  if (!structured) {
    return false;
  }

  const counts = asRecord(structured.counts);
  if (!counts) {
    return false;
  }

  const passed = numberValue(counts.passed);
  const failed = numberValue(counts.failed);
  const notRun = numberValue(counts.notRun);
  return notRun > 0 && passed === 0 && failed === 0;
}

function isCancelledBuildResult(result: ToolResultLike): boolean {
  const structured = asRecord(result.structuredContent);
  if (structured) {
    const buildResult = String(structured.buildResult ?? "").toLowerCase();
    if (buildResult.includes("cancel")) {
      return true;
    }
  }

  const text = extractToolText(result);
  if (text) {
    const lower = text.toLowerCase();
    if (lower.includes("cancelled") || lower.includes("canceled")) {
      return true;
    }
  }

  return false;
}

async function isStaleMcpResult(
  result: ToolResultLike,
  invocationStartedAt: number,
): Promise<boolean> {
  if (isCancelledBuildResult(result)) {
    return true;
  }

  const structured = asRecord(result.structuredContent);
  if (!structured) {
    return false;
  }

  const artifactPath = stringValue(structured.fullLogPath)
    ?? stringValue(structured.buildLogPath)
    ?? stringValue(structured.fullSummaryPath);
  if (!artifactPath) {
    return false;
  }

  try {
    const file = await stat(artifactPath);
    return file.mtimeMs < invocationStartedAt;
  } catch {
    return false;
  }
}

function mergeBuildLogIntoResult(
  result: ToolResultLike,
  buildLog: Record<string, unknown>,
): ToolResultLike {
  const structured = asRecord(result.structuredContent);
  if (!structured) {
    return result;
  }

  const mergedStructured: Record<string, unknown> = {
    ...structured,
    buildLogEntries: buildLog.buildLogEntries,
    buildLogPath: buildLog.fullLogPath,
  };

  if ("buildResult" in structured) {
    const existingErrors = Array.isArray(structured.errors)
      ? structured.errors as Array<Record<string, unknown>>
      : [];
    mergedStructured.errors = [
      ...existingErrors,
      ...flattenBuildLogIssues(buildLog),
    ];
  }

  return {
    ...result,
    structuredContent: mergedStructured,
  };
}

function flattenBuildLogIssues(buildLog: Record<string, unknown>): Array<Record<string, unknown>> {
  const entries = Array.isArray(buildLog.buildLogEntries)
    ? buildLog.buildLogEntries as Array<Record<string, unknown>>
    : [];
  const flattened: Array<Record<string, unknown>> = [];

  for (const entry of entries) {
    const issues = Array.isArray(entry.emittedIssues)
      ? entry.emittedIssues as Array<Record<string, unknown>>
      : [];
    for (const issue of issues) {
      flattened.push({
        classification: String(issue.severity ?? "error"),
        message: String(issue.message ?? ""),
        filePath: issue.path,
        lineNumber: issue.line,
      });
    }
  }

  return flattened;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function numberValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function renderToolResult(ctx: Pick<CliContext, "globalFlags" | "print">, result: ToolResultLike): void {
  if (ctx.globalFlags.json === true) {
    ctx.print(JSON.stringify(result, null, 2));
    return;
  }

  // When structuredContent is present, render it nicely and skip the duplicate
  // raw-JSON text that the MCP bridge also puts in content[].
  if (result.structuredContent !== undefined) {
    const structured = result.structuredContent as Record<string, unknown>;
    if (!renderStructuredContent(ctx, structured, resolveRenderOptions(ctx.globalFlags))) {
      ctx.print(JSON.stringify(structured, null, 2));
    }
    return;
  }

  for (const item of result.content ?? []) {
    renderContentItem(ctx, item);
  }
}

/** Returns true if it recognised and rendered the structured payload. */
function renderStructuredContent(
  ctx: Pick<CliContext, "print">,
  data: Record<string, unknown>,
  options: RenderOptions,
): boolean {
  // BuildProject result
  if ("buildResult" in data) {
    return renderBuildResult(ctx, data, options);
  }
  // RunSomeTests / RunAllTests result
  if ("counts" in data && "results" in data) {
    return renderTestResult(ctx, data, options);
  }
  return false;
}

function renderBuildResult(
  ctx: Pick<CliContext, "print">,
  data: Record<string, unknown>,
  options: RenderOptions,
): boolean {
  const ok = !isErrorResult(data);
  const message = String(data.buildResult ?? (ok ? "Build succeeded." : "Build failed."));
  const elapsed = typeof data.elapsedTime === "number" ? data.elapsedTime : null;
  const errors = Array.isArray(data.errors) ? data.errors as Array<Record<string, unknown>> : [];
  const issues = mergeUniqueIssues(errors, flattenBuildLogIssues(data));

  const warnings = issues.filter((e) => String(e.classification ?? "").toLowerCase() === "warning");
  const failures = issues.filter((e) => String(e.classification ?? "").toLowerCase() !== "warning");

  const timeStr = elapsed !== null ? ` (${elapsed.toFixed(1)}s)` : "";
  ctx.print(`${ok && failures.length === 0 ? "✅" : "❌"} ${message}${timeStr}`);

  const visibleFailures = takeVisibleItems(failures, options);
  for (const item of visibleFailures) {
    const loc = item.filePath
      ? `  ${String(item.filePath)}${item.lineNumber !== undefined ? `:${String(item.lineNumber)}` : ""}`
      : "";
    ctx.print(`  ❌ ${String(item.message)}${loc ? `\n${loc}` : ""}`);
  }

  renderHiddenCountHint(ctx, failures.length, visibleFailures.length, "failure");

  if (warnings.length > 0) {
    if (options.warningMode === "none") {
      ctx.print(
        `  ⚠️  ${warnings.length} warning${warnings.length === 1 ? "" : "s"} hidden`,
      );
    } else if (options.warningMode === "count") {
      ctx.print(
        `  ⚠️  ${warnings.length} warning${warnings.length === 1 ? "" : "s"} suppressed; use --warnings full to expand`,
      );
    } else {
      const visibleWarnings = takeVisibleItems(warnings, options);
      ctx.print(`  ⚠️  ${warnings.length} warning${warnings.length === 1 ? "" : "s"}`);
      for (const w of visibleWarnings) {
        const loc = w.filePath
          ? ` (${String(w.filePath)}${w.lineNumber !== undefined ? `:${String(w.lineNumber)}` : ""})`
          : "";
        ctx.print(`     ${String(w.message)}${loc}`);
      }
      renderHiddenCountHint(ctx, warnings.length, visibleWarnings.length, "warning");
    }
  }

  renderPathList(ctx, "Full build log", data.buildLogPath, data.fullLogPath);

  return true;
}

function renderTestResult(
  ctx: Pick<CliContext, "print">,
  data: Record<string, unknown>,
  options: RenderOptions,
): boolean {
  const counts = (data.counts ?? {}) as Record<string, number>;
  const results = Array.isArray(data.results) ? data.results as Array<Record<string, unknown>> : [];
  const scheme = data.schemeName ? ` · ${String(data.schemeName)}` : "";

  const total = counts.total ?? 0;
  const passed = counts.passed ?? 0;
  const failed = counts.failed ?? 0;
  const skipped = counts.skipped ?? 0;
  const notRun = counts.notRun ?? 0;
  const buildIssueCount = flattenBuildLogIssues(data).length;
  const blockedBeforeExecution = notRun > 0 && passed === 0 && failed === 0 && buildIssueCount > 0;
  const summary = blockedBeforeExecution
    ? "Build failed before tests ran."
    : String(data.summary ?? "");

  const ok = failed === 0 && notRun === 0 && total > 0;
  const icon = ok ? "✅" : failed > 0 || notRun > 0 ? "❌" : "⚠️";
  ctx.print(`${icon} ${summary}${scheme}`);

  if (total > 0) {
    const parts: string[] = [];
    if (passed > 0) parts.push(`${passed} passed`);
    if (failed > 0) parts.push(`${failed} failed`);
    if (skipped > 0) parts.push(`${skipped} skipped`);
    if (notRun > 0) parts.push(`${notRun} not run`);
    ctx.print(`   ${parts.join(", ")}`);
  }

  const failures = results.filter((r) => String(r.state ?? "").toLowerCase() === "failed");
  const visibleFailures = takeVisibleItems(failures, options);
  for (const f of visibleFailures) {
    ctx.print(`\n  ❌ ${String(f.targetName ?? "")}/${String(f.identifier ?? f.displayName ?? "")}`);
    const errs = Array.isArray(f.errors) ? f.errors as string[] : [];
    const visibleErrors = takeVisibleStrings(errs, options.maxErrorLines, options.fullIssues);
    for (const e of visibleErrors) {
      ctx.print(`     ${e}`);
    }
    renderHiddenCountHint(ctx, errs.length, visibleErrors.length, "error line", 5);
  }

  renderHiddenCountHint(ctx, failures.length, visibleFailures.length, "failed test");

  renderBuildLogEntries(ctx, data, options);

  renderPathList(ctx, "Full results", data.fullSummaryPath, data.fullSummaryPaths);

  return true;
}

function isErrorResult(data: Record<string, unknown>): boolean {
  const msg = String(data.buildResult ?? "").toLowerCase();
  return msg.includes("fail") || msg.includes("error");
}

function renderBuildLogEntries(
  ctx: Pick<CliContext, "print">,
  data: Record<string, unknown>,
  options: RenderOptions,
): void {
  const flattened = flattenBuildLogIssues(data);
  if (flattened.length === 0) {
    return;
  }

  ctx.print("\n  Build blockers:");
  const visible = takeVisibleItems(flattened, options);
  for (const issue of visible) {
    const loc = issue.filePath
      ? ` (${String(issue.filePath)}${issue.lineNumber !== undefined ? `:${String(issue.lineNumber)}` : ""})`
      : "";
    ctx.print(`     ${String(issue.message)}${loc}`);
  }
  renderHiddenCountHint(ctx, flattened.length, visible.length, "build issue");

  if (data.buildLogPath) {
    renderPathList(ctx, "Full build log", data.buildLogPath, data.buildLogPaths);
  }
}

function renderPathList(
  ctx: Pick<CliContext, "print">,
  label: string,
  single: unknown,
  many: unknown,
): void {
  const paths = [
    ...stringList(single),
    ...stringList(many),
  ];
  const uniquePaths = [...new Set(paths)];
  if (uniquePaths.length === 0) {
    return;
  }

  if (uniquePaths.length === 1) {
    ctx.print(`\n  ${label}: ${uniquePaths[0]}`);
    return;
  }

  ctx.print(`\n  ${label}:`);
  for (const value of uniquePaths) {
    ctx.print(`     ${value}`);
  }
}

function resolveRenderOptions(globalFlags: Record<string, unknown>): RenderOptions {
  const fullIssues = globalFlags["full-issues"] === true || globalFlags["verbose-output"] === true;
  const maxIssues = fullIssues
    ? Number.POSITIVE_INFINITY
    : parsePositiveNumber(globalFlags["max-issues"], DEFAULT_MAX_ISSUES);
  const maxErrorLines = fullIssues
    ? Number.POSITIVE_INFINITY
    : parsePositiveNumber(globalFlags["max-error-lines"], DEFAULT_MAX_ERROR_LINES);
  const warningMode = parseWarningMode(globalFlags.warnings);

  return {
    fullIssues,
    maxIssues,
    maxErrorLines,
    warningMode,
  };
}

function parsePositiveNumber(value: unknown, fallback: number): number {
  const parsed = typeof value === "string" || typeof value === "number" ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseWarningMode(value: unknown): WarningMode {
  if (typeof value !== "string") {
    return "count";
  }

  switch (value.trim().toLowerCase()) {
    case "none":
    case "count":
    case "full":
      return value.trim().toLowerCase() as WarningMode;
    default:
      return "count";
  }
}

function takeVisibleItems<T>(items: T[], options: RenderOptions): T[] {
  return options.fullIssues ? items : items.slice(0, options.maxIssues);
}

function takeVisibleStrings(items: string[], limit: number, fullIssues: boolean): string[] {
  return fullIssues ? items : items.slice(0, limit);
}

function mergeUniqueIssues(
  primary: Array<Record<string, unknown>>,
  secondary: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const merged: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();

  for (const issue of [...primary, ...secondary]) {
    const key = [
      String(issue.classification ?? ""),
      String(issue.message ?? ""),
      String(issue.filePath ?? ""),
      String(issue.lineNumber ?? ""),
    ].join("\u0000");
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    merged.push(issue);
  }

  return merged;
}

function renderHiddenCountHint(
  ctx: Pick<CliContext, "print">,
  total: number,
  visible: number,
  noun: string,
  indent = 2,
): void {
  const hidden = total - visible;
  if (hidden <= 0) {
    return;
  }

  const prefix = " ".repeat(indent);
  ctx.print(
    `${prefix}... ${hidden} more ${noun}${hidden === 1 ? "" : "s"} hidden; use --full-issues to expand`,
  );
}

function renderContentItem(
  ctx: Pick<CliContext, "globalFlags" | "print">,
  item: ToolResultContentItem,
): void {
  switch (item.type) {
    case "text":
      ctx.print(item.text ?? "");
      return;
    case "resource_link":
      ctx.print(`[resource-link] ${String(item.name ?? item.uri)} -> ${String(item.uri)}`);
      return;
    case "resource":
      ctx.print(`[resource] ${JSON.stringify(item, null, 2)}`);
      return;
    case "image":
      ctx.print(`[image] ${String(item.mimeType ?? "unknown")}`);
      return;
    case "audio":
      ctx.print(`[audio] ${String(item.mimeType ?? "unknown")}`);
      return;
    default:
      ctx.print(JSON.stringify(item, null, 2));
  }
}

function extractRequiredTabIdentifier(result: ToolResultLike): string | null {
  const text = extractToolText(result);
  if (!text || !text.includes("tabIdentifier is required")) {
    return null;
  }

  const match = text.match(/tabIdentifier:\s*([^\s,]+)/);
  return match?.[1] ?? null;
}

function normalizeText(value: string | undefined): string {
  return (value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export async function listXcodeTests(
  ctx: Pick<CliContext, "config" | "globalFlags" | "print">,
  values: ParsedValues,
): Promise<void> {
  const action = stringValue(values.action) ?? "list";
  const scheme = stringValue(values.scheme) ?? ctx.config.xcode.scheme;
  if (!scheme) {
    throw new Error(missingSchemeMessage());
  }

  const configuration = stringValue(values.configuration) ?? ctx.config.xcode.configuration;
  const projectPath = stringValue(values["project-path"]) ?? ctx.config.xcode.projectPath;
  const workspacePath = stringValue(values["workspace-path"]) ?? ctx.config.xcode.workspacePath;
  validateProjectWorkspaceSelection(projectPath, workspacePath);

  const derivedDataBasePath =
    stringValue(values["derived-data-path"]) ?? ctx.config.xcode.derivedDataBasePath;
  const outputPath = "-";
  const format = action === "list" && ctx.globalFlags.json !== true ? "text" : "json";
  const derivedDataPath = resolveDerivedDataPath(derivedDataBasePath);

  const args = [
    ...(projectPath ? ["-project", projectPath] : []),
    ...(workspacePath ? ["-workspace", workspacePath] : []),
    "-scheme",
    scheme,
    "-configuration",
    configuration,
    "-destination",
    "platform=macOS",
    "-derivedDataPath",
    derivedDataPath,
    "-skipMacroValidation",
    "-test-enumeration-format",
    format,
    "-test-enumeration-style",
    action === "classes" ? "hierarchical" : "flat",
    "-test-enumeration-output-path",
    outputPath,
    "-enumerate-tests",
    "test",
  ];

  if (ctx.config.xcode.clonedSourcePackagesDirPath) {
    args.push(
      "-clonedSourcePackagesDirPath",
      ctx.config.xcode.clonedSourcePackagesDirPath,
    );
  }

  args.push("-skipPackageUpdates");

  for (const extraArg of stringList(values["extra-arg"])) {
    args.push(extraArg);
  }

  const result = await spawnText("xcodebuild", args);
  const stdout = result.stdout.trim();
  const stderr = result.stderr.trim();

  if (result.code !== 0) {
    throw new Error(stderr || stdout || "xcodebuild test enumeration failed.");
  }

  const text = stdout;

  if (format === "json") {
    const parsed = text ? JSON.parse(text) : [];
    const filtered = filterEnumeratedTests(parsed, stringValue(values.match));
    if (action === "classes") {
      const classes = extractTestClasses(filtered);
      ctx.print(JSON.stringify(classes, null, 2));
      return;
    }

    ctx.print(JSON.stringify(filtered, null, 2));
    return;
  }

  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const match = stringValue(values.match)?.toLowerCase();

  if (action === "classes") {
    const classes = [...new Set(lines.map((line) => line.split("/")[0]).filter(Boolean))]
      .filter((name) => !match || name.toLowerCase().includes(match))
      .sort();
    for (const name of classes) {
      ctx.print(name);
    }
    return;
  }

  for (const line of lines) {
    if (!match || line.toLowerCase().includes(match)) {
      ctx.print(line);
    }
  }
}

function selectorList(...values: unknown[]): string[] {
  return values.flatMap((value) => stringList(value));
}

function stringList(value: unknown): string[] {
  if (value === undefined) {
    return [];
  }

  if (Array.isArray(value)) {
    return value
      .map((item) => stringValue(item))
      .filter((item): item is string => Boolean(item));
  }

  const single = stringValue(value);
  return single ? [single] : [];
}

function filterEnumeratedTests(payload: unknown, match?: string): unknown {
  if (!match) {
    return payload;
  }

  const needle = match.toLowerCase();
  if (Array.isArray(payload)) {
    return payload.filter((item) =>
      JSON.stringify(item).toLowerCase().includes(needle),
    );
  }

  return payload;
}

function extractTestClasses(payload: unknown): string[] {
  if (!Array.isArray(payload)) {
    return [];
  }

  const names = new Set<string>();
  for (const item of payload) {
    if (typeof item === "string") {
      names.add(item.split("/")[0]);
      continue;
    }

    if (item && typeof item === "object") {
      for (const key of ["identifier", "name", "testIdentifier", "target"]) {
        const value = (item as Record<string, unknown>)[key];
        if (typeof value === "string") {
          names.add(value.split("/")[0]);
        }
      }
    }
  }

  return [...names].sort();
}
