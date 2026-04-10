import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  resolveDerivedDataPath,
  invokeXcodeCommand,
  renderToolResult,
  listXcodeTests,
} from "./xcode.js";
import type { CliConfig } from "./types.js";


function createConfig(overrides: Partial<CliConfig["xcode"]> = {}): CliConfig {
  return {
    name: "xcodemcpcli",
    version: "0.1.0",
    servers: {
      xcode: {
        transport: "stdio",
        command: "xcrun",
        args: ["mcpbridge"],
      },
    },
    xcode: {
      mcpServer: "xcode",
      mcpConnectTimeoutMs: 1000,
      mcpToolTimeoutMs: 1000,
      daemonStateDir: "/tmp/xcodemcpcli-state",
      daemonStartupTimeoutMs: 1000,
      configuration: "Debug",
      derivedDataBasePath: "/tmp/DerivedData",
      toolHints: {},
      ...overrides,
    },
    commands: [],
  };
}


test("invokeXcodeCommand requires a configured or flag-provided scheme", async () => {
  await assert.rejects(
    () => invokeXcodeCommand(
      {
        config: createConfig(),
        mcp: {
          listTools: async () => [{ name: "BuildProject" }],
          callTool: async () => ({ isError: false }),
        } as never,
        globalFlags: {},
        log: () => undefined,
      },
      "build",
      {},
    ),
    /Missing Xcode scheme\. Pass --scheme <name>, set XCODEMCPCLI_SCHEME, or add scheme to xcodemcpcli\.config\.json\./,
  );
});

test("invokeXcodeCommand rejects project/workspace conflicts after config and flags are merged", async () => {
  await assert.rejects(
    () => invokeXcodeCommand(
      {
        config: createConfig({ scheme: "App", projectPath: "/tmp/App.xcodeproj" }),
        mcp: {
          listTools: async () => [{ name: "BuildProject" }],
          callTool: async () => ({ isError: false }),
        } as never,
        globalFlags: {},
        log: () => undefined,
      },
      "build",
      { "workspace-path": "/tmp/App.xcworkspace" },
    ),
    /Provide either --project-path or --workspace-path, not both\./,
  );
});

test("listXcodeTests requires a scheme before invoking xcodebuild", async () => {
  await assert.rejects(
    () => listXcodeTests(
      {
        config: createConfig(),
        globalFlags: {},
        print: () => undefined,
      },
      { action: "list" },
    ),
    /Missing Xcode scheme\. Pass --scheme <name>, set XCODEMCPCLI_SCHEME, or add scheme to xcodemcpcli\.config\.json\./,
  );
});

test("listXcodeTests rejects project/workspace conflicts after config and flags are merged", async () => {
  await assert.rejects(
    () => listXcodeTests(
      {
        config: createConfig({ scheme: "App", projectPath: "/tmp/App.xcodeproj" }),
        globalFlags: {},
        print: () => undefined,
      },
      { action: "list", "workspace-path": "/tmp/App.xcworkspace" },
    ),
    /Provide either --project-path or --workspace-path, not both\./,
  );
});

test("listXcodeTests parses JSON enumeration from raw xcodebuild stdout", async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "xcodemcpcli-enumerate-tests-"));
  t.after(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  const fakeXcodebuild = path.join(tempDir, "xcodebuild");
  await writeFile(
    fakeXcodebuild,
    `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify([\n  { identifier: "FooTests/testA" },\n  { identifier: "BarTests/testB" }\n]));\n`,
    "utf8",
  );
  await chmod(fakeXcodebuild, 0o755);

  const previousPath = process.env.PATH;
  process.env.PATH = `${tempDir}${path.delimiter}${previousPath ?? ""}`;
  t.after(() => {
    if (previousPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = previousPath;
    }
  });

  const lines: string[] = [];
  await listXcodeTests(
    {
      config: createConfig({ scheme: "App" }),
      globalFlags: { json: true },
      print: (...data: unknown[]) => lines.push(data.join(" ")),
    },
    { action: "classes" },
  );

  assert.deepEqual(JSON.parse(lines.join("\n")), ["BarTests", "FooTests"]);
});

test("resolveDerivedDataPath keeps the configured path stable for incremental builds", () => {
  const base = "/tmp/CLIBuild";
  const first = resolveDerivedDataPath(base);
  const second = resolveDerivedDataPath(base);

  assert.equal(first, "/tmp/CLIBuild");
  assert.equal(second, first);
});


test("renderToolResult compacts build warnings and caps visible failures by default", () => {
  const lines: string[] = [];

  renderToolResult(
    {
      globalFlags: {},
      print: (...data: unknown[]) => {
        lines.push(data.join(" "));
      },
    },
    {
      structuredContent: {
        buildResult: "Build failed.",
        elapsedTime: 1.2,
        errors: [
          { classification: "error", message: "Failure 1", filePath: "/tmp/A.swift", lineNumber: 10 },
          { classification: "error", message: "Failure 2", filePath: "/tmp/B.swift", lineNumber: 11 },
          { classification: "error", message: "Failure 3", filePath: "/tmp/C.swift", lineNumber: 12 },
          { classification: "error", message: "Failure 4", filePath: "/tmp/D.swift", lineNumber: 13 },
          { classification: "error", message: "Failure 5", filePath: "/tmp/E.swift", lineNumber: 14 },
          { classification: "error", message: "Failure 6", filePath: "/tmp/F.swift", lineNumber: 15 },
          { classification: "warning", message: "Warning 1", filePath: "/tmp/G.swift", lineNumber: 16 },
          { classification: "warning", message: "Warning 2", filePath: "/tmp/H.swift", lineNumber: 17 },
        ],
      },
    },
  );

  assert.match(lines[0] ?? "", /^❌ Build failed\. \(1\.2s\)$/);
  assert.equal(lines.filter((line) => line.includes("❌ Failure")).length, 5);
  assert.ok(lines.some((line) => line.includes("... 1 more failure hidden; use --full-issues to expand")));
  assert.ok(lines.some((line) => line.includes("2 warnings suppressed; use --warnings full to expand")));
  assert.ok(lines.every((line) => !line.includes("Warning 1")));
});

test("renderToolResult can expand warning details and all failures on demand", () => {
  const lines: string[] = [];

  renderToolResult(
    {
      globalFlags: {
        "full-issues": true,
        warnings: "full",
      },
      print: (...data: unknown[]) => {
        lines.push(data.join(" "));
      },
    },
    {
      structuredContent: {
        buildResult: "Build failed.",
        errors: [
          { classification: "error", message: "Failure 1" },
          { classification: "error", message: "Failure 2" },
          { classification: "warning", message: "Warning 1", filePath: "/tmp/G.swift", lineNumber: 16 },
        ],
      },
    },
  );

  assert.equal(lines.filter((line) => line.includes("❌ Failure")).length, 2);
  assert.ok(lines.some((line) => line.includes("Warning 1 (/tmp/G.swift:16)")));
  assert.ok(lines.every((line) => !line.includes("hidden; use --full-issues")));
});

test("renderToolResult compacts failed test output by default", () => {
  const lines: string[] = [];

  renderToolResult(
    {
      globalFlags: {},
      print: (...data: unknown[]) => {
        lines.push(data.join(" "));
      },
    },
    {
      structuredContent: {
        summary: "Test run finished.",
        schemeName: "App",
        counts: {
          total: 7,
          passed: 1,
          failed: 6,
        },
        results: [
          { state: "failed", targetName: "AppTests", identifier: "A", errors: ["a1", "a2", "a3", "a4"] },
          { state: "failed", targetName: "AppTests", identifier: "B", errors: ["b1"] },
          { state: "failed", targetName: "AppTests", identifier: "C", errors: ["c1"] },
          { state: "failed", targetName: "AppTests", identifier: "D", errors: ["d1"] },
          { state: "failed", targetName: "AppTests", identifier: "E", errors: ["e1"] },
          { state: "failed", targetName: "AppTests", identifier: "F", errors: ["f1"] },
        ],
      },
    },
  );

  assert.match(lines[0] ?? "", /^❌ Test run finished\. · App$/);
  assert.ok(lines.some((line) => line.includes("1 passed, 6 failed")));
  assert.equal(lines.filter((line) => line.includes("❌ AppTests/")).length, 5);
  assert.ok(lines.some((line) => line.includes("... 1 more failed test hidden; use --full-issues to expand")));
  assert.ok(lines.some((line) => line.includes("... 1 more error line hidden; use --full-issues to expand")));
});

test("renderToolResult shows not-run counts and build blockers for test runs", () => {
  const lines: string[] = [];

  renderToolResult(
    {
      globalFlags: {},
      print: (...data: unknown[]) => {
        lines.push(data.join(" "));
      },
    },
    {
      structuredContent: {
        summary: "9 tests: 0 passed, 0 failed, 0 skipped, 0 expected failures, 9 not run",
        schemeName: "App",
        counts: {
          total: 9,
          passed: 0,
          failed: 0,
          skipped: 0,
          notRun: 9,
        },
        results: [],
        buildLogEntries: [
          {
            buildTask: "Compile WindowState.swift (arm64)",
            emittedIssues: [
              {
                path: "/tmp/WindowState.swift",
                line: 10,
                message: "Cannot find 'contentVM' in scope",
                severity: "error",
              },
            ],
          },
        ],
        buildLogPath: "/tmp/build.log",
        fullSummaryPath: "/tmp/tests.txt",
      },
    },
  );

  assert.match(lines[0] ?? "", /^❌ Build failed before tests ran\. · App$/);
  assert.ok(lines.some((line) => line.includes("9 not run")));
  assert.ok(lines.some((line) => line.includes("Build blockers:")));
  assert.ok(lines.some((line) => line.includes("Cannot find 'contentVM' in scope (/tmp/WindowState.swift:10)")));
  assert.ok(lines.some((line) => line.includes("Full build log: /tmp/build.log")));
});

test("renderToolResult shows build blockers from buildLogEntries for build runs", () => {
  const lines: string[] = [];

  renderToolResult(
    {
      globalFlags: {},
      print: (...data: unknown[]) => {
        lines.push(data.join(" "));
      },
    },
    {
      structuredContent: {
        buildResult: "The build failed",
        buildLogEntries: [
          {
            buildTask: "Compile AgentTranscriptScrollTypes.swift (arm64)",
            emittedIssues: [
              {
                path: "/tmp/AgentTranscriptScrollTypes.swift",
                line: 216,
                message: "Invalid redeclaration of 'AgentTranscriptBlockViewportFrame'",
                severity: "error",
              },
            ],
          },
        ],
        fullLogPath: "/tmp/build.log",
      },
    },
  );

  assert.match(lines[0] ?? "", /^❌ The build failed$/);
  assert.ok(lines.some((line) => line.includes("❌ Invalid redeclaration of 'AgentTranscriptBlockViewportFrame'")));
  assert.ok(lines.some((line) => line.includes("/tmp/AgentTranscriptScrollTypes.swift:216")));
  assert.ok(lines.some((line) => line.includes("Full build log: /tmp/build.log")));
});

test("invokeXcodeCommand surfaces MCP test selector errors", async () => {
  const config: CliConfig = {
    name: "xcodemcpcli",
    version: "0.1.0",
    servers: {
      xcode: {
        transport: "stdio",
        command: "xcrun",
        args: ["mcpbridge"],
      },
    },
    xcode: {
      mcpServer: "xcode",
      mcpConnectTimeoutMs: 1000,
      mcpToolTimeoutMs: 1000,
      daemonStateDir: "/tmp/xcodemcpcli-state",
      daemonStartupTimeoutMs: 1000,
      scheme: "App",
      configuration: "Debug",
      derivedDataBasePath: "/tmp/DerivedData",
      toolHints: {
        test: "RunSomeTests",
      },
    },
    commands: [],
  };

  const report = await invokeXcodeCommand(
    {
      config,
      mcp: {
        listTools: async () => [{ name: "RunSomeTests" }],
        callTool: async () => ({
          isError: true,
          content: [
            {
              type: "text",
              text: "Test 'AppTests/MyFeatureTests' not found",
            },
          ],
        }),
      } as never,
      globalFlags: {},
      log: () => undefined,
    },
    "test",
    {
      selector: "AppTests/MyFeatureTests",
    },
  );

  assert.equal(report.route, "mcp");
  assert.equal(report.result.isError, true);
  assert.match(
    JSON.stringify(report.result.content),
    /Test 'AppTests\/MyFeatureTests' not found/,
  );
});

test("invokeXcodeCommand retries MCP test selectors with method parentheses", async () => {
  const config: CliConfig = {
    name: "xcodemcpcli",
    version: "0.1.0",
    servers: {
      xcode: {
        transport: "stdio",
        command: "xcrun",
        args: ["mcpbridge"],
      },
    },
    xcode: {
      mcpServer: "xcode",
      mcpConnectTimeoutMs: 1000,
      mcpToolTimeoutMs: 1000,
      daemonStateDir: "/tmp/xcodemcpcli-state",
      daemonStartupTimeoutMs: 1000,
      scheme: "App",
      configuration: "Debug",
      derivedDataBasePath: "/tmp/DerivedData",
      toolHints: {
        test: "RunSomeTests",
      },
    },
    commands: [],
  };

  const seenTests: string[] = [];
  const logs: string[] = [];
  const report = await invokeXcodeCommand(
    {
      config,
      mcp: {
        listTools: async () => [{ name: "RunSomeTests" }],
        callTool: async (_server: string, toolName: string, input: Record<string, unknown>) => {
          if (toolName !== "RunSomeTests") {
            throw new Error(`Unexpected tool ${toolName}`);
          }

          const tests = Array.isArray(input.tests) ? input.tests as Array<Record<string, unknown>> : [];
          const identifier = String(tests[0]?.testIdentifier ?? "");
          seenTests.push(identifier);

          if (!identifier.endsWith("()")) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `Test 'AppUITestsLaunchTests/${identifier}' not found in target 'AppUITests'.`,
                },
              ],
            };
          }

          return {
            isError: false,
            structuredContent: {
              summary: "Test run finished.",
              schemeName: "App",
              counts: { total: 1, passed: 1, failed: 0, skipped: 0, notRun: 0, expectedFailures: 0 },
              results: [
                {
                  state: "passed",
                  targetName: "AppUITests",
                  identifier,
                  displayName: identifier,
                  errors: [],
                },
              ],
              fullSummaryPath: "/tmp/ui.txt",
              truncated: false,
              totalResults: 1,
            },
          };
        },
      } as never,
      globalFlags: {},
      log: (message) => logs.push(message),
    },
    "test",
    {
      "only-testing": ["AppUITests/AppUITestsLaunchTests/testLaunch"],
    },
  );

  assert.equal(report.route, "mcp");
  assert.deepEqual(seenTests, [
    "AppUITestsLaunchTests/testLaunch",
    "AppUITestsLaunchTests/testLaunch()",
  ]);
  assert.ok(logs.some((line) => line.includes("Retrying MCP 'test' with () appended")));
  assert.equal(report.result.isError, false);
});

test("invokeXcodeCommand surfaces MCP routing errors", async () => {
  const config: CliConfig = {
    name: "xcodemcpcli",
    version: "0.1.0",
    servers: {
      xcode: {
        transport: "stdio",
        command: "xcrun",
        args: ["mcpbridge"],
      },
    },
    xcode: {
      mcpServer: "xcode",
      mcpConnectTimeoutMs: 1000,
      mcpToolTimeoutMs: 1000,
      daemonStateDir: "/tmp/xcodemcpcli-state",
      daemonStartupTimeoutMs: 1000,
      scheme: "App",
      configuration: "Debug",
      derivedDataBasePath: "/tmp/DerivedData",
      toolHints: {
        build: "BuildProject",
      },
    },
    commands: [],
  };

  await assert.rejects(
    () => invokeXcodeCommand(
      {
        config,
        mcp: {
          listTools: async () => {
            throw new Error("Xcode session is busy with another operation");
          },
          callTool: async () => {
            throw new Error("MCP tool should not be called after list failure");
          },
        } as never,
        globalFlags: {},
        log: () => undefined,
      },
      "build",
      {},
    ),
    /Xcode session is busy with another operation/,
  );
});

test("invokeXcodeCommand surfaces MCP error results", async () => {
  const config: CliConfig = {
    name: "xcodemcpcli",
    version: "0.1.0",
    servers: {
      xcode: {
        transport: "stdio",
        command: "xcrun",
        args: ["mcpbridge"],
      },
    },
    xcode: {
      mcpServer: "xcode",
      mcpConnectTimeoutMs: 1000,
      mcpToolTimeoutMs: 1000,
      daemonStateDir: "/tmp/xcodemcpcli-state",
      daemonStartupTimeoutMs: 1000,
      scheme: "App",
      configuration: "Debug",
      derivedDataBasePath: "/tmp/DerivedData",
      toolHints: {
        build: "BuildProject",
      },
    },
    commands: [],
  };

  const report = await invokeXcodeCommand(
    {
      config,
      mcp: {
        listTools: async () => [{ name: "BuildProject" }],
        callTool: async () => ({
          isError: true,
          content: [
            {
              type: "text",
              text: "No Xcode processes found for MCP bridge",
            },
          ],
        }),
      } as never,
      globalFlags: {},
      log: () => undefined,
    },
    "build",
    {},
  );

  assert.equal(report.route, "mcp");
  assert.equal(report.result.isError, true);
  assert.match(JSON.stringify(report.result.content), /No Xcode processes found/);
  assert.ok(report.logs.some((line) => line.includes("Route: mcp")));
});

test("invokeXcodeCommand uses MCP first for scoped tests when the MCP tool succeeds", async () => {
  const config: CliConfig = {
    name: "xcodemcpcli",
    version: "0.1.0",
    servers: {
      xcode: {
        transport: "stdio",
        command: "xcrun",
        args: ["mcpbridge"],
      },
    },
    xcode: {
      mcpServer: "xcode",
      mcpConnectTimeoutMs: 1000,
      mcpToolTimeoutMs: 1000,
      daemonStateDir: "/tmp/xcodemcpcli-state",
      daemonStartupTimeoutMs: 1000,
      scheme: "App",
      configuration: "Debug",
      derivedDataBasePath: "/tmp/DerivedData",
      toolHints: {
        test: "RunSomeTests",
      },
    },
    commands: [],
  };

  const report = await invokeXcodeCommand(
    {
      config,
      mcp: {
        listTools: async () => [{ name: "RunSomeTests" }],
        callTool: async () => ({
          isError: false,
          structuredContent: {
            summary: "Test run finished.",
            schemeName: "App",
            counts: { total: 1, passed: 1, failed: 0, skipped: 0 },
            results: [],
          },
        }),
      } as never,
      globalFlags: {},
      log: () => undefined,
    },
    "test",
    {
      selector: "AppTests/MyFeatureTests",
    },
  );

  assert.equal(report.route, "mcp");
  assert.ok(report.logs.some((line) => line.includes("Route: mcp")));
});

test("invokeXcodeCommand does not enrich MCP build failures with tab-scoped build logs", async () => {
  const config: CliConfig = {
    name: "xcodemcpcli",
    version: "0.1.0",
    servers: {
      xcode: {
        transport: "stdio",
        command: "xcrun",
        args: ["mcpbridge"],
      },
    },
    xcode: {
      mcpServer: "xcode",
      mcpConnectTimeoutMs: 1000,
      mcpToolTimeoutMs: 1000,
      daemonStateDir: "/tmp/xcodemcpcli-state",
      daemonStartupTimeoutMs: 1000,
      scheme: "App",
      configuration: "Debug",
      derivedDataBasePath: "/tmp/DerivedData",
      toolHints: {
        build: "BuildProject",
      },
    },
    commands: [],
  };

  const calls: string[] = [];
  const report = await invokeXcodeCommand(
    {
      config,
      mcp: {
        listTools: async () => [{ name: "BuildProject" }],
        callTool: async (_server: string, toolName: string) => {
          calls.push(toolName);
          if (toolName === "BuildProject") {
            return {
              isError: false,
              structuredContent: {
                buildResult: "The build failed",
                errors: [],
              },
            };
          }
          if (toolName === "GetBuildLog") {
            return {
              structuredContent: {
                buildLogEntries: [
                  {
                    emittedIssues: [
                      {
                        path: "/tmp/Stale.swift",
                        line: 42,
                        message: "stale diagnostic",
                        severity: "error",
                      },
                    ],
                  },
                ],
              },
            };
          }
          return { isError: true, content: [{ type: "text", text: `Unexpected tool: ${toolName}` }] };
        },
      } as never,
      globalFlags: {},
      log: () => undefined,
    },
    "build",
    {},
  );

  const structured = report.result.structuredContent as Record<string, unknown>;
  assert.equal(report.route, "mcp");
  assert.deepEqual(calls, ["BuildProject"]);
  assert.deepEqual(structured.errors, []);
  assert.equal(structured.buildLogEntries, undefined);
});

test("invokeXcodeCommand launch returns an error and skips local open when the build fails", async () => {
  const config: CliConfig = {
    name: "xcodemcpcli",
    version: "0.1.0",
    servers: {
      xcode: {
        transport: "stdio",
        command: "xcrun",
        args: ["mcpbridge"],
      },
    },
    xcode: {
      mcpServer: "xcode",
      mcpConnectTimeoutMs: 1000,
      mcpToolTimeoutMs: 1000,
      daemonStateDir: "/tmp/xcodemcpcli-state",
      daemonStartupTimeoutMs: 1000,
      scheme: "App",
      configuration: "Debug",
      derivedDataBasePath: "/tmp/DerivedData",
      toolHints: {
        build: "BuildProject",
      },
    },
    commands: [],
  };

  const report = await invokeXcodeCommand(
    {
      config,
      mcp: {
        listTools: async () => [{ name: "BuildProject" }],
        callTool: async () => ({
          isError: false,
          structuredContent: {
            buildResult: "The build failed",
            errors: [{ classification: "error", message: "compile failed" }],
          },
        }),
      } as never,
      globalFlags: {},
      log: () => undefined,
    },
    "launch",
    {},
  );

  const structured = report.result.structuredContent as Record<string, unknown>;
  assert.equal(report.route, "mcp");
  assert.equal(report.result.isError, true);
  assert.equal(structured.buildResult, "The build failed");
  assert.ok(report.logs.some((line) => line.includes("Build phase failed; skipping local app launch.")));
  assert.ok(report.logs.every((line) => !line.includes("Route: local launch")));
});

test("invokeXcodeCommand launch opens the app reported by the MCP build result", async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "xcodemcpcli-launch-app-result-"));
  t.after(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  const oldAppPath = path.join(tempDir, "ConfiguredDerivedData", "Build", "Products", "Debug", "App.app");
  const freshAppPath = path.join(tempDir, "McpDerivedData", "Build", "Products", "Debug", "App.app");
  await writeFakeAppBundle(oldAppPath);
  const oldTimestamp = new Date(Date.now() - 60_000);
  await utimes(oldAppPath, oldTimestamp, oldTimestamp);
  await writeFakeAppBundle(freshAppPath);

  const openScriptPath = path.join(tempDir, "fake-open.mjs");
  const openMarkerPath = path.join(tempDir, "opened-app.txt");
  await writeFile(
    openScriptPath,
    `#!/usr/bin/env node\nimport fs from "node:fs/promises";\nawait fs.writeFile(process.env.XCODEMCPCLI_TEST_OPEN_MARKER_PATH, process.argv[2] ?? "", "utf8");\n`,
    "utf8",
  );
  await chmod(openScriptPath, 0o755);

  const previousOpenCommand = process.env.XCODEMCPCLI_APP_LAUNCH_COMMAND;
  const previousOpenMarker = process.env.XCODEMCPCLI_TEST_OPEN_MARKER_PATH;
  process.env.XCODEMCPCLI_APP_LAUNCH_COMMAND = openScriptPath;
  process.env.XCODEMCPCLI_TEST_OPEN_MARKER_PATH = openMarkerPath;
  t.after(() => {
    if (previousOpenCommand === undefined) {
      delete process.env.XCODEMCPCLI_APP_LAUNCH_COMMAND;
    } else {
      process.env.XCODEMCPCLI_APP_LAUNCH_COMMAND = previousOpenCommand;
    }
    if (previousOpenMarker === undefined) {
      delete process.env.XCODEMCPCLI_TEST_OPEN_MARKER_PATH;
    } else {
      process.env.XCODEMCPCLI_TEST_OPEN_MARKER_PATH = previousOpenMarker;
    }
  });

  const config: CliConfig = {
    name: "xcodemcpcli",
    version: "0.1.0",
    servers: {
      xcode: {
        transport: "stdio",
        command: "xcrun",
        args: ["mcpbridge"],
      },
    },
    xcode: {
      mcpServer: "xcode",
      mcpConnectTimeoutMs: 1000,
      mcpToolTimeoutMs: 1000,
      daemonStateDir: "/tmp/xcodemcpcli-state",
      daemonStartupTimeoutMs: 1000,
      scheme: "App",
      configuration: "Debug",
      derivedDataBasePath: path.join(tempDir, "ConfiguredDerivedData"),
      toolHints: {
        build: "BuildProject",
      },
    },
    commands: [],
  };

  const report = await invokeXcodeCommand(
    {
      config,
      mcp: {
        listTools: async () => [{ name: "BuildProject" }],
        callTool: async () => ({
          isError: false,
          structuredContent: {
            buildResult: "Build succeeded.",
            appPath: freshAppPath,
          },
        }),
      } as never,
      globalFlags: {},
      log: () => undefined,
    },
    "launch",
    {},
  );

  const structured = report.result.structuredContent as Record<string, unknown>;
  const openedAppPath = await readFile(openMarkerPath, "utf8");
  assert.equal(report.route, "mcp");
  assert.equal(structured.appPath, freshAppPath);
  assert.equal(openedAppPath, freshAppPath);
  assert.ok(report.logs.some((line) => line.includes("Local launch app source: MCP build result")));
});

async function writeFakeAppBundle(appPath: string): Promise<void> {
  const executableName = path.basename(appPath, ".app");
  const executablePath = path.join(appPath, "Contents", "MacOS", executableName);
  await mkdir(path.dirname(executablePath), { recursive: true });
  await writeFile(executablePath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
}

test("invokeXcodeCommand launch extracts product app path from the MCP build log", async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "xcodemcpcli-launch-build-log-"));
  t.after(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  const staleAppPath = path.join(tempDir, "ConfiguredDerivedData", "Build", "Products", "Debug", "App.app");
  const builtAppPath = path.join(tempDir, "McpDerivedData", "Build", "Products", "Debug", "TestApp.app");
  await writeFakeAppBundle(staleAppPath);
  const staleTimestamp = new Date(Date.now() - 60_000);
  await utimes(staleAppPath, staleTimestamp, staleTimestamp);
  await writeFakeAppBundle(builtAppPath);

  const buildLogPath = path.join(tempDir, "build.log");
  await writeFile(
    buildLogPath,
    `Touch ${builtAppPath.replaceAll(" ", "\\ ")} (in target 'App' from project 'App')\n`,
    "utf8",
  );

  const openScriptPath = path.join(tempDir, "fake-open.mjs");
  const openMarkerPath = path.join(tempDir, "opened-app.txt");
  await writeFile(
    openScriptPath,
    `#!/usr/bin/env node\nimport fs from "node:fs/promises";\nawait fs.writeFile(process.env.XCODEMCPCLI_TEST_OPEN_MARKER_PATH, process.argv[2] ?? "", "utf8");\n`,
    "utf8",
  );
  await chmod(openScriptPath, 0o755);

  const previousOpenCommand = process.env.XCODEMCPCLI_APP_LAUNCH_COMMAND;
  const previousOpenMarker = process.env.XCODEMCPCLI_TEST_OPEN_MARKER_PATH;
  process.env.XCODEMCPCLI_APP_LAUNCH_COMMAND = openScriptPath;
  process.env.XCODEMCPCLI_TEST_OPEN_MARKER_PATH = openMarkerPath;
  t.after(() => {
    if (previousOpenCommand === undefined) {
      delete process.env.XCODEMCPCLI_APP_LAUNCH_COMMAND;
    } else {
      process.env.XCODEMCPCLI_APP_LAUNCH_COMMAND = previousOpenCommand;
    }
    if (previousOpenMarker === undefined) {
      delete process.env.XCODEMCPCLI_TEST_OPEN_MARKER_PATH;
    } else {
      process.env.XCODEMCPCLI_TEST_OPEN_MARKER_PATH = previousOpenMarker;
    }
  });

  const config: CliConfig = {
    name: "xcodemcpcli",
    version: "0.1.0",
    servers: {
      xcode: {
        transport: "stdio",
        command: "xcrun",
        args: ["mcpbridge"],
      },
    },
    xcode: {
      mcpServer: "xcode",
      mcpConnectTimeoutMs: 1000,
      mcpToolTimeoutMs: 1000,
      daemonStateDir: "/tmp/xcodemcpcli-state",
      daemonStartupTimeoutMs: 1000,
      scheme: "App",
      configuration: "Debug",
      derivedDataBasePath: path.join(tempDir, "ConfiguredDerivedData"),
      toolHints: {
        build: "BuildProject",
      },
    },
    commands: [],
  };

  const report = await invokeXcodeCommand(
    {
      config,
      mcp: {
        listTools: async () => [{ name: "BuildProject" }],
        callTool: async (_server: string, toolName: string) => {
          if (toolName === "GetBuildLog") {
            return {
              isError: false,
              structuredContent: {
                buildIsRunning: false,
                buildLogEntries: [],
                buildResult: "The build succeeded",
                fullLogPath: buildLogPath,
                totalFound: 0,
                truncated: false,
              },
            };
          }

          return {
            isError: false,
            structuredContent: {
              buildResult: "Build succeeded.",
            },
          };
        },
      } as never,
      globalFlags: {},
      log: () => undefined,
    },
    "launch",
    {
      "tab-identifier": "windowtab1",
    },
  );

  const structured = report.result.structuredContent as Record<string, unknown>;
  const openedAppPath = await readFile(openMarkerPath, "utf8");
  assert.equal(report.route, "mcp");
  assert.equal(structured.appPath, builtAppPath);
  assert.equal(openedAppPath, builtAppPath);
  assert.ok(report.logs.some((line) => line.includes("Local launch app source: MCP build log")));
});

test("invokeXcodeCommand resolves the matching build tab and retries stale MCP build artifacts via MCP", async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "xcodemcpcli-stale-build-"));
  t.after(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  const targetProjectPath = path.join(tempDir, "App.xcodeproj");
  const otherProjectPath = path.join(tempDir, "Other.xcodeproj");
  const staleLogPath = path.join(tempDir, "stale-build.log");
  await writeFile(staleLogPath, "stale");
  const staleTimestamp = new Date(Date.now() - 10_000);
  await utimes(staleLogPath, staleTimestamp, staleTimestamp);

  const config: CliConfig = {
    name: "xcodemcpcli",
    version: "0.1.0",
    servers: {
      xcode: {
        transport: "stdio",
        command: "xcrun",
        args: ["mcpbridge"],
      },
    },
    xcode: {
      mcpServer: "xcode",
      mcpConnectTimeoutMs: 1000,
      mcpToolTimeoutMs: 1000,
      daemonStateDir: "/tmp/xcodemcpcli-state",
      daemonStartupTimeoutMs: 1000,
      scheme: "App",
      configuration: "Debug",
      projectPath: targetProjectPath,
      derivedDataBasePath: "/tmp/DerivedData",
      toolHints: {
        build: "BuildProject",
      },
    },
    commands: [],
  };

  const buildInputs: Array<Record<string, unknown>> = [];
  const logs: string[] = [];
  let buildCallCount = 0;
  const report = await invokeXcodeCommand(
    {
      config,
      mcp: {
        listTools: async () => [{
          name: "BuildProject",
          inputSchema: {
            type: "object",
            properties: {
              tabIdentifier: { type: "string" },
            },
          },
        }],
        callTool: async (_server: string, toolName: string, input: Record<string, unknown>) => {
          if (toolName === "XcodeListWindows") {
            return {
              structuredContent: {
                message: `* tabIdentifier: wrongtab, workspacePath: ${otherProjectPath}\n* tabIdentifier: righttab, workspacePath: ${targetProjectPath}\n`,
              },
            };
          }
          if (toolName === "BuildProject") {
            buildCallCount += 1;
            buildInputs.push(input);
            if (buildCallCount === 1) {
              return {
                isError: false,
                structuredContent: {
                  buildResult: "The build failed",
                  errors: [{ classification: "error", message: "stale failure" }],
                  fullLogPath: staleLogPath,
                },
              };
            }

            const freshLogPath = path.join(tempDir, "fresh-build.log");
            await writeFile(freshLogPath, "fresh");
            return {
              isError: false,
              structuredContent: {
                buildResult: "The build failed",
                errors: [{ classification: "error", message: "fresh failure" }],
                fullLogPath: freshLogPath,
              },
            };
          }
          throw new Error(`Unexpected tool ${toolName}`);
        },
      } as never,
      globalFlags: {},
      log: (message: string) => {
        logs.push(message);
      },
    },
    "build",
    {},
  );

  const structured = report.result.structuredContent as Record<string, unknown>;
  assert.equal(report.route, "mcp");
  assert.equal(buildCallCount, 2);
  assert.equal(buildInputs[0]?.tabIdentifier, "righttab");
  assert.equal(buildInputs[1]?.tabIdentifier, "righttab");
  assert.ok(logs.some((line) => line.includes("Using tabIdentifier 'righttab' for MCP build run.")));
  assert.ok(logs.some((line) => line.includes("Retrying MCP 'build'") && line.includes("stale or from a previous cancelled action")));
  assert.equal((structured.errors as Array<Record<string, unknown>>)[0]?.message, "fresh failure");
});

test("invokeXcodeCommand detects cancelled MCP build results as stale and retries", async () => {
  const config: CliConfig = {
    name: "xcodemcpcli",
    version: "0.1.0",
    servers: {
      xcode: {
        transport: "stdio",
        command: "xcrun",
        args: ["mcpbridge"],
      },
    },
    xcode: {
      mcpServer: "xcode",
      mcpConnectTimeoutMs: 1000,
      mcpToolTimeoutMs: 1000,
      daemonStateDir: "/tmp/xcodemcpcli-state",
      daemonStartupTimeoutMs: 1000,
      scheme: "App",
      configuration: "Debug",
      derivedDataBasePath: "/tmp/DerivedData",
      toolHints: {
        build: "BuildProject",
      },
    },
    commands: [],
  };

  let buildCallCount = 0;
  const logs: string[] = [];
  const report = await invokeXcodeCommand(
    {
      config,
      mcp: {
        listTools: async () => [{ name: "BuildProject" }],
        callTool: async (_server: string, toolName: string) => {
          if (toolName !== "BuildProject") {
            throw new Error(`Unexpected tool ${toolName}`);
          }
          buildCallCount += 1;
          if (buildCallCount === 1) {
            return {
              isError: false,
              structuredContent: {
                buildResult: "Build cancelled.",
              },
            };
          }
          return {
            isError: false,
            structuredContent: {
              buildResult: "Build succeeded.",
              elapsedTime: 2.5,
            },
          };
        },
      } as never,
      globalFlags: {},
      log: (message: string) => logs.push(message),
    },
    "build",
    {},
  );

  assert.equal(report.route, "mcp");
  assert.equal(buildCallCount, 2);
  assert.ok(logs.some((line) => line.includes("Retrying MCP 'build'") && line.includes("stale or from a previous cancelled action")));
  const structured = report.result.structuredContent as Record<string, unknown>;
  assert.equal(structured.buildResult, "Build succeeded.");
});

test("invokeXcodeCommand throws when MCP build result is still cancelled after retry", async () => {
  const config: CliConfig = {
    name: "xcodemcpcli",
    version: "0.1.0",
    servers: {
      xcode: {
        transport: "stdio",
        command: "xcrun",
        args: ["mcpbridge"],
      },
    },
    xcode: {
      mcpServer: "xcode",
      mcpConnectTimeoutMs: 1000,
      mcpToolTimeoutMs: 1000,
      daemonStateDir: "/tmp/xcodemcpcli-state",
      daemonStartupTimeoutMs: 1000,
      scheme: "App",
      configuration: "Debug",
      derivedDataBasePath: "/tmp/DerivedData",
      toolHints: {
        build: "BuildProject",
      },
    },
    commands: [],
  };

  await assert.rejects(
    () => invokeXcodeCommand(
      {
        config,
        mcp: {
          listTools: async () => [{ name: "BuildProject" }],
          callTool: async () => ({
            isError: false,
            structuredContent: {
              buildResult: "Build cancelled.",
            },
          }),
        } as never,
        globalFlags: {},
        log: () => undefined,
      },
      "build",
      {},
    ),
    (error: Error) => {
      assert.match(error.message, /cancelled state after multiple retries/);
      return true;
    },
  );
});

test("invokeXcodeCommand enriches not-run MCP tests with build log diagnostics", async () => {
  const config: CliConfig = {
    name: "xcodemcpcli",
    version: "0.1.0",
    servers: {
      xcode: {
        transport: "stdio",
        command: "xcrun",
        args: ["mcpbridge"],
      },
    },
    xcode: {
      mcpServer: "xcode",
      mcpConnectTimeoutMs: 1000,
      mcpToolTimeoutMs: 1000,
      daemonStateDir: "/tmp/xcodemcpcli-state",
      daemonStartupTimeoutMs: 1000,
      scheme: "App",
      configuration: "Debug",
      derivedDataBasePath: "/tmp/DerivedData",
      toolHints: {
        test: "RunSomeTests",
      },
    },
    commands: [],
  };

  const calls: string[] = [];
  const report = await invokeXcodeCommand(
    {
      config,
      mcp: {
        listTools: async () => [{ name: "RunSomeTests" }],
        callTool: async (_server: string, toolName: string) => {
          calls.push(toolName);
          if (toolName === "XcodeListWindows") {
            return {
              content: [{ type: "text", text: "tabIdentifier: windowtab1, workspacePath: /tmp/App.xcodeproj" }],
            };
          }
          if (toolName === "GetBuildLog") {
            return {
              structuredContent: {
                buildResult: "The build failed",
                buildLogEntries: [
                  {
                    buildTask: "Compile WindowState.swift (arm64)",
                    emittedIssues: [
                      {
                        path: "/tmp/WindowState.swift",
                        line: 10,
                        message: "Cannot find 'contentVM' in scope",
                        severity: "error",
                      },
                    ],
                  },
                ],
                fullLogPath: "/tmp/build.log",
                totalFound: 1,
                truncated: false,
                buildIsRunning: false,
              },
            };
          }
          return {
            isError: false,
            structuredContent: {
              summary: "9 tests: 0 passed, 0 failed, 0 skipped, 0 expected failures, 9 not run",
              schemeName: "App",
              counts: { total: 9, passed: 0, failed: 0, skipped: 0, notRun: 9 },
              results: [],
              fullSummaryPath: "/tmp/tests.txt",
            },
          };
        },
      } as never,
      globalFlags: {},
      log: () => undefined,
    },
    "test",
    {
      selector: "AppTests/RenderingTests",
    },
  );

  const structured = report.result.structuredContent as Record<string, unknown>;
  assert.equal(report.route, "mcp");
  assert.ok(calls.includes("XcodeListWindows"));
  assert.ok(calls.includes("RunSomeTests"));
  assert.ok(calls.includes("GetBuildLog"));
  assert.equal(structured.buildLogPath, "/tmp/build.log");
  assert.ok(Array.isArray(structured.buildLogEntries));
});

test("invokeXcodeCommand splits multi-selector MCP tests into sequential runs", async () => {
  const config: CliConfig = {
    name: "xcodemcpcli",
    version: "0.1.0",
    servers: {
      xcode: {
        transport: "stdio",
        command: "xcrun",
        args: ["mcpbridge"],
      },
    },
    xcode: {
      mcpServer: "xcode",
      mcpConnectTimeoutMs: 1000,
      mcpToolTimeoutMs: 1000,
      daemonStateDir: "/tmp/xcodemcpcli-state",
      daemonStartupTimeoutMs: 1000,
      scheme: "App",
      configuration: "Debug",
      derivedDataBasePath: "/tmp/DerivedData",
      toolHints: {
        test: "RunSomeTests",
      },
    },
    commands: [],
  };

  const seenInputs: Array<Array<Record<string, unknown>>> = [];
  const report = await invokeXcodeCommand(
    {
      config,
      mcp: {
        listTools: async () => [{ name: "RunSomeTests" }],
        callTool: async (_server: string, toolName: string, input: Record<string, unknown>) => {
          if (toolName === "RunSomeTests") {
            const tests = Array.isArray(input.tests) ? input.tests as Array<Record<string, unknown>> : [];
            seenInputs.push(tests);
            const identifier = String(tests[0]?.testIdentifier ?? "");
            return {
              isError: false,
              structuredContent: {
                summary: "Test run finished.",
                schemeName: "App",
                counts: { total: 1, passed: 1, failed: 0, skipped: 0, notRun: 0, expectedFailures: 0 },
                results: [{ state: "passed", targetName: "AppTests", identifier, displayName: identifier, errors: [] }],
                fullSummaryPath: `/tmp/${identifier.replaceAll("/", "_")}.txt`,
                truncated: false,
                totalResults: 1,
              },
            };
          }
          throw new Error(`Unexpected tool ${toolName}`);
        },
      } as never,
      globalFlags: {},
      log: () => undefined,
    },
    "test",
    {
      "tab-identifier": "windowtab1",
      "only-testing": [
        "AppTests/FooTests/testA",
        "AppTests/BarTests/testB",
      ],
    },
  );

  const structured = report.result.structuredContent as Record<string, unknown>;
  assert.equal(report.route, "mcp");
  assert.deepEqual(seenInputs, [
    [{ targetName: "AppTests", testIdentifier: "FooTests/testA" }],
    [{ targetName: "AppTests", testIdentifier: "BarTests/testB" }],
  ]);
  assert.deepEqual(structured.counts, {
    total: 2,
    passed: 2,
    failed: 0,
    skipped: 0,
    notRun: 0,
    expectedFailures: 0,
  });
  assert.equal((structured.results as Array<unknown>).length, 2);
  assert.deepEqual(structured.fullSummaryPaths, [
    "/tmp/FooTests_testA.txt",
    "/tmp/BarTests_testB.txt",
  ]);
});
