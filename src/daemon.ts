import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  access,
  mkdir,
  open,
  readFile,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpManager } from "./mcp.js";
import type {
  CliConfig,
  CliContext,
  DaemonJobState,
  DaemonStatusResult,
  JobListResult,
  JobStatusResult,
  JobWaitResult,
  ParsedValues,
  ToolResultLike,
  XcodeExecutionReport,
} from "./types.js";
import { invokeXcodeCommand, renderToolResult, validateXcodeCommandInput } from "./xcode.js";
import type { XcodeAction } from "./xcode.js";

const DAEMON_PROTOCOL_VERSION = 1;
const MAX_COMPLETED_JOBS = 200;
const COMPLETED_JOB_RETENTION_MS = 1000 * 60 * 60;

type DaemonRequest =
  | {
      id: string;
      type: "status";
    }
  | {
      id: string;
      type: "stop";
    }
  | {
      id: string;
      type: "tools";
      refresh: boolean;
    }
  | {
      id: string;
      type: "call";
      tool: string;
      input: Record<string, unknown>;
      refresh: boolean;
    }
  | {
      id: string;
      type: "xcode";
      action: XcodeAction;
      values: ParsedValues;
      globalFlags: Record<string, unknown>;
    }
  | {
      id: string;
      type: "enqueue-xcode";
      action: XcodeAction;
      values: ParsedValues;
      globalFlags: Record<string, unknown>;
    }
  | {
      id: string;
      type: "job-status";
      ticket?: string;
      requestKey?: string;
    }
  | {
      id: string;
      type: "job-wait";
      ticket?: string;
      requestKey?: string;
    }
  | {
      id: string;
      type: "job-cancel";
      ticket?: string;
      requestKey?: string;
    }
  | {
      id: string;
      type: "job-list";
    };

type DaemonResponse =
  | {
      id: string;
      ok: true;
      payload:
        | DaemonStatusResult
        | JobListResult
        | JobStatusResult
        | JobWaitResult
        | XcodeExecutionReport
        | ToolResultLike
        | unknown;
    }
  | {
      id: string;
      ok: false;
      error: string;
    };

interface DaemonPaths {
  rootDir: string;
  socketPath: string;
  pidPath: string;
  startLockPath: string;
}

interface QueuedJob {
  ticket: string;
  action: XcodeAction;
  values: ParsedValues;
  globalFlags: Record<string, unknown>;
  fingerprint: string;
  state: DaemonJobState;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  report?: XcodeExecutionReport;
  error?: string;
  requestKey?: string;
  waiters: Array<(job: QueuedJob) => void>;
}

interface DaemonRuntime {
  mcp: McpManager;
  mcpBusy: boolean;
  xcodeBusy: boolean;
  queueWorkerRunning: boolean;
  server?: net.Server;
  activeTicket?: string;
  activeAction?: XcodeAction;
  activeSince?: number;
  jobs: Map<string, QueuedJob>;
  jobQueue: string[];
}

export async function executeXcodeViaDaemon(
  ctx: CliContext,
  action: XcodeAction,
  values: ParsedValues,
): Promise<void> {
  const status = (await requestDaemon(ctx.config, {
    id: randomUUID(),
    type: "enqueue-xcode",
    action,
    values,
    globalFlags: ctx.globalFlags,
  })) as JobStatusResult;

  ctx.error(formatSyncWaitLine(status, { prefix: "Submitted" }));

  const response = await waitForJobWithProgress(ctx, status.ticket);

  for (const message of response.logs) {
    ctx.error(message);
  }

  renderToolResult(ctx, response.result);
  if (response.result.isError) {
    process.exitCode = 1;
  }
}

export async function enqueueXcodeViaDaemon(
  ctx: CliContext,
  action: XcodeAction,
  values: ParsedValues,
): Promise<void> {
  const response = (await requestDaemon(ctx.config, {
    id: randomUUID(),
    type: "enqueue-xcode",
    action,
    values,
    globalFlags: ctx.globalFlags,
  })) as JobStatusResult;

  renderJobStatus(ctx, response, { prefix: "Enqueued" });
}

export async function printJobStatusViaDaemon(
  ctx: Pick<CliContext, "config" | "globalFlags" | "print">,
  locator: { ticket?: string; requestKey?: string },
): Promise<void> {
  const response = (await requestDaemon(ctx.config, {
    id: randomUUID(),
    type: "job-status",
    ...locator,
  })) as JobStatusResult;

  renderJobStatus(ctx, response);
}

export async function listJobsViaDaemon(
  ctx: Pick<CliContext, "config" | "globalFlags" | "print">,
): Promise<void> {
  const response = (await requestDaemon(ctx.config, {
    id: randomUUID(),
    type: "job-list",
  })) as JobListResult;

  if (ctx.globalFlags.json === true) {
    ctx.print(JSON.stringify(response, null, 2));
    return;
  }

  if (response.jobs.length === 0) {
    ctx.print("No jobs.");
    return;
  }

  for (const job of response.jobs) {
    const suffix =
      job.state === "queued" && typeof job.queuePosition === "number"
        ? ` (position ${job.queuePosition})`
        : job.state === "completed" && job.route
          ? ` via ${job.route}`
          : "";
    ctx.print(`${job.state.padEnd(9)} ${job.action.padEnd(5)} ${job.ticket}${suffix}`);
  }
}

export async function waitForJobViaDaemon(
  ctx: Pick<CliContext, "config" | "globalFlags" | "print" | "error">,
  locator: { ticket?: string; requestKey?: string },
): Promise<void> {
  const response = (await requestDaemon(ctx.config, {
    id: randomUUID(),
    type: "job-wait",
    ...locator,
  })) as JobWaitResult;

  if (ctx.globalFlags.json === true) {
    ctx.print(JSON.stringify(response, null, 2));
  } else if (response.report) {
    for (const message of response.report.logs) {
      ctx.error(message);
    }
    renderToolResult(ctx, response.report.result);
  } else {
    renderJobStatus(ctx, response.job);
  }

  if (
    response.job.state === "failed" ||
    response.job.state === "canceled" ||
    response.report?.result.isError
  ) {
    process.exitCode = 1;
  }
}

export async function cancelJobViaDaemon(
  ctx: Pick<CliContext, "config" | "globalFlags" | "print">,
  locator: { ticket?: string; requestKey?: string },
): Promise<void> {
  const response = (await requestDaemon(ctx.config, {
    id: randomUUID(),
    type: "job-cancel",
    ...locator,
  })) as JobStatusResult;

  renderJobStatus(ctx, response);
  if (response.state !== "canceled") {
    process.exitCode = 1;
  }
}

export async function listToolsViaDaemon(ctx: CliContext): Promise<void> {
  const response = (await requestDaemon(ctx.config, {
    id: randomUUID(),
    type: "tools",
    refresh: ctx.globalFlags.refresh === true,
  })) as unknown;

  if (ctx.globalFlags.json === true) {
    ctx.print(JSON.stringify(response, null, 2));
    return;
  }

  const tools = response as Array<{ name: string; description?: string }>;
  for (const tool of tools) {
    ctx.print(`${tool.name}${tool.description ? ` - ${tool.description}` : ""}`);
  }
}

export async function callToolViaDaemon(
  ctx: CliContext,
  tool: string,
  input: Record<string, unknown>,
): Promise<void> {
  const result = (await requestDaemon(ctx.config, {
    id: randomUUID(),
    type: "call",
    tool,
    input,
    refresh: ctx.globalFlags.refresh === true,
  })) as ToolResultLike;

  renderToolResult(ctx, result);
  if (result.isError) {
    process.exitCode = 1;
  }
}

export async function getDaemonStatus(config: CliConfig): Promise<DaemonStatusResult> {
  try {
    const status = (await sendRequest(config, {
      id: randomUUID(),
      type: "status",
    })) as DaemonStatusResult;
    return {
      ...status,
      protocolVersion: status.protocolVersion ?? 0,
    };
  } catch {
    const paths = getDaemonPaths(config);
    await cleanupStaleArtifacts(config);
    return {
      running: false,
      protocolVersion: DAEMON_PROTOCOL_VERSION,
      socketPath: paths.socketPath,
    };
  }
}

export async function ensureDaemonRunning(config: CliConfig): Promise<DaemonStatusResult> {
  const existing = await getDaemonStatus(config);
  if (existing.running && existing.protocolVersion === DAEMON_PROTOCOL_VERSION) {
    return existing;
  }

  if (existing.running) {
    await stopDaemon(config);
    await cleanupStaleArtifacts(config);
  }

  const paths = getDaemonPaths(config);
  await mkdir(paths.rootDir, { recursive: true });
  await cleanupStaleArtifacts(config);

  const lock = await tryAcquireStartLock(paths.startLockPath);
  if (lock) {
    try {
      await launchDaemon(config);
      await waitForSocket(config, paths.socketPath);
    } finally {
      await releaseStartLock(lock, paths.startLockPath);
    }
  } else {
    await waitForSocket(config, paths.socketPath);
  }

  return getDaemonStatus(config);
}

export async function warmDaemonConnection(config: CliConfig): Promise<void> {
  await sendRequest(config, {
    id: randomUUID(),
    type: "tools",
    refresh: false,
  });
}

export async function stopDaemon(config: CliConfig): Promise<DaemonStatusResult> {
  try {
    const result = (await sendRequest(config, {
      id: randomUUID(),
      type: "stop",
    })) as DaemonStatusResult;
    return result;
  } catch {
    await cleanupStaleArtifacts(config);
    return {
      running: false,
      protocolVersion: DAEMON_PROTOCOL_VERSION,
      socketPath: getDaemonPaths(config).socketPath,
    };
  }
}

export async function startDaemonServer(config: CliConfig): Promise<void> {
  const paths = getDaemonPaths(config);
  const runtime: DaemonRuntime = {
    mcp: new McpManager(config),
    mcpBusy: false,
    xcodeBusy: false,
    queueWorkerRunning: false,
    jobs: new Map(),
    jobQueue: [],
  };

  await mkdir(paths.rootDir, { recursive: true });
  await cleanupSocket(paths.socketPath);

  const server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    let buffer = "";

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex === -1) {
        return;
      }

      const raw = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      void handleSocketRequest(config, runtime, socket, raw);
    });
  });

  runtime.server = server;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(paths.socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });

  await writeFile(paths.pidPath, String(process.pid), "utf8");

  const shutdown = async () => {
    await runtime.mcp.closeAll();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await Promise.allSettled([
      unlink(paths.pidPath),
      unlink(paths.socketPath),
    ]);
  };

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      void shutdown().finally(() => {
        process.exit(0);
      });
    });
  }
}

function renderJobStatus(
  ctx: Pick<CliContext, "globalFlags" | "print">,
  status: JobStatusResult,
  options: { prefix?: string } = {},
): void {
  if (ctx.globalFlags.json === true) {
    ctx.print(JSON.stringify(status, null, 2));
    return;
  }

  ctx.print(formatJobStatusLine(status, options));
}

function getDaemonPaths(config: CliConfig): DaemonPaths {
  const rootDir = path.resolve(config.xcode.daemonStateDir);
  return {
    rootDir,
    socketPath: path.join(rootDir, "daemon.sock"),
    pidPath: path.join(rootDir, "daemon.pid"),
    startLockPath: path.join(rootDir, "daemon.start.lock"),
  };
}

async function requestDaemon(config: CliConfig, request: DaemonRequest): Promise<unknown> {
  await ensureDaemonRunning(config);
  return sendRequest(config, request);
}

async function sendRequest(config: CliConfig, request: DaemonRequest): Promise<unknown> {
  const paths = getDaemonPaths(config);

  return new Promise<unknown>((resolve, reject) => {
    const client = net.createConnection(paths.socketPath);
    client.setEncoding("utf8");

    let buffer = "";

    client.on("connect", () => {
      client.write(`${JSON.stringify(request)}\n`);
    });

    client.on("data", (chunk: string) => {
      buffer += chunk;
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex === -1) {
        return;
      }

      const raw = buffer.slice(0, newlineIndex);
      client.end();

      try {
        const response = JSON.parse(raw) as DaemonResponse;
        if (!response.ok) {
          reject(new Error(response.error));
          return;
        }
        resolve(response.payload);
      } catch (error) {
        reject(error);
      }
    });

    client.on("error", reject);
  });
}

async function handleSocketRequest(
  config: CliConfig,
  runtime: DaemonRuntime,
  socket: net.Socket,
  raw: string,
): Promise<void> {
  let response: DaemonResponse;

  try {
    const request = JSON.parse(raw) as DaemonRequest;
    const payload = await dispatchRequest(config, runtime, request);
    response = {
      id: request.id,
      ok: true,
      payload,
    };
  } catch (error) {
    response = {
      id: safeRequestId(raw),
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  socket.end(`${JSON.stringify(response)}\n`);
}

async function dispatchRequest(
  config: CliConfig,
  runtime: DaemonRuntime,
  request: DaemonRequest,
): Promise<unknown> {
  switch (request.type) {
    case "status":
      return buildDaemonStatus(config, runtime);

    case "stop": {
      const response: DaemonStatusResult = {
        ...buildDaemonStatus(config, runtime),
        running: false,
      };

      setImmediate(() => {
        process.kill(process.pid, "SIGTERM");
      });

      return response;
    }

    case "tools": {
      if (runtime.mcpBusy || runtime.xcodeBusy) {
        throw new Error("Daemon MCP session is busy with another request.");
      }

      runtime.mcpBusy = true;
      try {
        return await runtime.mcp.listTools(config.xcode.mcpServer, request.refresh);
      } finally {
        runtime.mcpBusy = false;
      }
    }

    case "call": {
      if (runtime.mcpBusy || runtime.xcodeBusy) {
        throw new Error("Daemon MCP session is busy with another request.");
      }

      runtime.mcpBusy = true;
      try {
        if (request.refresh) {
          await runtime.mcp.listTools(config.xcode.mcpServer, true);
        }
        return (await runtime.mcp.callTool(
          config.xcode.mcpServer,
          request.tool,
          request.input,
        )) as ToolResultLike;
      } finally {
        runtime.mcpBusy = false;
      }
    }

    case "xcode": {
      const status = enqueueJob(config, runtime, request.action, request.values, request.globalFlags);
      const finished = await waitForTerminalJob(runtime, status.ticket);
      if (finished.report) {
        return finished.report;
      }
      throw new Error(finished.error ?? `Xcode ${finished.action} job '${finished.ticket}' failed.`);
    }

    case "enqueue-xcode":
      return enqueueJob(config, runtime, request.action, request.values, request.globalFlags);

    case "job-status":
      return snapshotJob(runtime, resolveJob(runtime, request.ticket, request.requestKey));

    case "job-wait":
      return createJobWaitResult(
        runtime,
        await waitForTerminalJob(runtime, resolveJob(runtime, request.ticket, request.requestKey).ticket),
      );

    case "job-cancel":
      return cancelJob(runtime, resolveJob(runtime, request.ticket, request.requestKey).ticket);

    case "job-list":
      return {
        jobs: listJobs(runtime),
      } satisfies JobListResult;
  }
}

async function waitForJobWithProgress(
  ctx: Pick<CliContext, "config" | "globalFlags" | "error">,
  ticket: string,
): Promise<XcodeExecutionReport> {
  const pollIntervalMs = Math.max(100, ctx.config.xcode.daemonPollIntervalMs ?? 1000);
  const heartbeatIntervalMs = Math.max(
    pollIntervalMs,
    ctx.config.xcode.daemonHeartbeatIntervalMs ?? 15000,
  );
  let previousLine: string | null = null;
  let lastHeartbeatAt = Date.now();

  while (true) {
    const status = (await requestDaemon(ctx.config, {
      id: randomUUID(),
      type: "job-status",
      ticket,
    })) as JobStatusResult;

    if (isTerminalJobStatus(status)) {
      const result = (await requestDaemon(ctx.config, {
        id: randomUUID(),
        type: "job-wait",
        ticket,
      })) as JobWaitResult;

      if (result.report) {
        return result.report;
      }

      throw new Error(result.job.error ?? `Xcode ${result.job.action} ticket ${ticket} failed.`);
    }

    const line = formatSyncWaitLine(status, { prefix: "Still waiting on" });
    const now = Date.now();
    if (line !== previousLine || now - lastHeartbeatAt >= heartbeatIntervalMs) {
      ctx.error(line);
      previousLine = line;
      lastHeartbeatAt = now;
    }

    await delay(pollIntervalMs);
  }
}

function formatSyncWaitLine(
  status: JobStatusResult,
  options: { prefix?: string } = {},
): string {
  const verb = options.prefix ?? "Waiting on";
  switch (status.state) {
    case "queued":
      return `${verb} ${status.action} ticket ${status.ticket}; this same call is still active and will keep waiting for the final result. The job is queued${typeof status.queuePosition === "number" ? ` (position ${status.queuePosition})` : ""}. Use xcodemcpcli job wait ${status.ticket} only if you need to reconnect later.`;
    case "running":
      return `${verb} ${status.action} ticket ${status.ticket}; this same call is still active and will keep waiting for the final result. The job is running. Use xcodemcpcli job wait ${status.ticket} only if you need to reconnect later.`;
    case "completed":
      return `${verb} ${status.action} ticket ${status.ticket} completed${status.route ? ` via ${status.route}` : ""}${status.resultIsError ? " with errors" : ""}.`;
    case "failed":
      return `${verb} ${status.action} ticket ${status.ticket} failed: ${status.error ?? "unknown error"}`;
    case "canceled":
      return `${verb} ${status.action} ticket ${status.ticket} canceled.`;
  }
}

function formatJobStatusLine(
  status: JobStatusResult,
  options: { prefix?: string } = {},
): string {
  const verb = options.prefix ?? "Job";
  switch (status.state) {
    case "queued":
      return `${verb} ${status.action} ticket ${status.ticket} is queued${typeof status.queuePosition === "number" ? ` (position ${status.queuePosition})` : ""}. Check: xcodemcpcli job status ${status.ticket}. Wait: xcodemcpcli job wait ${status.ticket}.`;
    case "running":
      return `${verb} ${status.action} ticket ${status.ticket} is running. Check: xcodemcpcli job status ${status.ticket}. Wait: xcodemcpcli job wait ${status.ticket}.`;
    case "completed":
      return `${verb} ${status.action} ticket ${status.ticket} completed${status.route ? ` via ${status.route}` : ""}${status.resultIsError ? " with errors" : ""}.`;
    case "failed":
      return `${verb} ${status.action} ticket ${status.ticket} failed: ${status.error ?? "unknown error"}`;
    case "canceled":
      return `${verb} ${status.action} ticket ${status.ticket} canceled.`;
  }
}

function buildDaemonStatus(config: CliConfig, runtime: DaemonRuntime): DaemonStatusResult {
  return {
    running: true,
    protocolVersion: DAEMON_PROTOCOL_VERSION,
    pid: process.pid,
    socketPath: getDaemonPaths(config).socketPath,
    mcpBusy: runtime.mcpBusy || runtime.xcodeBusy,
    connectedServers: runtime.mcp.getConnectedServers(),
    activeTicket: runtime.activeTicket,
    activeAction: runtime.activeAction,
    activeSince: runtime.activeSince ? new Date(runtime.activeSince).toISOString() : undefined,
    queueDepth: runtime.jobQueue.length,
  };
}

function enqueueJob(
  config: CliConfig,
  runtime: DaemonRuntime,
  action: XcodeAction,
  values: ParsedValues,
  globalFlags: Record<string, unknown>,
): JobStatusResult {
  pruneCompletedJobs(runtime);
  validateXcodeCommandInput(
    {
      config,
      globalFlags,
    },
    action,
    values,
  );

  const requestKey = stringFlag(globalFlags["request-key"]);
  const fingerprint = createRequestFingerprint(action, values, globalFlags);
  const reusable = requestKey
    ? findReusableJob(runtime, action, requestKey, fingerprint)
    : null;
  if (reusable) {
    return snapshotJob(runtime, reusable);
  }

  const ticket = randomUUID();
  const job: QueuedJob = {
    ticket,
    action,
    values,
    globalFlags,
    fingerprint,
    state: "queued",
    createdAt: Date.now(),
    requestKey,
    waiters: [],
  };

  runtime.jobs.set(ticket, job);
  runtime.jobQueue.push(ticket);
  void drainJobQueue(config, runtime);
  return snapshotJob(runtime, job);
}

async function drainJobQueue(config: CliConfig, runtime: DaemonRuntime): Promise<void> {
  if (runtime.queueWorkerRunning) {
    return;
  }

  runtime.queueWorkerRunning = true;
  try {
    while (runtime.jobQueue.length > 0) {
      if (runtime.mcpBusy) {
        await delay(100);
        continue;
      }

      const ticket = runtime.jobQueue.shift();
      if (!ticket) {
        continue;
      }

      const job = runtime.jobs.get(ticket);
      if (!job) {
        continue;
      }

      if (job.state === "canceled") {
        continue;
      }

      runtime.activeTicket = ticket;
      runtime.activeAction = job.action;
      runtime.activeSince = Date.now();
      runtime.xcodeBusy = true;
      job.state = "running";
      job.startedAt = Date.now();

      try {
        job.report = await invokeXcodeCommand(
          {
            config,
            mcp: runtime.mcp,
            globalFlags: job.globalFlags,
            log: () => {
              // Logs are already captured in the final report.
            },
          },
          job.action,
          job.values,
        );
        job.state = "completed";
      } catch (error) {
        job.state = "failed";
        job.error = extractErrorMessage(error);
      } finally {
        job.finishedAt = Date.now();
        runtime.activeTicket = undefined;
        runtime.activeAction = undefined;
        runtime.activeSince = undefined;
        runtime.xcodeBusy = false;
        settleJobWaiters(job);
        pruneCompletedJobs(runtime);
      }
    }
  } finally {
    runtime.queueWorkerRunning = false;
    if (runtime.jobQueue.length > 0) {
      void drainJobQueue(config, runtime);
    }
  }
}

function getJob(runtime: DaemonRuntime, ticket: string): QueuedJob {
  const job = runtime.jobs.get(ticket);
  if (!job) {
    throw new Error(`Unknown job ticket '${ticket}'.`);
  }
  return job;
}

async function waitForTerminalJob(runtime: DaemonRuntime, ticket: string): Promise<QueuedJob> {
  const existing = getJob(runtime, ticket);
  if (isTerminalJob(existing)) {
    return existing;
  }

  return new Promise<QueuedJob>((resolve) => {
    existing.waiters.push(resolve);
  });
}

function settleJobWaiters(job: QueuedJob): void {
  const waiters = [...job.waiters];
  job.waiters.length = 0;
  for (const waiter of waiters) {
    waiter(job);
  }
}

function snapshotJob(runtime: DaemonRuntime, job: QueuedJob): JobStatusResult {
  return {
    ticket: job.ticket,
    requestKey: job.requestKey,
    action: job.action,
    state: job.state,
    createdAt: new Date(job.createdAt).toISOString(),
    startedAt: job.startedAt ? new Date(job.startedAt).toISOString() : undefined,
    finishedAt: job.finishedAt ? new Date(job.finishedAt).toISOString() : undefined,
    queuePosition: getQueuePosition(runtime, job),
    route: job.report?.route,
    resultIsError: job.report?.result.isError,
    error: job.error,
  };
}

function createJobWaitResult(runtime: DaemonRuntime, job: QueuedJob): JobWaitResult {
  return {
    job: snapshotJob(runtime, job),
    report: job.report,
  };
}

function listJobs(runtime: DaemonRuntime): JobStatusResult[] {
  return [...runtime.jobs.values()]
    .sort((left, right) => compareJobs(runtime, left, right))
    .map((job) => snapshotJob(runtime, job));
}

function getQueuePosition(runtime: DaemonRuntime, job: QueuedJob): number | null {
  if (job.state !== "queued") {
    return null;
  }

  const index = runtime.jobQueue.indexOf(job.ticket);
  return index === -1 ? null : index + 1;
}

function findReusableJob(
  runtime: DaemonRuntime,
  action: XcodeAction,
  requestKey: string,
  fingerprint: string,
): QueuedJob | null {
  for (const job of runtime.jobs.values()) {
    if (job.action === action && job.requestKey === requestKey) {
      if (isTerminalJob(job)) {
        continue;
      }
      if (job.fingerprint !== fingerprint) {
        throw new Error(
          `Request key '${requestKey}' already maps to ticket '${job.ticket}' for a different ${action} request.`,
        );
      }
      return job;
    }
  }

  return null;
}

function resolveJob(
  runtime: DaemonRuntime,
  ticket?: string,
  requestKey?: string,
): QueuedJob {
  if (typeof ticket === "string" && ticket.trim()) {
    return getJob(runtime, ticket);
  }

  if (typeof requestKey === "string" && requestKey.trim()) {
    const matching = [...runtime.jobs.values()]
      .filter((job) => job.requestKey === requestKey)
      .sort((left, right) => right.createdAt - left.createdAt);
    const latest = matching[0];
    if (!latest) {
      throw new Error(`Unknown request key '${requestKey}'.`);
    }
    return latest;
  }

  throw new Error("Provide either a ticket or --request-key.");
}

function cancelJob(runtime: DaemonRuntime, ticket: string): JobStatusResult {
  const job = getJob(runtime, ticket);

  if (job.state === "queued") {
    job.state = "canceled";
    job.error = "Canceled before execution.";
    job.finishedAt = Date.now();
    runtime.jobQueue = runtime.jobQueue.filter((queuedTicket) => queuedTicket !== ticket);
    settleJobWaiters(job);
    pruneCompletedJobs(runtime);
    return snapshotJob(runtime, job);
  }

  if (job.state === "canceled") {
    return snapshotJob(runtime, job);
  }

  if (job.state === "running") {
    throw new Error(`Job '${ticket}' is already running and cannot be canceled.`);
  }

  throw new Error(`Job '${ticket}' is already ${job.state} and cannot be canceled.`);
}

function pruneCompletedJobs(runtime: DaemonRuntime): void {
  const now = Date.now();
  const terminal = [...runtime.jobs.values()]
    .filter(isTerminalJob)
    .sort(
      (left, right) =>
        (left.finishedAt ?? left.createdAt) - (right.finishedAt ?? right.createdAt),
    );

  for (const job of terminal) {
    const finishedAt = job.finishedAt ?? job.createdAt;
    if (now - finishedAt <= COMPLETED_JOB_RETENTION_MS) {
      continue;
    }
    runtime.jobs.delete(job.ticket);
  }

  const retained = [...runtime.jobs.values()]
    .filter(isTerminalJob)
    .sort(
      (left, right) =>
        (left.finishedAt ?? left.createdAt) - (right.finishedAt ?? right.createdAt),
    );

  const overflow = retained.length - MAX_COMPLETED_JOBS;
  if (overflow <= 0) {
    return;
  }

  for (const job of retained.slice(0, overflow)) {
    runtime.jobs.delete(job.ticket);
  }
}

function isTerminalJob(job: QueuedJob): boolean {
  return job.state === "completed" || job.state === "failed" || job.state === "canceled";
}

function isTerminalJobStatus(status: JobStatusResult): boolean {
  return status.state === "completed" || status.state === "failed" || status.state === "canceled";
}

function stringFlag(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function createRequestFingerprint(
  action: XcodeAction,
  values: ParsedValues,
  globalFlags: Record<string, unknown>,
): string {
  return stableStringify({
    action,
    values: pruneUndefined(values),
    globalFlags: pruneUndefined(filterRequestFingerprintFlags(globalFlags)),
  });
}

function filterRequestFingerprintFlags(
  globalFlags: Record<string, unknown>,
): Record<string, unknown> {
  const filtered: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(globalFlags)) {
    if (key === "async" || key === "json" || key === "request-key" || key === "yes") {
      continue;
    }
    filtered[key] = value;
  }

  return filtered;
}

function pruneUndefined(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => pruneUndefined(item));
  }

  if (value && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, entryValue]) => entryValue !== undefined)
      .map(([key, entryValue]) => [key, pruneUndefined(entryValue)] as const);
    return Object.fromEntries(entries);
  }

  return value;
}

function stableStringify(value: unknown): string {
  return JSON.stringify(sortForStableStringify(value));
}

function sortForStableStringify(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sortForStableStringify(item));
  }

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entryValue]) => [key, sortForStableStringify(entryValue)]),
    );
  }

  return value;
}

function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return typeof error === "string" ? error : JSON.stringify(error);
}

function compareJobs(runtime: DaemonRuntime, left: QueuedJob, right: QueuedJob): number {
  const leftRank = jobStateRank(runtime, left);
  const rightRank = jobStateRank(runtime, right);
  if (leftRank !== rightRank) {
    return leftRank - rightRank;
  }

  const leftTime = left.finishedAt ?? left.startedAt ?? left.createdAt;
  const rightTime = right.finishedAt ?? right.startedAt ?? right.createdAt;
  return rightTime - leftTime;
}

function jobStateRank(runtime: DaemonRuntime, job: QueuedJob): number {
  if (runtime.activeTicket === job.ticket || job.state === "running") {
    return 0;
  }
  if (job.state === "queued") {
    return 1;
  }
  if (job.state === "failed") {
    return 2;
  }
  if (job.state === "canceled") {
    return 3;
  }
  return 4;
}

async function tryAcquireStartLock(lockPath: string) {
  try {
    return await open(lockPath, "wx");
  } catch {
    return null;
  }
}

async function releaseStartLock(
  lock: Awaited<ReturnType<typeof tryAcquireStartLock>>,
  lockPath: string,
): Promise<void> {
  if (!lock) {
    return;
  }

  await lock.close();
  await rm(lockPath, { force: true });
}

async function waitForSocket(config: CliConfig, socketPath: string): Promise<void> {
  const deadline = Date.now() + config.xcode.daemonStartupTimeoutMs;

  while (Date.now() < deadline) {
    try {
      await access(socketPath);
      await sendRequest(config, {
        id: randomUUID(),
        type: "status",
      });
      return;
    } catch {
      await delay(150);
    }
  }

  throw new Error(
    `Timed out after ${config.xcode.daemonStartupTimeoutMs}ms while waiting for the daemon socket.`,
  );
}

async function launchDaemon(config: CliConfig): Promise<void> {
  const { command, args } = await getDaemonLaunchSpec();
  const child = spawn(command, args, {
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      XCODEMCPCLI_DAEMON_STATE_DIR: config.xcode.daemonStateDir,
    },
  });

  child.unref();
}

async function getDaemonLaunchSpec(): Promise<{ command: string; args: string[] }> {
  const currentScript = process.argv[1];
  if (currentScript && currentScript.endsWith(".js")) {
    return {
      command: process.execPath,
      args: [currentScript, "daemon-run"],
    };
  }

  const buildEntry = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../build/index.js",
  );
  await access(buildEntry);
  return {
    command: process.execPath,
    args: [buildEntry, "daemon-run"],
  };
}

async function cleanupStaleArtifacts(config: CliConfig): Promise<void> {
  const paths = getDaemonPaths(config);
  const pid = await readPid(paths.pidPath);
  const alive = pid ? isProcessAlive(pid) : false;

  if (!alive) {
    await Promise.allSettled([
      cleanupSocket(paths.socketPath),
      rm(paths.pidPath, { force: true }),
    ]);
  }
}

async function cleanupSocket(socketPath: string): Promise<void> {
  try {
    await unlink(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

async function readPid(pidPath: string): Promise<number | null> {
  try {
    const raw = (await readFile(pidPath, "utf8")).trim();
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function safeRequestId(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as { id?: string };
    return parsed.id ?? "unknown";
  } catch {
    return "unknown";
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
