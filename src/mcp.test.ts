import test from "node:test";
import assert from "node:assert/strict";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { McpManager, normalizeToolCallResult, validateAndNormalizeToolResult } from "./mcp.js";
import type { CliConfig } from "./types.js";

test("normalizeToolCallResult adds missing test result errors arrays", () => {
  const result = normalizeToolCallResult("RunSomeTests", {
    structuredContent: {
      summary: "Test run finished.",
      counts: { total: 1, passed: 1, failed: 0, skipped: 0, expectedFailures: 0, notRun: 0 },
      schemeName: "App",
      truncated: false,
      totalResults: 1,
      fullSummaryPath: "/tmp/summary.txt",
      results: [
        {
          targetName: "AppTests",
          identifier: "RenderingTests/testExample",
          state: "passed",
        },
      ],
    },
  });

  assert.deepEqual((result as { structuredContent: { results: Array<Record<string, unknown>> } }).structuredContent.results[0], {
    targetName: "AppTests",
    identifier: "RenderingTests/testExample",
    displayName: "RenderingTests/testExample",
    state: "passed",
    errors: [],
  });
});

test("validateAndNormalizeToolResult accepts repaired RunSomeTests payloads", () => {
  const result = validateAndNormalizeToolResult(
    "RunSomeTests",
    {
      type: "object",
      properties: {
        summary: { type: "string" },
        counts: { type: "object" },
        schemeName: { type: "string" },
        truncated: { type: "boolean" },
        totalResults: { type: "integer" },
        fullSummaryPath: { type: "string" },
        results: {
          type: "array",
          items: {
            type: "object",
            properties: {
              targetName: { type: "string" },
              identifier: { type: "string" },
              displayName: { type: "string" },
              state: { type: "string" },
              errors: {
                type: "array",
                items: { type: "string" },
              },
            },
            required: ["targetName", "identifier", "displayName", "state", "errors"],
          },
        },
      },
      required: ["summary", "counts", "results", "schemeName", "truncated", "totalResults", "fullSummaryPath"],
    },
    {
      structuredContent: {
        summary: "Test run finished.",
        counts: { total: 1, passed: 1, failed: 0, skipped: 0, expectedFailures: 0, notRun: 0 },
        schemeName: "App",
        truncated: false,
        totalResults: 1,
        fullSummaryPath: "/tmp/summary.txt",
        results: [
          {
            targetName: "AppTests",
            identifier: "RenderingTests/testExample",
            state: "passed",
          },
        ],
      },
    },
  );

  assert.deepEqual((result as { structuredContent: { results: Array<Record<string, unknown>> } }).structuredContent.results[0]?.errors, []);
});

test("validateAndNormalizeToolResult still rejects irreparable schema mismatches", () => {
  assert.throws(
    () => validateAndNormalizeToolResult(
      "RunSomeTests",
      {
        type: "object",
        properties: {
          results: {
            type: "array",
            items: {
              type: "object",
              properties: {
                targetName: { type: "string" },
                identifier: { type: "string" },
                displayName: { type: "string" },
                state: { type: "string" },
                errors: {
                  type: "array",
                  items: { type: "string" },
                },
              },
              required: ["targetName", "identifier", "displayName", "state", "errors"],
            },
          },
        },
        required: ["results"],
      },
      {
        structuredContent: {
          results: [
            {
              identifier: "RenderingTests/testExample",
              state: "passed",
            },
          ],
        },
      },
    ),
    (error) => error instanceof McpError && error.message.includes("Structured content does not match"),
  );
});

test("McpManager.callTool repairs known Xcode test payloads before validation", async () => {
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
      toolHints: {},
    },
    commands: [],
  };

  const manager = new McpManager(config);
  (manager as unknown as { sessions: Map<string, unknown> }).sessions.set("xcode", {
    client: {
      listTools: async () => ({
        tools: [
          {
            name: "RunSomeTests",
            outputSchema: {
              type: "object",
              properties: {
                summary: { type: "string" },
                counts: { type: "object" },
                schemeName: { type: "string" },
                truncated: { type: "boolean" },
                totalResults: { type: "integer" },
                fullSummaryPath: { type: "string" },
                results: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      targetName: { type: "string" },
                      identifier: { type: "string" },
                      displayName: { type: "string" },
                      state: { type: "string" },
                      errors: {
                        type: "array",
                        items: { type: "string" },
                      },
                    },
                    required: ["targetName", "identifier", "displayName", "state", "errors"],
                  },
                },
              },
              required: ["summary", "counts", "results", "schemeName", "truncated", "totalResults", "fullSummaryPath"],
            },
          },
        ],
      }),
      request: async () => ({
        structuredContent: {
          summary: "Test run finished.",
          counts: { total: 1, passed: 1, failed: 0, skipped: 0, expectedFailures: 0, notRun: 0 },
          schemeName: "App",
          truncated: false,
          totalResults: 1,
          fullSummaryPath: "/tmp/summary.txt",
          results: [
            {
              targetName: "AppTests",
              identifier: "RenderingTests/testExample",
              state: "passed",
            },
          ],
        },
      }),
    },
    transport: {
      close: async () => undefined,
    },
  });

  const result = await manager.callTool("xcode", "RunSomeTests", {
    tabIdentifier: "A",
    tests: [],
  });

  assert.deepEqual((result as { structuredContent: { results: Array<Record<string, unknown>> } }).structuredContent.results[0]?.errors, []);
});

test("McpManager.callTool forwards the configured timeout to the SDK request", async () => {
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
      mcpToolTimeoutMs: 3_600_000,
      mcpTestToolTimeoutMs: 3_600_000,
      daemonStateDir: "/tmp/xcodemcpcli-state",
      daemonStartupTimeoutMs: 1000,
      scheme: "App",
      configuration: "Debug",
      derivedDataBasePath: "/tmp/DerivedData",
      toolHints: {},
    },
    commands: [],
  };

  let seenTimeout: number | undefined;
  const manager = new McpManager(config);
  (manager as unknown as { sessions: Map<string, unknown> }).sessions.set("xcode", {
    client: {
      listTools: async () => ({
        tools: [
          {
            name: "RunSomeTests",
          },
        ],
      }),
      request: async (
        _request: unknown,
        _schema: unknown,
        options?: { timeout?: number },
      ) => {
        seenTimeout = options?.timeout;
        return {
          structuredContent: {
            summary: "Test run finished.",
            counts: { total: 1, passed: 1, failed: 0, skipped: 0, expectedFailures: 0, notRun: 0 },
            schemeName: "App",
            truncated: false,
            totalResults: 1,
            fullSummaryPath: "/tmp/summary.txt",
            results: [
              {
                targetName: "AppTests",
                identifier: "RenderingTests/testExample",
                displayName: "RenderingTests/testExample",
                state: "passed",
                errors: [],
              },
            ],
          },
        };
      },
    },
    transport: {
      close: async () => undefined,
    },
  });

  await manager.callTool("xcode", "RunSomeTests", {
    tabIdentifier: "A",
    tests: [],
  }, 3_600_000);

  assert.equal(seenTimeout, 3_600_000);
});
