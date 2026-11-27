import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { browserUrl, openBrowser } from "./browser-launch.js";
import { listenErrorMessage } from "./cli.js";
import { throwIfAborted } from "./abort-error.js";
import { readServerSentEvents } from "./sse.js";
import { logServerError } from "./server-log.js";
import { builtInCommand } from "./built-in-commands.js";
import {
  addMarketplace,
  checkPluginUpdates,
  installedPluginKey,
  installPlugin,
  listMarketplacePlugins,
  loadInstalledPlugins,
  loadMarketplaceRegistry,
  parsePluginCommand,
  planPluginInstall,
  planPluginUpdate,
  pluginKey,
  projectPluginKeys,
  removeMarketplace,
  renderInstalledPlugins,
  renderMarketplaceList,
  renderMarketplaceUpdate,
  renderPluginInstalled,
  renderPluginInstallPlan,
  renderPluginList,
  renderPluginOverview,
  renderPluginUpdated,
  renderPluginUpdatePlan,
  renderPluginUpdateReport,
  uninstallPlugin,
  updateMarketplaces,
  updatePlugin,
  userPluginStates,
} from "./plugins.js";
import { SessionStore } from "./store.js";
import { ProviderCatalog } from "./provider-catalog.js";
import {
  loadSettings,
  loadSettingsSource,
  parseSettingsSource,
  saveSettingsSource,
  sessionEnabledPlugins,
  settingsForEditor,
  settingsSourceFromEditor,
  writeEnabledPlugin,
  type AmberSettings,
} from "./settings.js";
import { SETTINGS_TEMPLATE_SOURCE } from "./settings-template.js";
import { loadProjectInstructions, loadUserInstructions } from "./user-instructions.js";
import { AuthStorage } from "./auth-storage.js";
import { OpenAICodexAuth } from "./openai-codex-oauth.js";
import { buildProviderHistory, isModelMessage, isProviderMessage, providerWindowStart } from "./history.js";
import { generateSessionTitle, shouldAutoNameSession } from "./session-title.js";
import { estimateHistoryTokens, formatCompactionBanner, generateCompactionSummary, shouldAutoCompact } from "./compaction.js";
import { BASH_TOOL, BashExecutor, parseBashInput } from "./bash-tool.js";
import { BackgroundTaskManager, type BackgroundTask } from "./background-tasks.js";
import type { BackgroundAgentSource } from "./task-tools.js";
import { executeRegularTool, isRegularTool } from "./tool-execution.js";
import { collectProviderRound } from "./provider-round.js";
import {
  discoverNestedProjectRoots,
  discoverSkills,
  expandSkill,
  invocableSkills,
  parseSkillInput,
  renderSkillReminder,
  resolveSkill,
  resolveSkillModel,
  skillInvocationPreview,
  SKILL_TOOL_NAME,
  type SkillDefinition,
  type SkillDiscoveryContext,
} from "./skill-tool.js";
import { clearReadCache, executeFileTool, FILE_TOOLS } from "./file-tools.js";
import {
  formatGoalReminder,
  GOAL_COMPLETE_TOOL,
  GOAL_COMPLETE_TOOL_NAME,
  MAX_GOAL_LENGTH,
  parseGoalCompleteInput,
} from "./goal.js";
import { completeDirectories, completeDirectoryRoots, completeFiles } from "./directory-completion.js";
import { ToolLoopTracker, formatToolLoopError, formatToolLoopNudge } from "./tool-loop-tracker.js";
import {
  AGENT_TOOL_NAME,
  getAgentDefinition,
  parseAgentInput,
  resolveAgentModel,
  startAgentRuns,
  type AgentDefinition,
} from "./agent-tool.js";
import { ActiveSessionRuns, abortSessionOperations } from "./session-aborts.js";
import { SessionInputPriorityQueue, type QueuedSessionInput } from "./session-queue.js";
import { pageSessionMessages, paginateSession } from "./session-pagination.js";
import { aggregateCacheUsage, aggregateSessionTokenUsage, markCacheUsageReset, RECENT_CACHE_REQUESTS } from "./cache-usage.js";
import {
  ASK_USER_QUESTION_TOOL_NAME,
  AskUserQuestionManager,
  formatAskUserQuestionResult,
  parseAskUserQuestionInput,
} from "./ask-user-question-tool.js";
import {
  buildClaudeCodeAgentSystemPrompt,
  buildClaudeCodeSystemPrompt,
  createClaudeCodeTools,
  injectClaudeCodeUserContext,
  structureClaudeCodeUserMessages,
  toolsForAgentMode,
  toolsForPlanMode,
} from "./claude-code-compatibility.js";
import {
  ENTER_PLAN_MODE_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  PlanModeApprovalManager,
  ensurePlanFile,
  formatEnterPlanModeDeclinedResult,
  formatEnterPlanModeResult,
  formatExitPlanModeApprovedResult,
  formatExitPlanModeCancelledResult,
  formatExitPlanModeNewSessionResult,
  formatExitPlanModeRejectedResult,
  parseEnterPlanModeInput,
  parseExitPlanModeInput,
  parsePlanModeDecision,
  parsePlanModeToggleInput,
  planFilePath,
  planModeSystemBlock,
  readPlanSnapshot,
} from "./plan-mode.js";
import {
  CHAT_MODE_TOOLS,
  chatModeSystemBlocks,
  parseChatModeToggleInput,
} from "./chat-mode.js";
import { btwSystemReminder, parseBtwInput } from "./btw.js";
import type { LlmProvider, ThinkingLevel, ToolDefinition } from "./types.js";
import type { Message, MessageImage, Session, SessionInvokedSkill, ToolCall } from "./types.js";
import {
  hydrateProviderImages,
  imageMediaTypeForPath,
  isStoredImage,
  MAX_MESSAGE_BODY_BYTES,
  parseMessageImages,
  providerImageLimitError,
} from "./message-images.js";
import { parseThinkingLevel } from "./thinking-level.js";
import { errorMessage } from "./errors.js";

const sourceDirectory = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(sourceDirectory, "../..");
const isPackaged = Boolean((process as NodeJS.Process & { pkg?: unknown }).pkg);
const workspaceRoot = await realpath(isPackaged ? process.cwd() : projectRoot);
const publicDirectory = join(projectRoot, "public");
export const buildVersion = await resolveBuildVersion();

const clientScript = join(sourceDirectory, "client.js");
const clientFormattersScript = join(sourceDirectory, "client-formatters.js");
const builtInCommandsScript = join(sourceDirectory, "built-in-commands.js");
const streamingThinkingScript = join(sourceDirectory, "streaming-thinking.js");
const toolDisplayScript = join(sourceDirectory, "tool-display.js");
const thinkingLevelScript = join(sourceDirectory, "thinking-level.js");
const planHandoffScript = join(sourceDirectory, "plan-handoff.js");
// Browser-loaded ES modules served straight from the compiled output. The
// pattern only admits known module names, so it cannot traverse paths.
const clientModulePattern = /^\/(client(?:-[a-z0-9-]+)?|built-in-commands|cache-usage|message-images|sse|streaming-thinking|tool-display|thinking-level|plan-handoff)\.js$/;
const markdownScript = join(projectRoot, "node_modules", "markdown-it", "dist", "browser", "markdown-it.umd.min.js");

/** Browser scripts served verbatim from the compiled output. */
const STATIC_SCRIPTS: Record<string, { path: string; cacheControl?: string }> = {
  "/app.js": { path: clientScript },
  "/client-formatters.js": { path: clientFormattersScript },
  "/built-in-commands.js": { path: builtInCommandsScript },
  "/streaming-thinking.js": { path: streamingThinkingScript },
  "/tool-display.js": { path: toolDisplayScript },
  "/thinking-level.js": { path: thinkingLevelScript },
  "/plan-handoff.js": { path: planHandoffScript },
  "/vendor/markdown-it.js": { path: markdownScript, cacheControl: "public, max-age=31536000, immutable" },
};

const STYLESHEETS: Record<string, string> = {
  "/styles.css": join(publicDirectory, "styles.css"),
  "/themes.css": join(publicDirectory, "themes.css"),
};

// Greek skin assets under public/greek/. The map is the whitelist, so an
// unknown name can never escape the directory.
const SKIN_ASSET_TYPES: Record<string, string> = {
  "architecture.webp": "image/webp",
  "athena.webp": "image/webp",
  "marble.webp": "image/webp",
  "meander.png": "image/png",
  "bodoni-moda.woff2": "font/woff2",
  "dm-sans.woff2": "font/woff2",
  "dm-sans-italic.woff2": "font/woff2",
};
const skinAssetPrefix = "/greek/";

const amberDirectory = join(homedir(), ".amber");
const defaultDataDirectory = join(amberDirectory, "data", "sessions");
const dataDirectory = resolve(process.env.DATA_DIR ?? defaultDataDirectory);
const planDirectory = join(amberDirectory, "plans");
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "127.0.0.1";
const store = new SessionStore(dataDirectory, planDirectory);
const authStorage = new AuthStorage(join(amberDirectory, "auth.json"));
const openAICodexAuth = new OpenAICodexAuth({ storage: authStorage });
const authActionToken = randomUUID();
const settingsPath = join(amberDirectory, "settings.toml");
let settings: AmberSettings | undefined;
let configurationError: string | undefined;
let providerCatalog: ProviderCatalog | undefined;
let providerCatalogLoadedAt = 0;
/** Last discovery-failure report logged, so a persistently degraded catalog logs once. */
let loggedDiscoveryFailures = "";
let provider: LlmProvider | undefined;
let agentDefinitions: AgentDefinition[] = [];
const loginCatalogActivations = new Map<string, Promise<void>>();
let claudeCodeTools = createClaudeCodeTools(agentDefinitions);
const activeSessions = new ActiveSessionRuns();
store.isPinned = (sessionId) => activeSessions.has(sessionId);
const queuedSessionMessages = new SessionInputPriorityQueue();
const interruptibleSessions = new Set<string>();
const manuallyAbortedSessions = new Set<string>();
const backgroundTasks = new BackgroundTaskManager();
backgroundTasks.onFinished = (task) => scheduleSessionWake(task.sessionId);
/** Set once shutdown begins; no further wake runs may start. */
let wakeDisabled = false;
const askUserQuestions = new AskUserQuestionManager();
const planModeApprovals = new PlanModeApprovalManager();
const agentRunToken = randomUUID();
const AUTO_COMPACTION_CONTINUE_MESSAGE = "We have just compacted the session, continue your work.";
const SESSION_PATH_ID = "([a-z0-9.-]+)";
/** Stored message ids: UUIDs and 8-character short ids. */
const MESSAGE_ID = /^(?:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}|[a-z0-9]{8})$/;
const sessionEventSubscribers = new Map<string, Set<ServerResponse>>();
/** Hydrated image base64 per session object; bounded by the provider window and freed with the session. */
const providerImageCaches = new WeakMap<Session, Map<string, string>>();

interface AutomaticNameRun {
  controller: AbortController;
  sessions: Set<Session>;
  listeners: Set<(title: string) => void>;
  completion: Promise<void>;
}

const automaticNameRuns = new Map<string, AutomaticNameRun>();

/** Instruction-file problems already printed, so each one is reported once per run. */
const reportedUserInstructionProblems = new Set<string>();

export async function startAmberServer(): Promise<{ server: Server; port: number }> {
  await reloadSettingsFromDisk();
  await store.initialize();

  const server = createServer(async (request, response) => {
    try {
      await route(request, response);
    } catch (error) {
      logServerError("Request handler failed", error);
      return response.headersSent ? response.end() : json(response, 500, { error: "Internal server error" });
    }
  });

  server.on("error", (error: NodeJS.ErrnoException) => {
    exitWithMessage(listenErrorMessage(error, host, port));
  });

  server.listen(port, host, () => {
    const url = browserUrl(host, port);
    console.log(`\n  AMBER agent online at ${url}`);
    if (provider) console.log(`  provider: ${provider.name} / ${provider.model} (${provider.mode})\n`);
    else console.log(`  provider: configuration required (open Settings in the browser)\n`);
    openBrowser(url);
  });

  const shutdown = () => {
    if (wakeDisabled) return;
    wakeDisabled = true;
    activeSessions.abortAll();
    for (const run of compactionRuns.values()) run.controller.abort();
    backgroundTasks.stopAll();
    askUserQuestions.stopAll();
    planModeApprovals.stopAll();
    openAICodexAuth.dispose();
    for (const run of automaticNameRuns.values()) run.controller.abort();
    automaticNameRuns.clear();
    for (const subscribers of sessionEventSubscribers.values()) {
      for (const response of subscribers) response.end();
    }
    sessionEventSubscribers.clear();
    server.close();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  return { server, port };
}

async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const method = request.method ?? "GET";
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  const handlers = [
    handleConfigurationRoutes,
    handleAuthRoutes,
    handleSessionCollectionRoutes,
    handleSessionItemRoutes,
    handleSessionToolRoutes,
    handleStaticRoutes,
  ];
  for (const handle of handlers) {
    if (await handle(request, response, method, url)) return;
  }
  json(response, 404, { error: "Not found" });
}

async function handleConfigurationRoutes(request: IncomingMessage, response: ServerResponse, method: string, url: URL): Promise<boolean> {
  if (method === "GET" && url.pathname === "/api/config") {
  // The model picker awaits a refreshed catalog; other callers get the cached
  // one immediately while discovery runs in the background.
  if (url.searchParams.get("refresh") === "1") await refreshStaleModelCatalog();
  else void refreshStaleModelCatalog();
  json(response, 200, await configPayload());
  return true;
}
if (method === "GET" && url.pathname === "/api/settings") {
  if (!authorizeLocalSettingsAccess(request, response)) return true;
  try {
    const current = await loadSettingsSource();
    let editableSettings: AmberSettings;
    let documentError = configurationError;
    try {
      editableSettings = parseSettingsSource(current.source, current.path);
    } catch (error) {
      editableSettings = settings ?? parseSettingsSource(SETTINGS_TEMPLATE_SOURCE, current.path);
      documentError ??= configurationErrorMessage(error);
    }
    json(response, 200, {
      settings: settingsForEditor(editableSettings),
      path: current.path,
      ...(documentError ? { error: documentError } : {}),
    });
    return true;
  } catch (error) {
    json(response, 500, { error: errorMessage(error) });
    return true;
  }
}
if (method === "PUT" && url.pathname === "/api/settings") {
  if (!authorizeSettingsMutation(request, response)) return true;
  const body = await readJson(request, 512_000);
  if (!("settings" in body)) { json(response, 400, { error: "Settings document is required" }); return true; }
  let source: string;
  let nextSettings: AmberSettings;
  try {
    ({ source, settings: nextSettings } = settingsSourceFromEditor(body.settings, settingsPath));
  } catch (error) {
    const problem = configurationErrorMessage(error);
    logServerError(`amber: could not save settings: ${problem}`);
    json(response, 400, { error: problem });
    return true;
  }
  try {
    await saveSettingsSource(source);
  } catch (error) {
    logServerError(`amber: could not save settings: ${errorMessage(error)}`);
    json(response, 500, { error: `Could not save settings: ${errorMessage(error)}` });
    return true;
  }
  try {
    const nextCatalog = await loadProviderCatalog(nextSettings);
    validateAgentModels(nextCatalog, nextSettings.agents);
    activateConfiguration(nextSettings, nextCatalog);
  } catch (error) {
    deactivateConfiguration(nextSettings, error);
  }
  json(response, 200, {
    settings: settingsForEditor(nextSettings),
    path: settingsPath,
    ...(configurationError ? { error: configurationError } : {}),
    config: await configPayload(),
  });
  return true;
}
if (method === "GET" && url.pathname === "/api/plugins") {
  if (!authorizeLocalSettingsAccess(request, response)) return true;
  try {
    json(response, 200, await pluginSettingsPayload());
    return true;
  } catch (error) {
    json(response, 500, { error: errorMessage(error) });
    return true;
  }
}
if (method === "PUT" && url.pathname === "/api/plugins/enabled") {
  if (!authorizeSettingsMutation(request, response)) return true;
  const body = await readJson(request);
  if (typeof body.key !== "string" || !body.key.trim()) {
    json(response, 400, { error: "A plugin key is required" });
    return true;
  }
  if (typeof body.enabled !== "boolean") {
    json(response, 400, { error: "Enabled must be true or false" });
    return true;
  }
  const key = body.key.trim();
  try {
    const installed = userPluginStates(await loadInstalledPlugins());
    if (!installed.some((plugin) => plugin.key === key)) {
      json(response, 404, { error: `Plugin '${key}' is not installed at user scope` });
      return true;
    }
    // The toggle edits the [enabled_plugins] table in place rather than
    // re-serialising settings.toml, so comments and key order survive.
    const path = await writeEnabledPlugin({ key, enabled: body.enabled });
    // Skills are rediscovered per message but settings are not reloaded, so
    // the in-memory table moves with the file, as `/plugin enable` does.
    if (settings) settings.enabled_plugins = { ...settings.enabled_plugins, [key]: body.enabled };
    json(response, 200, { ...await pluginSettingsPayload(), path });
    return true;
  } catch (error) {
    logServerError(`amber: could not save plugin enable state: ${errorMessage(error)}`);
    json(response, 500, { error: errorMessage(error) });
    return true;
  }
}
  return false;
}

async function handleAuthRoutes(request: IncomingMessage, response: ServerResponse, method: string, url: URL): Promise<boolean> {
  if (method === "GET" && url.pathname === "/api/auth") {
  json(response, 200, {
    providers: [{
      id: "openai-codex",
      name: "OpenAI Codex",
      authName: "ChatGPT Plus/Pro",
      configured: await openAICodexAuth.configured(),
      providerConfigured: Object.values(settings?.providers ?? {}).some((candidate) => candidate.auth === "openai-codex"),
    }],
  });
  return true;
}
if (method === "POST" && url.pathname === "/api/auth/openai-codex/login") {
  if (!authorizeAuthMutation(request, response)) return true;
  const body = await readJson(request);
  try {
    if (body.method === "browser") { json(response, 201, await openAICodexAuth.beginBrowserLogin()); return true; }
    if (body.method === "device_code") { json(response, 201, await openAICodexAuth.beginDeviceLogin()); return true; }
    json(response, 400, { error: "Login method must be browser or device_code" });
    return true;
  } catch (error) {
    json(response, 409, { error: errorMessage(error) });
    return true;
  }
}
const authLoginMatch = url.pathname.match(/^\/api\/auth\/openai-codex\/logins\/([a-z0-9-]+)$/);
if (method === "GET" && authLoginMatch?.[1]) {
  try {
    const status = openAICodexAuth.loginStatus(authLoginMatch[1]);
    await activateCompletedLogin(authLoginMatch[1], status);
    json(response, 200, status);
    return true;
  } catch (error) {
    json(response, 404, { error: errorMessage(error) });
    return true;
  }
}
const authManualMatch = url.pathname.match(/^\/api\/auth\/openai-codex\/logins\/([a-z0-9-]+)\/manual$/);
if (method === "POST" && authManualMatch?.[1]) {
  if (!authorizeAuthMutation(request, response)) return true;
  const body = await readJson(request);
  if (typeof body.input !== "string" || !body.input.trim()) {
    json(response, 400, { error: "Authorization code or redirect URL is required" });
    return true;
  }
  try {
    await openAICodexAuth.completeBrowserLogin(authManualMatch[1], body.input);
    const status = openAICodexAuth.loginStatus(authManualMatch[1]);
    await activateCompletedLogin(authManualMatch[1], status);
    json(response, 200, status);
    return true;
  } catch (error) {
    json(response, 400, { error: errorMessage(error) });
    return true;
  }
}
if (method === "DELETE" && authLoginMatch?.[1]) {
  if (!authorizeAuthMutation(request, response)) return true;
  openAICodexAuth.cancelLogin(authLoginMatch[1]);
  json(response, 200, { cancelled: true });
  return true;
}
if (method === "DELETE" && url.pathname === "/api/auth/openai-codex") {
  if (!authorizeAuthMutation(request, response)) return true;
  await openAICodexAuth.logout();
  json(response, 200, { configured: false });
  return true;
}
  return false;
}

async function handleSessionCollectionRoutes(request: IncomingMessage, response: ServerResponse, method: string, url: URL): Promise<boolean> {
  if (method === "POST" && url.pathname === "/api/run") {
  runPrompt(request, response);
  return true;
}
if (method === "GET" && url.pathname === "/api/sessions") {
  json(response, 200, { sessions: await store.list() });
  return true;
}
if (method === "GET" && url.pathname === "/api/sessions/search") {
  const query = url.searchParams.get("q") ?? "";
  if (query.length > 512) { json(response, 400, { error: "Search query is too long" }); return true; }
  json(response, 200, { sessions: query.trim() ? await store.search(query) : await store.list() });
  return true;
}
if (method === "POST" && url.pathname === "/api/sessions") {
  const catalog = providerCatalog;
  if (!catalog) { configurationRequired(response); return true; }
  const body = await readJson(request);
  const rawName = body.name;
  const name = typeof rawName === "string" ? rawName.replace(/\s+/g, " ").trim() : "";
  if (rawName !== undefined && typeof rawName !== "string") {
    json(response, 400, { error: "Session name must be a string" });
    return true;
  }
  if (name.length > 80) { json(response, 400, { error: "Session names must be 80 characters or fewer" }); return true; }
  const path = typeof body.path === "string" ? body.path.trim() : "";
  if (!path) { json(response, 400, { error: "A working path is required" }); return true; }
  try {
    const directory = await resolveAddedDirectory(path);
    const session = await store.create();
    session.model = catalog.defaultModel;
    if (name) session.title = name;
    if (directory !== workspaceRoot) session.directories = [directory];
    session.cwd = directory;
    session.addDirInitialized = true;
    await store.saveMeta(session);
    json(response, 201, pagedSessionPayload(session));
    return true;
  } catch (error) {
    json(response, 400, { error: `Could not add directory: ${errorMessage(error)}` });
    return true;
  }
}
if (method === "GET" && url.pathname === "/api/directory-completions") {
  const fragment = url.searchParams.get("path") ?? "";
  if (fragment.includes("\0") || fragment.includes("\n") || fragment.length > 4_096) {
    json(response, 400, { error: "Invalid directory completion path" });
    return true;
  }
  json(response, 200, { directories: await completeDirectories(fragment, workspaceRoot) });
  return true;
}
  return false;
}

async function handleSessionItemRoutes(request: IncomingMessage, response: ServerResponse, method: string, url: URL): Promise<boolean> {
  const sessionMatch = url.pathname.match(new RegExp(`^/api/sessions/${SESSION_PATH_ID}$`));
if (method === "GET" && sessionMatch?.[1]) {
  const session = activeSessions.session(sessionMatch[1]) ?? await store.get(sessionMatch[1]);
  session ? json(response, 200, await sessionSnapshot(session)) : json(response, 404, { error: "Session not found" });
  return true;
}

const sessionAgentsMatch = url.pathname.match(new RegExp(`^/api/sessions/${SESSION_PATH_ID}/agents$`));
if (method === "GET" && sessionAgentsMatch?.[1]) {
  const session = activeSessions.session(sessionAgentsMatch[1]) ?? await store.get(sessionAgentsMatch[1]);
  session ? json(response, 200, { agents: await store.listAgents(sessionAgentsMatch[1]) }) : json(response, 404, { error: "Session not found" });
  return true;
}

const sessionModelMatch = url.pathname.match(new RegExp(`^/api/sessions/${SESSION_PATH_ID}/model$`));
if (method === "POST" && sessionModelMatch?.[1]) {
  const catalog = providerCatalog;
  if (!catalog) { configurationRequired(response); return true; }
  if (activeSessions.has(sessionModelMatch[1])) {
    json(response, 409, { error: "Wait for the current response to finish" });
    return true;
  }
  const session = await store.get(sessionModelMatch[1]);
  if (!session) { json(response, 404, { error: "Session not found" }); return true; }
  if (session.parentSessionId) { json(response, 403, { error: "Agent sub-sessions are read-only" }); return true; }
  const body = await readJson(request);
  const model = typeof body.model === "string" ? body.model.trim() : "";
  if (!catalog.has(model)) { json(response, 400, { error: `Model '${model}' is not configured` }); return true; }
  // Compare against the effective model: a session.model left stale by a
  // config change already runs on the default, so re-selecting it is no change.
  const currentModel = session.model && catalog.has(session.model) ? session.model : catalog.defaultModel;
  if (model !== currentModel) markCacheUsageReset(session);
  session.model = model;
  await store.saveMeta(session);
  json(response, 200, pagedSessionPayload(session));
  return true;
}

const sessionThinkingLevelMatch = url.pathname.match(new RegExp(`^/api/sessions/${SESSION_PATH_ID}/thinking-level$`));
if (method === "POST" && sessionThinkingLevelMatch?.[1]) {
  if (activeSessions.has(sessionThinkingLevelMatch[1])) {
    json(response, 409, { error: "Thinking level can only be changed when the session is ready for a new prompt" });
    return true;
  }
  const session = await store.get(sessionThinkingLevelMatch[1]);
  if (!session) { json(response, 404, { error: "Session not found" }); return true; }
  if (session.parentSessionId) { json(response, 403, { error: "Agent sub-sessions are read-only" }); return true; }
  try {
    session.thinkingLevel = parseThinkingLevel((await readJson(request)).thinkingLevel);
    await store.saveMeta(session);
    json(response, 200, pagedSessionPayload(session));
    return true;
  } catch (error) {
    json(response, 400, { error: errorMessage(error) });
    return true;
  }
}

const sessionEventsMatch = url.pathname.match(new RegExp(`^/api/sessions/${SESSION_PATH_ID}/events$`));
if (method === "GET" && sessionEventsMatch?.[1]) {
  observeSessionEvents(request, response, sessionEventsMatch[1]);
  return true;
}
if (method === "DELETE" && sessionMatch?.[1]) {
  // Finish abort cleanup before checking active state so deleting during an
  // already-registered compaction does not require a second attempt.
  const compaction = compactionRuns.get(sessionMatch[1]);
  if (compaction) {
    compaction.controller.abort();
    await compaction.completion;
  }
  if (activeSessions.has(sessionMatch[1])) { json(response, 409, { error: "Wait for the current response to finish" }); return true; }
  await stopAutomaticSessionName(sessionMatch[1]);
  const removed = await store.remove(sessionMatch[1]);
  if (removed) backgroundTasks.stopSession(sessionMatch[1]);
  removed ? json(response, 200, { deletedSessionId: sessionMatch[1] }) : json(response, 404, { error: "Session not found" });
  return true;
}

const abortMatch = url.pathname.match(new RegExp(`^/api/sessions/${SESSION_PATH_ID}/abort$`));
if (method === "POST" && abortMatch?.[1]) {
  const session = await store.get(abortMatch[1]);
  if (!session) { json(response, 404, { error: "Session not found" }); return true; }
  // A manually aborted agent records "User manually stopped the agent" as its
  // failure reason. Mark only sub-sessions with an active run: the run's own
  // catch/finally consumes the mark, so it can neither leak to a later run
  // nor be dropped by a racing second abort request.
  if (session.parentSessionId && activeSessions.has(session.id)) manuallyAbortedSessions.add(session.id);
  const { sessionIds, backgroundTaskIds } = await abortSessionOperations(
    session.id,
    activeSessions,
    backgroundTasks,
    () => store.familyIds(session.id),
    (sessionId) => compactionRuns.get(sessionId)?.controller.abort(),
  );
  json(response, 200, {
    aborted: sessionIds.length > 0 || backgroundTaskIds.length > 0,
    sessionIds,
    backgroundTaskIds,
  });
  return true;
}

const planModeToggleMatch = url.pathname.match(new RegExp(`^/api/sessions/${SESSION_PATH_ID}/plan-mode$`));
if (method === "POST" && planModeToggleMatch?.[1]) {
  if (activeSessions.has(planModeToggleMatch[1])) {
    json(response, 409, { error: "Plan mode can only be changed when the session is ready for a new prompt" });
    return true;
  }
  const session = await store.get(planModeToggleMatch[1]);
  if (!session) { json(response, 404, { error: "Session not found" }); return true; }
  if (session.parentSessionId) { json(response, 403, { error: "Agent sub-sessions are read-only" }); return true; }
  try {
    const { active } = parsePlanModeToggleInput(await readJson(request));
    if (active) {
      const filePath = session.planMode?.planFilePath ?? planFilePath(planDirectory, session.id);
      await ensurePlanFile(filePath);
      session.planMode = { active: true, planFilePath: filePath };
      session.chatMode = false;
    } else if (session.planMode) {
      session.planMode.active = false;
    }
    await store.saveMeta(session);
    json(response, 200, pagedSessionPayload(session));
    return true;
  } catch (error) {
    json(response, 400, { error: errorMessage(error) });
    return true;
  }
}

const chatModeToggleMatch = url.pathname.match(new RegExp(`^/api/sessions/${SESSION_PATH_ID}/chat-mode$`));
if (method === "POST" && chatModeToggleMatch?.[1]) {
  if (activeSessions.has(chatModeToggleMatch[1])) {
    json(response, 409, { error: "Chat mode can only be changed when the session is ready for a new prompt" });
    return true;
  }
  const session = await store.get(chatModeToggleMatch[1]);
  if (!session) { json(response, 404, { error: "Session not found" }); return true; }
  if (session.parentSessionId) { json(response, 403, { error: "Agent sub-sessions are read-only" }); return true; }
  try {
    const { active } = parseChatModeToggleInput(await readJson(request));
    if (active) {
      session.chatMode = true;
      if (session.planMode) session.planMode.active = false;
    } else {
      session.chatMode = false;
    }
    await store.saveMeta(session);
    json(response, 200, pagedSessionPayload(session));
    return true;
  } catch (error) {
    json(response, 400, { error: errorMessage(error) });
    return true;
  }
}

const btwMatch = url.pathname.match(new RegExp(`^/api/sessions/${SESSION_PATH_ID}/btw$`));
if (method === "POST" && btwMatch?.[1]) {
  streamBtwAnswer(request, response, btwMatch[1]);
  return true;
}

const messageMatch = url.pathname.match(new RegExp(`^/api/sessions/${SESSION_PATH_ID}/messages$`));
if (method === "GET" && messageMatch?.[1]) {
  const session = activeSessions.session(messageMatch[1]) ?? await store.get(messageMatch[1]);
  if (!session) { json(response, 404, { error: "Session not found" }); return true; }
  const before = url.searchParams.get("before") ?? null;
  if (before !== null && !MESSAGE_ID.test(before)) {
    json(response, 400, { error: "Invalid before message id" });
    return true;
  }
  const page = pageSessionMessages(session.messages, before);
  json(response, 200, { messages: page.messages, hasMore: page.hasMore });
  return true;
}
if (method === "POST" && messageMatch?.[1]) {
  streamMessage(request, response, messageMatch[1]);
  return true;
}

const queuedMessageMatch = url.pathname.match(new RegExp(`^/api/sessions/${SESSION_PATH_ID}/queued-message$`));
if (method === "POST" && queuedMessageMatch?.[1]) {
  const session = await store.get(queuedMessageMatch[1]);
  if (!session) { json(response, 404, { error: "Session not found" }); return true; }
  if (session.parentSessionId) { json(response, 403, { error: "Agent sub-sessions are read-only" }); return true; }
  const body = await readJson(request, MAX_MESSAGE_BODY_BYTES);
  const content = typeof body.content === "string" ? body.content.trim() : "";
  const kind = body.kind === "command" ? "command" : body.kind === "message" ? "message" : undefined;
  const parsedImages = parseMessageImages(body.images);
  if ("error" in parsedImages) { json(response, 400, { error: parsedImages.error }); return true; }
  const images = await externalizeImages(queuedMessageMatch[1], parsedImages.images);
  if ((!content && images.length === 0) || content.length > 32_000) {
    json(response, 400, { error: "Message must contain text or images; text is limited to 32,000 characters" });
    return true;
  }
  if (!kind) { json(response, 400, { error: "Queued input kind must be message or command" }); return true; }
  if (kind === "command" && images.length > 0) {
    json(response, 400, { error: "Queued commands cannot include images" });
    return true;
  }
  if (kind === "command" && !builtInCommand(content)) {
    json(response, 400, { error: "Queued command is not a built-in command" });
    return true;
  }
  if (kind === "message") {
    const limitError = await sessionImageLimitError(session, {
      id: randomUUID(), role: "user", content, createdAt: new Date().toISOString(), status: "complete",
      ...(images.length ? { images } : {}),
    });
    if (limitError) { json(response, 400, { error: limitError }); return true; }
  }
  if (!interruptibleSessions.has(queuedMessageMatch[1])) {
    json(response, 409, { error: "The session is not streaming" });
    return true;
  }
  queuedSessionMessages.enqueueUser(queuedMessageMatch[1], { content, kind, ...(images.length ? { images } : {}) });
  json(response, 202, { queued: true });
  return true;
}
if (method === "DELETE" && queuedMessageMatch?.[1]) {
  const session = await store.get(queuedMessageMatch[1]);
  if (!session) { json(response, 404, { error: "Session not found" }); return true; }
  if (session.parentSessionId) { json(response, 403, { error: "Agent sub-sessions are read-only" }); return true; }
  // False silently reports that the run already injected the input.
  json(response, 200, { removed: queuedSessionMessages.removeUser(queuedMessageMatch[1]) });
  return true;
}

const commandMatch = url.pathname.match(new RegExp(`^/api/sessions/${SESSION_PATH_ID}/commands$`));
if (method === "POST" && commandMatch?.[1]) {
  executeCommand(request, response, commandMatch[1]);
  return true;
}
  return false;
}

async function handleSessionToolRoutes(request: IncomingMessage, response: ServerResponse, method: string, url: URL): Promise<boolean> {
  const tasksMatch = url.pathname.match(new RegExp(`^/api/sessions/${SESSION_PATH_ID}/tasks$`));
if (method === "GET" && tasksMatch?.[1]) {
  const session = await store.get(tasksMatch[1]);
  session ? json(response, 200, { tasks: backgroundTasks.list(tasksMatch[1]) }) : json(response, 404, { error: "Session not found" });
  return true;
}

const skillsMatch = url.pathname.match(new RegExp(`^/api/sessions/${SESSION_PATH_ID}/skills$`));
if (method === "GET" && skillsMatch?.[1]) {
  const session = activeSessions.session(skillsMatch[1]) ?? await store.get(skillsMatch[1]);
  if (!session) { json(response, 404, { error: "Session not found" }); return true; }
  const skills = invocableSkills(
    await sessionSkills(session),
    session.skillTouchedPaths ?? [],
    sessionWorkingDirectory(session),
  ).filter((skill) => skill.userInvocable);
  json(response, 200, {
    skills: skills.map((skill) => ({ name: skill.name, description: skill.description })),
  });
  return true;
}

const storedImageMatch = url.pathname.match(new RegExp(`^/api/sessions/${SESSION_PATH_ID}/images/([^/]+)$`));
if (method === "GET" && storedImageMatch?.[1] && storedImageMatch[2]) {
  const mediaType = imageMediaTypeForPath(storedImageMatch[2]);
  const bytes = mediaType ? await store.readImage(storedImageMatch[1], storedImageMatch[2]) : null;
  if (!bytes || !mediaType) { json(response, 404, { error: "Image not found" }); return true; }
  response.writeHead(200, {
    "content-type": mediaType,
    // The file name is the content hash, so a stored image never changes.
    "cache-control": "private, max-age=31536000, immutable",
    "x-content-type-options": "nosniff",
  });
  response.end(bytes);
  return true;
}

const gitMatch = url.pathname.match(new RegExp(`^/api/sessions/${SESSION_PATH_ID}/git$`));
if (method === "GET" && gitMatch?.[1]) {
  const session = await store.get(gitMatch[1]);
  if (!session) { json(response, 404, { error: "Session not found" }); return true; }
  const gitCommand = url.searchParams.get("command");
  if (gitCommand !== "diff" && gitCommand !== "show" && gitCommand !== "status") {
    json(response, 400, { error: "git command must be diff, show, or status" });
    return true;
  }
  const controller = new AbortController();
  request.once("aborted", () => controller.abort());
  try {
    const result = await new BashExecutor().run(
      { command: `git ${gitCommand}`, timeoutMs: 30_000 },
      sessionWorkingDirectory(session),
      controller.signal,
      { onRunning: () => undefined, onOutput: () => undefined },
    );
    json(response, 200, {
      command: gitCommand,
      output: result.output,
      exitCode: result.exitCode,
      status: result.status,
    });
    return true;
  } catch (error) {
    json(response, 500, { error: errorMessage(error) });
    return true;
  }
}

const questionAnswerMatch = url.pathname.match(
  new RegExp(`^/api/sessions/${SESSION_PATH_ID}/questions/([^/]+)/answers$`),
);
if (method === "POST" && questionAnswerMatch?.[1] && questionAnswerMatch[2]) {
  const session = await store.get(questionAnswerMatch[1]);
  if (!session) { json(response, 404, { error: "Session not found" }); return true; }
  const body = await readJson(request);
  const toolUseId = decodeURIComponent(questionAnswerMatch[2]);
  try {
    if (body.cancelled === true) {
      askUserQuestions.decline(questionAnswerMatch[1], toolUseId);
      json(response, 200, { cancelled: true });
      return true;
    }
    const answers = askUserQuestions.answer(questionAnswerMatch[1], toolUseId, body.answers);
    json(response, 200, { answers });
    return true;
  } catch (error) {
    json(response, 400, { error: errorMessage(error) });
    return true;
  }
}

const planModeDecisionMatch = url.pathname.match(
  new RegExp(`^/api/sessions/${SESSION_PATH_ID}/plan-mode/([^/]+)/decision$`),
);
if (method === "POST" && planModeDecisionMatch?.[1] && planModeDecisionMatch[2]) {
  const session = await store.get(planModeDecisionMatch[1]);
  if (!session) { json(response, 404, { error: "Session not found" }); return true; }
  if (session.parentSessionId) { json(response, 403, { error: "Agent sub-sessions are read-only" }); return true; }
  const body = await readJson(request);
  const toolUseId = decodeURIComponent(planModeDecisionMatch[2]);
  try {
    const decision = parsePlanModeDecision(body);
    if (decision.newSession) {
      if (planModeApprovals.pendingKind(planModeDecisionMatch[1], toolUseId) !== "exit") {
        throw new Error("Implementing in a new session requires a plan review request");
      }
      const implementationBanner: Message = {
        id: randomUUID(),
        role: "assistant",
        content: `Plan from session: ${session.id}`,
        createdAt: new Date().toISOString(),
        status: "complete",
        kind: "plan-banner",
        sourceSessionId: session.id,
      };
      const implementation = await store.createPlanImplementation(session, implementationBanner);
      const settled = planModeApprovals.decideParsed(planModeDecisionMatch[1], toolUseId, {
        ...decision,
        newSessionId: implementation.id,
      });
      json(response, 200, { decision: settled });
      return true;
    }
    json(response, 200, { decision: planModeApprovals.decideParsed(planModeDecisionMatch[1], toolUseId, decision) });
    return true;
  } catch (error) {
    json(response, 400, { error: errorMessage(error) });
    return true;
  }
}

const taskStopMatch = url.pathname.match(new RegExp(`^/api/sessions/${SESSION_PATH_ID}/tasks/([a-z0-9]+)/stop$`));
if (method === "POST" && taskStopMatch?.[1] && taskStopMatch[2]) {
  const session = await store.get(taskStopMatch[1]);
  if (!session) { json(response, 404, { error: "Session not found" }); return true; }
  try {
    json(response, 200, { task: backgroundTasks.stop(taskStopMatch[1], taskStopMatch[2]) });
    return true;
  } catch (error) {
    json(response, 400, { error: errorMessage(error) });
    return true;
  }
}

const completionMatch = url.pathname.match(new RegExp(`^/api/sessions/${SESSION_PATH_ID}/directory-completions$`));
if (method === "GET" && completionMatch?.[1]) {
  listDirectoryCompletions(response, completionMatch[1], url);
  return true;
}
  return false;
}

function handleStaticRoutes(_request: IncomingMessage, response: ServerResponse, method: string, url: URL): boolean {
  if (method !== "GET") return false;

  // Browser-loaded ES modules served straight from the compiled output. The
  // pattern only admits known module names, so it cannot traverse paths.
  const namedScript = STATIC_SCRIPTS[url.pathname] ?? (clientModulePattern.test(url.pathname)
    ? { path: join(sourceDirectory, url.pathname.slice(1)) }
    : undefined);
  if (namedScript) {
    serveFile(response, namedScript.path, "text/javascript; charset=utf-8", namedScript.cacheControl ?? "no-cache");
    return true;
  }

  const stylesheet = STYLESHEETS[url.pathname];
  if (stylesheet) {
    serveFile(response, stylesheet, "text/css; charset=utf-8", "no-cache");
    return true;
  }

  const skinContentType = url.pathname.startsWith(skinAssetPrefix)
    ? SKIN_ASSET_TYPES[url.pathname.slice(skinAssetPrefix.length)]
    : undefined;
  if (skinContentType) {
    serveFile(
      response,
      join(publicDirectory, "greek", url.pathname.slice(skinAssetPrefix.length)),
      skinContentType,
      "public, max-age=31536000, immutable",
    );
    return true;
  }

  if (url.pathname === "/" || /^\/s\/[a-z0-9.-]+$/.test(url.pathname)) {
    serveFile(
      response,
      join(publicDirectory, "index.html"),
      "text/html; charset=utf-8",
      "no-cache",
      (html) => html.replace("__BUILD_VERSION__", () => buildVersion),
    );
    return true;
  }

  return false;
}


async function runPrompt(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const catalog = providerCatalog;
  if (!catalog) { configurationRequired(response); return; }
  const body = await readJson(request);
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt || prompt.length > 32_000) {
    return json(response, 400, { error: "Prompt must contain 1–32,000 characters" });
  }

  const requestedDirectory = typeof body.cwd === "string" ? body.cwd.trim() : "";
  if (!requestedDirectory || !isAbsolute(requestedDirectory)) {
    return json(response, 400, { error: "cwd must be an absolute directory path" });
  }

  let currentDirectory: string;
  try {
    currentDirectory = await realpath(requestedDirectory);
    if (!(await stat(currentDirectory)).isDirectory()) {
      return json(response, 400, { error: `Not a directory: ${currentDirectory}` });
    }
  } catch (error) {
    return json(response, 400, { error: `Could not use cwd: ${errorMessage(error)}` });
  }

  const session = await store.create();
  session.model = catalog.defaultModel;
  if (currentDirectory !== workspaceRoot) session.directories = [currentDirectory];
  session.cwd = currentDirectory;
  session.addDirInitialized = true;
  await store.saveMeta(session);

  const controller = new AbortController();
  request.once("aborted", () => controller.abort());
  response.on("close", () => {
    if (!response.writableEnded) controller.abort();
  });

  try {
    await runSessionPrompt(session.id, prompt, controller.signal);
    if (!response.destroyed && !response.writableEnded) json(response, 200, { sessionId: session.id });
  } catch (error) {
    if (!response.destroyed && !response.writableEnded) {
      json(response, 502, { error: errorMessage(error), sessionId: session.id });
    }
  }
}

/**
 * Streams a /btw side answer: the session's history plus the question, with no
 * tools and nothing persisted — neither the question nor the answer enters the
 * session log, so the main conversation is untouched. Safe to run while the
 * session itself is streaming; only the live connection's lifetime is tracked.
 */
async function streamBtwAnswer(request: IncomingMessage, response: ServerResponse, sessionId: string): Promise<void> {
  if (!providerCatalog) return configurationRequired(response);
  let question: string;
  try {
    question = parseBtwInput(await readJson(request, MAX_MESSAGE_BODY_BYTES)).question;
  } catch (error) {
    return json(response, 400, { error: errorMessage(error) });
  }
  const session = activeSessions.session(sessionId) ?? await store.get(sessionId);
  if (!session) { json(response, 404, { error: "Session not found" }); return; }
  if (session.parentSessionId) { json(response, 403, { error: "Agent sub-sessions are read-only" }); return; }

  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  // Closing the modal (or the tab) aborts the provider request with the stream.
  const controller = new AbortController();
  request.on("close", () => controller.abort());
  try {
    const provider = providerForSession(session);
    const base = buildProviderHistory(
      session.messages, undefined, session.compaction, session.invokedSkills, await providerImages(session),
    );
    const history = injectClaudeCodeUserContext([...base, { role: "user", content: question }]);
    const system = sessionSystemPrompt(session, sessionWorkingDirectory(session), provider.model);
    const blocks = Array.isArray(system) ? [...system, btwSystemReminder()] : [
      { type: "text" as const, text: system },
      btwSystemReminder(),
    ];
    for await (const event of provider.stream(history, controller.signal, {
      tools: [],
      system: blocks,
      ...(session.thinkingLevel !== undefined ? { thinkingLevel: session.thinkingLevel } : {}),
    })) {
      if (event.type === "delta") sendEvent(response, "delta", { text: event.text });
      // No tools are advertised, so nothing else the provider emits has an effect.
    }
    sendEvent(response, "done", {});
  } catch (error) {
    sendEvent(response, "error", { error: errorMessage(error) });
  } finally {
    response.end();
  }
}

async function streamMessage(request: IncomingMessage, response: ServerResponse, sessionId: string): Promise<void> {
  if (!providerCatalog) return configurationRequired(response);
  if (activeSessions.has(sessionId)) { json(response, 409, { error: "A response is already streaming" }); return; }
  const session = await store.get(sessionId);
  if (!session) { json(response, 404, { error: "Session not found" }); return; }
  if (session.parentSessionId && request.headers["x-amber-agent-token"] !== agentRunToken) {
    return json(response, 403, { error: "Agent sub-sessions are read-only" });
  }
  // Top-level sessions are always approval-capable, including server-initiated
  // wake runs; agent sub-sessions never are.
  const approvalCapable = !session.parentSessionId;

  const body = await readJson(request, MAX_MESSAGE_BODY_BYTES);
  // A wake run is server-initiated: it delivers finished background results
  // and continues the model turn without a user message.
  const isWakeRun = body.wake === true;
  if (isWakeRun && request.headers["x-amber-agent-token"] !== agentRunToken) {
    return json(response, 400, { error: "Wake runs are server-initiated" });
  }
  let content = "";
  let images: MessageImage[] = [];
  if (!isWakeRun) {
    content = typeof body.content === "string" ? body.content.trim() : "";
    const parsedImages = parseMessageImages(body.images);
    if ("error" in parsedImages) { json(response, 400, { error: parsedImages.error }); return; }
    images = await externalizeImages(sessionId, parsedImages.images);
    if ((!content && images.length === 0) || content.length > 32_000) {
      return json(response, 400, { error: "Message must contain text or images; text is limited to 32,000 characters" });
    }
    // A leading slash-word that is neither a built-in command nor a skill would
    // otherwise travel to the model as an ordinary prompt; refuse it instead.
    // Images keep a slash prompt on the model path, matching the client's rule.
    const slashToken = content.split(/\s+/)[0]?.toLowerCase() ?? "";
    if (images.length === 0 && /^\/[a-z][a-z0-9:-]*$/.test(slashToken) && !builtInCommand(slashToken)) {
      const skills = await sessionSkills(session);
      if (!skills.some((skill) => skill.name === slashToken.slice(1))) {
        return json(response, 400, {
          error: `The ${slashToken} command doesn't exist. Type / to see the commands and skills available.`,
        });
      }
    }
  } else {
    if (!(await hasPendingBackgroundNotifications(session))) { json(response, 200, { woke: false }); return; }
    // A user-initiated run can slip in while the pending check awaited.
    if (activeSessions.has(sessionId)) { json(response, 409, { error: "A response is already streaming" }); return; }
    if (session.parentSessionId) {
      // The parent's drain treats a finished child as notifyable; mark the
      // woken sub-session live again before anything can observe it.
      session.agentStatus = "running";
      await store.saveMeta(session);
    }
  }
  // The run is decoupled from this connection: a refresh or closed window
  // leaves it streaming server-side, and clients re-attach through
  // /api/sessions/:id/events. Only an explicit abort (or shutdown) stops it.
  const controller = new AbortController();
  const now = new Date().toISOString();
  const userMessage: Message | undefined = isWakeRun ? undefined : {
    id: randomUUID(),
    role: "user",
    content,
    createdAt: now,
    status: "complete",
    ...(images.length ? { images } : {}),
  };
  if (userMessage) {
    const limitError = await sessionImageLimitError(session, userMessage);
    if (limitError) { json(response, 400, { error: limitError }); return; }
  }
  automaticNameRuns.get(sessionId)?.sessions.add(session);
  const shouldAutoName = !isWakeRun && shouldAutoNameSession(session);
  // The entry check above sits in front of awaits (store.get, readJson), so
  // concurrent sends can both pass it and interleave their runs on one
  // session. Re-check and register before the first write; a registration
  // that outlives a failed append is rolled back so the session stays usable.
  if (activeSessions.has(sessionId)) { json(response, 409, { error: "A response is already streaming" }); return; }
  activeSessions.register(sessionId, session.parentSessionId, controller, session);
  let assistantMessage = createAssistantMessage(now);
  try {
    await store.appendMessages(session, userMessage ? [userMessage, assistantMessage] : [assistantMessage]);
  } catch (error) {
    activeSessions.unregister(sessionId, controller);
    throw error;
  }

  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  const bashExecutor = new BashExecutor();
  interruptibleSessions.add(sessionId);
  const emit = (event: string, data: unknown) => emitSessionEvent(sessionId, response, event, data);
  {
    const page = paginateSession(session);
    emit("start", {
      session: page.session,
      hasMore: page.hasMore,
      ...(userMessage ? { userMessage } : {}),
      assistantMessage,
    });
  }
  const onAutomaticName = (title: string) => {
    if (!response.destroyed && !response.writableEnded) emit("session_named", { title });
  };
  const existingNameRun = automaticNameRuns.get(sessionId);
  if (existingNameRun) existingNameRun.listeners.add(onAutomaticName);
  else if (shouldAutoName) startAutomaticSessionName(session, onAutomaticName);

  let lastSnapshotAt = 0;
  let snapshotSave = Promise.resolve();
  // Checkpoints capture only the streaming assistant message; the write chain
  // serializes them, so a clone decouples the queued write from live mutation.
  const checkpointSession = (force = false): Promise<void> => {
    const nowMs = Date.now();
    if (!force && nowMs - lastSnapshotAt < 250) return snapshotSave;
    lastSnapshotAt = nowMs;
    const assistant = structuredClone(assistantMessage);
    snapshotSave = snapshotSave.then(() => store.updateMessage(session, assistant));
    return snapshotSave;
  };
  let stopReason = "";
  try {
    let currentDirectory = sessionWorkingDirectory(session);
    await captureSessionInstructions(session, currentDirectory);
    if (!session.chatMode) await announceSkillCatalog(session, assistantMessage, currentDirectory);
    const toolLoopTracker = new ToolLoopTracker();
    const waitingToolCallIds = new Set<string>();
    let loopWarned = false;
    // Skill model/effort overrides apply only to the model calls of this user turn.
    let turnModel: string | undefined;
    let turnEffort: ThinkingLevel | undefined;
    let firstRound = true;
    for (;;) {
      stopReason = "";
      const pendingNotifications = await completedBackgroundNotifications(session);
      if (pendingNotifications.notifications.length > 0 || pendingNotifications.updatedMessages.length > 0) {
        if (pendingNotifications.updatedMessages.length > 0) {
          await store.updateMessages(session, pendingNotifications.updatedMessages);
        }
        if (pendingNotifications.notifications.length > 0) {
          await store.insertMessages(session, assistantMessage.id, pendingNotifications.notifications);
          for (const notification of pendingNotifications.notifications) {
            emit("user_message", { message: notification });
          }
        }
      }
      if (isWakeRun && firstRound && pendingNotifications.notifications.length === 0) {
        // The notification the wake was scheduled for was consumed elsewhere;
        // end without spending a provider call on an empty turn.
        emit("done", { message: assistantMessage, ...pagedSessionPayload(session) });
        return;
      }
      firstRound = false;
      const activeProvider = turnModel ? activeProviderCatalog().provider(turnModel) : providerForSession(session);
      const thinkingLevel = turnEffort ?? session.thinkingLevel;
      const baseHistory = buildProviderHistory(
        session.messages,
        assistantMessage.id,
        session.compaction,
        session.invokedSkills,
        await providerImages(session),
      );
      const historyLimitError = providerImageLimitError(baseHistory);
      if (historyLimitError) throw new Error(historyLimitError);
      const history = session.agentType
        ? structureClaudeCodeUserMessages(baseHistory)
        : injectClaudeCodeUserContext(baseHistory);
      const tools = sessionTools(session, approvalCapable);
      // The goal these tools were advertised against; a live /goal may have
      // replaced or cleared it by the time a GoalComplete call executes.
      const goalSnapshot = session.goal;
      const round = await collectProviderRound({
        provider: activeProvider,
        history,
        streamOptions: {
          tools,
          system: sessionSystemPrompt(session, currentDirectory, activeProvider.model),
          ...(session.agentType ? { temperature: 1 } : {}),
          ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
        },
        signal: controller.signal,
        session,
        assistantMessage,
        emit,
        checkpoint: checkpointSession,
        onStopReason: (reason) => { stopReason = reason; },
      });
      const toolDrafts = round.toolDrafts;
      stopReason = round.stopReason;
      // A response that hit a token limit or content filter still completes
      // its stream normally; surface the truncation on the message itself.
      const cutOffReason = toolDrafts.size === 0 ? interruptionStopReason(stopReason) : undefined;
      if (cutOffReason) {
        assistantMessage.content = assistantMessage.content
          ? `${assistantMessage.content}\n\n${interruptionText(cutOffReason)}`
          : interruptionText(cutOffReason);
      }
      await store.updateMessage(session, assistantMessage);
      emit("assistant_complete", {
        message: assistantMessage,
        cacheUsage: aggregateCacheUsage(session.messages, session.cacheUsageResetThroughMessageId),
        recentCacheUsage: aggregateCacheUsage(session.messages, session.cacheUsageResetThroughMessageId, RECENT_CACHE_REQUESTS),
      });
      throwIfSessionAborted(controller.signal);

      const orderedCalls = [...toolDrafts.values()].map(({ call }) => call);
      const planModeCalls = orderedCalls.filter((call) => isPlanModeTool(call.name));
      if (planModeCalls.length > 0 && orderedCalls.length !== 1) {
        for (const call of orderedCalls) {
          if (call.status === "error") continue;
          call.status = "error";
          call.output = isPlanModeTool(call.name)
            ? `${call.name} must be the sole tool call in its model response`
            : "Tool not executed because plan mode controls must be the sole tool call in a model response";
          call.statusDisplay = { text: "NOT RUN" };
        }
      }
      const pendingSkillMessages: Message[] = [];
      // Queued input is deliberately NOT read here: input that arrived while
      // the model was streaming may not kill the call that stream produced.
      // It is drained after the batch's first tool result below.
      const interruptions: QueuedSessionInput[] = [];
      const takeReadyInputs = (): void => {
        interruptions.push(...queuedSessionMessages.takeReady(sessionId));
        interruptions.sort((left, right) => left.priority - right.priority);
      };
      if (orderedCalls.length === 0) {
        takeReadyInputs();
      }
      // The tool batch's assistant message: agent callbacks persist call state
      // onto this message even after later model rounds reassign the variable.
      const batchAssistantMessage = assistantMessage;
      let agentLinkSaveChain = Promise.resolve();
      const persistAgentLinks = (): Promise<void> => {
        const pending = agentLinkSaveChain.then(() => store.updateMessage(session, batchAssistantMessage));
        agentLinkSaveChain = pending.catch(() => undefined);
        return pending;
      };
      const agentRuns = startAgentRuns(
        orderedCalls.filter((call) => call.name === AGENT_TOOL_NAME && call.status !== "error"),
        (call) => executeAgentCall(
          session,
          call,
          controller.signal,
          persistAgentLinks,
          (updatedCall) => emit("tool_update", {
            messageId: assistantMessage.id,
            toolCall: updatedCall,
          }),
        ),
      );

      // Queued input interrupts the run at a tool boundary: the call in flight
      // finishes and everything not started yet is skipped. Input queued while
      // the model streamed this response counts the batch's first call as the
      // one in flight, so a just-streamed write executes before the interrupt
      // is honored. A message then continues the model turn; a command returns
      // control to the client.
      let endTurnAfterToolResult = false;
      for (const call of orderedCalls) {
        throwIfSessionAborted(controller.signal);
        // A first /add-dir can change the session cwd while this run is active,
        // so each newly-started tool sees the latest working directory.
        currentDirectory = sessionWorkingDirectory(session);
        let resultText = call.output;
        let resultBlocks: Array<{ type: "text"; text: string }> | undefined;
        let resultImages: MessageImage[] | undefined;
        let abortAfterResult: Error | undefined;
        let endTurnAfterResult = false;
        if (call.status !== "error") {
          if (interruptions.length > 0 && call.status === "queued") {
            call.status = "error";
            call.output = "Tool call skipped because queued input interrupted the run.";
            call.statusDisplay = { text: "NOT RUN" };
            resultText = call.output;
          } else if (call.name === ENTER_PLAN_MODE_TOOL_NAME) {
            const started = Date.now();
            try {
              if (!approvalCapable || session.agentType) throw new Error("EnterPlanMode is unavailable in this session");
              parseEnterPlanModeInput(call.input);
              if (session.planMode?.active) throw new Error("Plan mode is already active");
              call.status = "running";
              call.startedAt = new Date(started).toISOString();
              call.statusDisplay = { text: "AWAITING APPROVAL" };
              await store.updateMessage(session, assistantMessage);
              emit("tool_update", { messageId: assistantMessage.id, toolCall: call });
              const decisionPromise = planModeApprovals.waitForDecision(
                sessionId,
                call.id,
                "enter",
                controller.signal,
              );
              emit("plan_mode_request", { toolUseId: call.id, kind: "enter" });
              const decision = await decisionPromise;
              if (decision.approved) {
                const filePath = session.planMode?.planFilePath ?? planFilePath(planDirectory, session.id);
                await ensurePlanFile(filePath);
                session.planMode = { active: true, planFilePath: filePath };
                session.chatMode = false;
                emit("plan_mode_state", { planMode: session.planMode });
                call.status = "complete";
                call.output = "";
                call.statusDisplay = { text: "PLAN MODE" };
                resultText = formatEnterPlanModeResult(filePath);
              } else {
                call.status = "error";
                call.output = "";
                call.statusDisplay = { text: "DECLINED" };
                resultText = formatEnterPlanModeDeclinedResult();
                endTurnAfterResult = true;
              }
            } catch (error) {
              call.status = "error";
              call.output = errorMessage(error);
              resultText = call.output;
              if (error instanceof Error && error.name === "AbortError") abortAfterResult = error;
            }
            call.durationMs = Date.now() - started;
            call.completedAt = new Date().toISOString();
          } else if (call.name === EXIT_PLAN_MODE_TOOL_NAME) {
            const started = Date.now();
            try {
              if (!approvalCapable || session.agentType) throw new Error("ExitPlanMode is unavailable in this session");
              parseExitPlanModeInput(call.input);
              if (!session.planMode?.active) throw new Error("ExitPlanMode can only be used while plan mode is active");
              const plan = await readPlanSnapshot(session.planMode.planFilePath);
              call.status = "running";
              call.startedAt = new Date(started).toISOString();
              call.statusDisplay = { text: "AWAITING APPROVAL" };
              await store.updateMessage(session, assistantMessage);
              emit("tool_update", { messageId: assistantMessage.id, toolCall: call });
              const decisionPromise = planModeApprovals.waitForDecision(
                sessionId,
                call.id,
                "exit",
                controller.signal,
              );
              emit("plan_mode_request", {
                toolUseId: call.id,
                kind: "exit",
                plan,
                planFilePath: session.planMode.planFilePath,
              });
              const decision = await decisionPromise;
              if (decision.approved && !decision.newSession) {
                session.planMode.active = false;
                emit("plan_mode_state", { planMode: session.planMode });
                call.status = "complete";
                call.output = "";
                call.statusDisplay = { text: "APPROVED" };
                resultText = formatExitPlanModeApprovedResult(plan);
              } else if (decision.newSession) {
                session.planMode.active = false;
                const planBanner: Message = {
                  id: randomUUID(),
                  role: "assistant",
                  content: `Plan implementation session: ${decision.newSessionId ?? ""}`,
                  createdAt: new Date().toISOString(),
                  status: "complete",
                  kind: "plan-banner",
                  ...(decision.newSessionId ? { forkedSessionId: decision.newSessionId } : {}),
                };
                await store.appendMessages(session, [planBanner]);
                emit("plan_mode_state", { planMode: session.planMode });
                call.status = "complete";
                call.output = "";
                call.statusDisplay = { text: "DELEGATED" };
                resultText = formatExitPlanModeNewSessionResult(decision.newSessionId ?? "");
                endTurnAfterResult = true;
              } else if (decision.cancelled) {
                call.status = "error";
                call.output = "";
                call.statusDisplay = { text: "PLAN MODE" };
                resultText = formatExitPlanModeCancelledResult();
                endTurnAfterResult = true;
              } else {
                call.status = "error";
                call.output = "";
                call.statusDisplay = { text: "REVISE PLAN" };
                resultText = formatExitPlanModeRejectedResult(decision.feedback);
              }
            } catch (error) {
              call.status = "error";
              call.output = errorMessage(error);
              resultText = call.output;
              if (error instanceof Error && error.name === "AbortError") abortAfterResult = error;
            }
            call.durationMs = Date.now() - started;
            call.completedAt = new Date().toISOString();
          } else if (call.name === AGENT_TOOL_NAME) {
            const result = await agentRuns.get(call.id)!;
            resultText = result.resultText;
            resultBlocks = result.resultBlocks;
            abortAfterResult = result.abortAfterResult;
          } else if (call.name === ASK_USER_QUESTION_TOOL_NAME) {
            const started = Date.now();
            call.status = "running";
            call.startedAt = new Date(started).toISOString();
            call.statusDisplay = { text: "AWAITING ANSWER" };
            await store.updateMessage(session, assistantMessage);
            emit("tool_update", { messageId: assistantMessage.id, toolCall: call });
            try {
              const { questions } = parseAskUserQuestionInput(call.input);
              const answersPromise = askUserQuestions.waitForAnswers(sessionId, call.id, questions, controller.signal);
              emit("ask_user_question", { toolUseId: call.id, questions });
              const answers = await answersPromise;
              call.status = "complete";
              call.output = JSON.stringify({ answers });
              call.statusDisplay = { text: "ANSWERED" };
              resultText = formatAskUserQuestionResult(answers);
            } catch (error) {
              call.status = "error";
              call.output = errorMessage(error);
              call.statusDisplay = { text: "NOT ANSWERED" };
              resultText = call.output;
              if (error instanceof Error && error.name === "AbortError") abortAfterResult = error;
            }
            call.durationMs = Date.now() - started;
            call.completedAt = new Date().toISOString();
          } else if (call.name === BASH_TOOL.name) {
            try {
              const input = parseBashInput(call.input);
              await store.updateMessage(session, assistantMessage);
              emit("tool_update", { messageId: assistantMessage.id, toolCall: call });
              if (input.runInBackground) {
                const started = Date.now();
                call.status = "running";
                call.startedAt = new Date(started).toISOString();
                call.timeoutMs = input.timeoutMs;
                call.statusDisplay = { text: "STARTING", appendElapsed: true };
                emit("tool_update", { messageId: assistantMessage.id, toolCall: call });
                await store.updateMessage(session, assistantMessage);
                const task = await backgroundTasks.start(sessionId, input, currentDirectory, controller.signal);
                const message = `Command running in background with ID: ${task.id}. Use TaskOutput to read its output and status; a task notification with the result is delivered when it completes.`;
                call.status = "complete";
                call.output = message;
                call.exitCode = 0;
                call.durationMs = Date.now() - started;
                call.workingDirectory = task.workingDirectory;
                call.backgroundTaskId = task.id;
                call.statusDisplay = { text: "BACKGROUND" };
                call.completedAt = new Date().toISOString();
                resultText = message;
              } else {
                const result = await bashExecutor.run(input, currentDirectory, controller.signal, {
                  onRunning: async (workingDirectory, statusDisplay) => {
                    call.status = "running";
                    call.startedAt = new Date().toISOString();
                    call.workingDirectory = workingDirectory;
                    call.timeoutMs = input.timeoutMs;
                    call.statusDisplay = statusDisplay;
                    emit("tool_update", { messageId: assistantMessage.id, toolCall: call });
                    await store.updateMessage(session, assistantMessage);
                  },
                  onOutput: (chunk) => {
                    call.output += chunk;
                    emit("tool_output", { messageId: assistantMessage.id, toolUseId: call.id, chunk });
                    void checkpointSession().catch((error) => {
                      logServerError(`Could not checkpoint session ${sessionId}`, error);
                    });
                  },
                });
                await snapshotSave;
                call.status = result.status;
                call.output = result.output;
                call.exitCode = result.exitCode;
                call.durationMs = result.durationMs;
                call.workingDirectory = result.workingDirectory;
                call.statusDisplay = result.statusDisplay;
                call.completedAt = new Date().toISOString();
                resultText = result.resultText;
              }
            } catch (error) {
              call.status = "error";
              call.output = errorMessage(error);
              call.completedAt = new Date().toISOString();
              resultText = call.output;
              if (error instanceof Error && error.name === "AbortError") abortAfterResult = error;
            }
          } else if (isRegularTool(call.name)) {
            const result = await executeRegularTool(call, {
              session,
              sessionId,
              signal: controller.signal,
              currentDirectory,
              backgroundTasks,
              backgroundAgentTasks,
              onRunning: () => emit("tool_update", { messageId: assistantMessage.id, toolCall: call }),
            });
            resultText = result.resultText;
            if (result.waiting) waitingToolCallIds.add(call.id);
            abortAfterResult = result.abortAfterResult;
            if (result.planningTasksUpdated) {
              emit("planning_tasks_update", {
                tasks: session.planningTasks ?? [],
                archiveHighWaterMark: session.planningTaskArchiveHighWaterMark ?? 0,
              });
            }
          } else if (call.name === GOAL_COMPLETE_TOOL_NAME) {
            const started = Date.now();
            call.status = "running";
            call.startedAt = new Date(started).toISOString();
            emit("tool_update", { messageId: assistantMessage.id, toolCall: call });
            try {
              parseGoalCompleteInput(call.input);
              if (session.goal !== goalSnapshot) {
                call.status = "error";
                call.statusDisplay = { text: "GOAL CHANGED" };
                call.output = session.goal === undefined
                  ? "The goal was already cleared while you were responding; no goal is active and no further reminders will be sent."
                  : `The goal was replaced while you were responding. The previous goal was not cleared; the active goal is now: "${session.goal}"`;
                resultText = call.output;
              } else {
                // Clear and persist before the tool result lands, so a crash
                // between them can at worst lose the reminder, not resurrect the goal.
                delete session.goal;
                await store.saveMeta(session);
                call.status = "complete";
                call.output = "Goal cleared. Give your final response; no further goal reminders will be sent.";
                call.statusDisplay = { text: "GOAL CLEARED" };
                resultText = call.output;
              }
            } catch (error) {
              call.status = "error";
              call.output = errorMessage(error);
              resultText = call.output;
            }
            call.durationMs = Date.now() - started;
            call.completedAt = new Date().toISOString();
          } else if (FILE_TOOLS.some((tool) => tool.name === call.name)) {
            const started = Date.now();
            call.status = "running";
            call.startedAt = new Date(started).toISOString();
            if (typeof call.input.file_path === "string") call.filePath = call.input.file_path;
            emit("tool_update", { messageId: assistantMessage.id, toolCall: call });
            try {
              const result = await executeFileTool(
                call.name,
                call.input,
                session,
                currentDirectory,
                controller.signal,
                session.planMode?.active ? { onlyMutationPath: session.planMode.planFilePath } : undefined,
              );
              call.status = "complete";
              call.filePath = result.filePath;
              call.output = result.output;
              if (result.readRange) call.readRange = result.readRange;
              resultText = result.resultText;
              if (result.image) {
                const stored = await store.storeImage(session.id, result.image);
                const imageResultMessage: Message = {
                  id: randomUUID(),
                  role: "user",
                  content: result.resultText,
                  createdAt: new Date().toISOString(),
                  status: "complete",
                  kind: "tool-result",
                  toolUseId: call.id,
                  images: [stored],
                };
                const imageLimitError = await sessionImageLimitError(session, imageResultMessage);
                if (imageLimitError) {
                  if (session.fileReadState) delete session.fileReadState[result.filePath];
                  throw new Error(imageLimitError);
                }
                resultImages = [stored];
              }
              await recordTouchedPath(session, result.filePath);
            } catch (error) {
              call.status = "error";
              call.output = errorMessage(error);
              resultText = call.output;
            }
            call.durationMs = Date.now() - started;
            call.completedAt = new Date().toISOString();
          } else if (call.name === SKILL_TOOL_NAME) {
            const started = Date.now();
            call.status = "running";
            call.startedAt = new Date(started).toISOString();
            emit("tool_update", { messageId: assistantMessage.id, toolCall: call });
            try {
              const input = parseSkillInput(call.input);
              const resolved = resolveSkill(
                await sessionSkills(session),
                input.skill,
                session.skillTouchedPaths ?? [],
                currentDirectory,
              );
              if ("error" in resolved) throw new Error(resolved.error);
              const expanded = await expandSkill(resolved.skill, input.args, {
                sessionId: session.id,
                cwd: currentDirectory,
                signal: controller.signal,
              });
              const resolvedModel = resolveSkillModel(expanded.model, activeProviderCatalog().models);
              if (resolvedModel) {
                turnModel = resolvedModel;
                call.skillModel = resolvedModel;
              }
              if (expanded.effort) {
                turnEffort = expanded.effort;
                call.skillEffort = expanded.effort;
              }
              recordInvokedSkill(session, resolved.skill, expanded.content);
              call.status = "complete";
              call.output = skillInvocationPreview(expanded.content);
              call.statusDisplay = { text: "SKILL LOADED" };
              resultText = `Launching skill: ${expanded.name}`;
              pendingSkillMessages.push({
                id: randomUUID(),
                role: "user",
                content: `<command-name>/${expanded.name}</command-name>\n\n${expanded.content}`,
                createdAt: new Date().toISOString(),
                status: "complete",
                kind: "skill",
                skillName: expanded.name,
              });
            } catch (error) {
              call.status = "error";
              call.output = errorMessage(error);
              call.statusDisplay = { text: "SKILL FAILED" };
              resultText = call.output;
              if (error instanceof Error && error.name === "AbortError") abortAfterResult = error;
            }
            call.durationMs = Date.now() - started;
            call.completedAt = new Date().toISOString();
          } else {
            call.status = "error";
            call.output = `Unknown tool: ${call.name}`;
          }
        }
        emit("tool_update", {
          messageId: assistantMessage.id,
          toolCall: resultImages?.length ? { ...call, images: resultImages } : call,
        });
        const toolResultMessage: Message = {
          id: randomUUID(),
          role: "user",
          content: resultText || call.output || "Tool failed without output",
          createdAt: new Date().toISOString(),
          status: "complete",
          kind: "tool-result",
          toolUseId: call.id,
          toolError: call.status !== "complete",
          ...(resultBlocks ? { contentBlocks: resultBlocks } : {}),
          ...(resultImages?.length ? { images: resultImages } : {}),
        };
        const appendedSkillMessages = pendingSkillMessages.splice(0);
        await store.appendMessages(session, [toolResultMessage, ...appendedSkillMessages]);
        await store.updateMessage(session, assistantMessage);
        if (abortAfterResult) throw abortAfterResult;
        throwIfSessionAborted(controller.signal);
        takeReadyInputs();
        if (endTurnAfterResult) {
          endTurnAfterToolResult = true;
          break;
        }
      }

      // Crossed the auto-compact threshold: queue the server /compact and take
      // it now that the tool batch has finished.
      if (await shouldAutoCompactSession(session)) queuedSessionMessages.enqueueCompaction(sessionId);
      takeReadyInputs();

      const roundWasInterrupted = interruptions.length > 0;
      let autoCompactionContinuedTurn = false;
      let interruption = interruptions.shift();
      if (interruption?.priority === 0
        && interruption.kind === "command"
        && interruption.content.trim().toLowerCase() === "/compact") {
        const result = await startSessionCompaction(session, emit, false).completion;
        if (result.compacted) {
          const continuationMessage: Message = {
            id: randomUUID(),
            role: "user",
            content: AUTO_COMPACTION_CONTINUE_MESSAGE,
            createdAt: new Date().toISOString(),
            status: "complete",
          };
          await store.appendMessages(session, [continuationMessage]);
          emit("user_message", { message: continuationMessage });
          autoCompactionContinuedTurn = true;
        }
        // Input can be queued while summary generation is in flight. Pull it
        // in now and honor the queue's replaceable-user-slot semantics by
        // taking the newest remaining priority-two entry.
        takeReadyInputs();
        interruption = interruptions.pop();
        // The automatic run also satisfies a manual /compact that was queued
        // during the tool call. Any queued message remains to be injected below.
        if (interruption?.kind === "command" && interruption.content.trim().toLowerCase() === "/compact") {
          interruption = undefined;
        }
      }
      if (interruption?.kind === "message") {
        const queuedUserMessage: Message = {
          id: randomUUID(),
          role: "user",
          content: interruption.content,
          createdAt: new Date().toISOString(),
          status: "complete",
          ...(interruption.images?.length ? { images: interruption.images } : {}),
        };
        // The interruption starts a fresh user turn: skill model/effort
        // overrides from the interrupted turn no longer apply.
        turnModel = undefined;
        turnEffort = undefined;
        await store.appendMessages(session, [queuedUserMessage]);
        emit("user_message", { message: queuedUserMessage });
      } else if (interruption?.kind === "command") {
        if (interruption.content.trim().toLowerCase() === "/compact") {
          await startSessionCompaction(session, emit, false).completion;
        }
        scheduleSessionWake(sessionId);
        emit("done", { message: assistantMessage, ...pagedSessionPayload(session) });
        return;
      }

      if ((orderedCalls.length === 0 || endTurnAfterToolResult)
        && interruption?.kind !== "message"
        && !autoCompactionContinuedTurn) {
        // An active goal turns a natural stop into another round: the reminder
        // is an ordinary persisted user message, so it survives refreshes and
        // compaction like any other. Plan-mode handoffs and queued commands
        // still return control above; a live /goal clear falls to `done`.
        if (!session.parentSessionId && orderedCalls.length === 0 && session.goal) {
          const goalReminder: Message = {
            id: randomUUID(),
            role: "user",
            content: formatGoalReminder(session.goal),
            createdAt: new Date().toISOString(),
            status: "complete",
          };
          // The reminder starts a fresh user turn for skill override purposes.
          turnModel = undefined;
          turnEffort = undefined;
          await store.appendMessages(session, [goalReminder]);
          emit("user_message", { message: goalReminder });
        } else {
          if (session.parentSessionId) {
            session.agentStatus = "complete";
            await store.saveMeta(session);
          }
          scheduleSessionWake(sessionId);
          emit("done", { message: assistantMessage, ...pagedSessionPayload(session) });
          return;
        }
      }

      const loop = !roundWasInterrupted && planModeCalls.length === 0
        ? toolLoopTracker.record([...toolDrafts.values()].map(({ call }) => ({
            name: call.name,
            input: call.input,
            status: call.status,
            output: call.output,
            waiting: waitingToolCallIds.has(call.id),
          })))
        : null;
      // The first detection course-corrects with a nudge; only a repeated
      // detection after the warning ends the run.
      if (loop) {
        if (loopWarned) throw new Error(formatToolLoopError(loop));
        loopWarned = true;
        const loopNudge: Message = {
          id: randomUUID(),
          role: "user",
          content: formatToolLoopNudge(loop),
          createdAt: new Date().toISOString(),
          status: "complete",
        };
        // The nudge starts a fresh user turn for skill override purposes.
        turnModel = undefined;
        turnEffort = undefined;
        await store.appendMessages(session, [loopNudge]);
        emit("user_message", { message: loopNudge });
      }
      assistantMessage = createAssistantMessage();
      await store.appendMessages(session, [assistantMessage]);
      emit("continuation", { assistantMessage });
    }
  } catch (error) {
    // A tool-output checkpoint may still be queued when an abort arrives.
    await snapshotSave;
    const manuallyStopped = manuallyAbortedSessions.delete(sessionId);
    if (error instanceof Error && error.name !== "AbortError") {
      logServerError(`amber: session ${sessionId} run failed`, error);
    }
    if (assistantMessage.status === "streaming") {
      assistantMessage.status = "error";
      if (!assistantMessage.content) {
        // The error event only reaches attached clients; persist the provider
        // failure on the message so a reloaded session explains the stop.
        assistantMessage.content = interruptionText(
          manuallyStopped
            ? MANUAL_AGENT_STOP_TEXT
            : interruptionStopReason(stopReason) ?? failureReason(error),
        );
      }
    }
    if (session.parentSessionId) session.agentStatus = manuallyStopped ? "stopped" : "error";
    await store.updateMessage(session, assistantMessage);
    const message = error instanceof Error && error.name === "AbortError" ? "Session aborted" : errorMessage(error);
    if (!response.writableEnded) emit("error", { error: message, message: assistantMessage, ...pagedSessionPayload(session) });
  } finally {
    automaticNameRuns.get(sessionId)?.listeners.delete(onAutomaticName);
    // Anything still queued was never injected; the client dispatches it once
    // this run has finished.
    queuedSessionMessages.clear(sessionId);
    interruptibleSessions.delete(sessionId);
    manuallyAbortedSessions.delete(sessionId);
    activeSessions.unregister(sessionId, controller);
    response.end();
  }
}

function startAutomaticSessionName(session: Session, listener: (title: string) => void): void {
  if (automaticNameRuns.has(session.id)) return;
  const controller = new AbortController();
  const run: AutomaticNameRun = {
    controller,
    sessions: new Set([session]),
    listeners: new Set([listener]),
    completion: Promise.resolve(),
  };
  automaticNameRuns.set(session.id, run);
  const messages = structuredClone(session.messages);
  const compaction = session.compaction ? structuredClone(session.compaction) : undefined;

  run.completion = (async () => {
    try {
      const title = await generateSessionTitle(providerForSession(session), messages, controller.signal, compaction);
      if (automaticNameRuns.get(session.id) !== run) return;
      const persisted = await store.get(session.id);
      if (automaticNameRuns.get(session.id) !== run) return;
      if (!persisted || persisted.title !== persisted.id) {
        if (persisted) {
          for (const observed of run.sessions) observed.title = persisted.title;
        }
        return;
      }

      for (const observed of run.sessions) observed.title = title;
      const currentSession = [...run.sessions].at(-1) ?? session;
      await store.rename(currentSession, title);
      if (automaticNameRuns.get(session.id) !== run) return;
      for (const notify of run.listeners) notify(title);
    } catch (error) {
      if (!(error instanceof Error && error.name === "AbortError")) {
        logServerError(`Could not automatically name session ${session.id}`, error);
      }
    } finally {
      if (automaticNameRuns.get(session.id) === run) automaticNameRuns.delete(session.id);
    }
  })();
}

async function stopAutomaticSessionName(sessionId: string): Promise<void> {
  const run = automaticNameRuns.get(sessionId);
  if (!run) return;
  automaticNameRuns.delete(sessionId);
  run.controller.abort();
  await run.completion;
}

function createAssistantMessage(createdAt = new Date().toISOString()): Message {
  return { id: randomUUID(), role: "assistant", content: "", createdAt, status: "streaming" };
}

/** Skills visible to a session, rediscovered so additions take effect immediately. */
async function sessionSkills(session: Session): Promise<SkillDefinition[]> {
  const cwd = sessionWorkingDirectory(session);
  const context: SkillDiscoveryContext = {
    cwd,
    enabledPlugins: await sessionEnabledPlugins(cwd, settings?.enabled_plugins),
    homeDirectory: homedir(),
    // Keep skills from every directory the session can access, including the
    // server's original workspace after the user changes the session CWD.
    addDirRoots: sessionDirectoryRoots(session),
    extraProjectRoots: session.skillRoots ?? [],
    touchedPaths: session.skillTouchedPaths ?? [],
  };
  return discoverSkills(context);
}

/** Supersedes a catalog announcement when every skill has gone away. */
const EMPTY_SKILL_CATALOG_REMINDER = "<system-reminder>\nNo skills are currently available for use with the Skill tool.\n</system-reminder>\n";

/** The catalog announcement still inside the active history, superseded by none. */
function announcedSkillCatalog(session: Session): string | undefined {
  const boundary = session.compaction
    ? session.messages.findIndex((message) => message.id === session.compaction?.throughMessageId)
    : -1;
  for (let index = session.messages.length - 1; index > boundary; index -= 1) {
    const message = session.messages[index];
    if (message?.kind === "skill-catalog") return message.content;
  }
  return undefined;
}

/**
 * Appends the skill catalog to the conversation whenever it changes. The
 * announcement is a persisted message rather than a per-request injection, so
 * the start of history never rewrites — a change lands at the turn that caused
 * it, and building history drops listings a newer one has superseded.
 */
async function announceSkillCatalog(session: Session, assistantMessage: Message, cwd: string): Promise<void> {
  const reminder = renderSkillReminder(invocableSkills(await sessionSkills(session), session.skillTouchedPaths ?? [], cwd));
  const previous = announcedSkillCatalog(session);
  const content = reminder ?? (previous !== undefined ? EMPTY_SKILL_CATALOG_REMINDER : undefined);
  if (content === undefined || content === previous) return;
  const message: Message = {
    id: randomUUID(),
    role: "user",
    kind: "skill-catalog",
    content,
    createdAt: new Date().toISOString(),
    status: "complete",
  };
  // Before the streaming assistant placeholder, so the announcement rides the
  // user turn it belongs to rather than trailing the response.
  await store.insertMessages(session, assistantMessage.id, [message]);
}

/**
 * Captures the global and project AGENTS.md files once per session; the
 * snapshots ride in the system prompt, so they survive compaction untouched.
 */
async function captureSessionInstructions(session: Session, currentDirectory: string): Promise<void> {
  if (session.instructions !== undefined) return;
  if (session.agentType) {
    session.instructions = {};
  } else {
    const user = await loadUserInstructions();
    const project = await loadProjectInstructions(currentDirectory);
    for (const problem of [user.problem, project.problem]) {
      if (problem && !reportedUserInstructionProblems.has(problem)) {
        reportedUserInstructionProblems.add(problem);
        logServerError(`amber: ${problem}`);
      }
    }
    session.instructions = {
      ...(user.text ? { user: user.text } : {}),
      ...(project.text ? { project: project.text } : {}),
    };
  }
  await store.saveMeta(session);
}

/** Records a file touched by Read/Write/Edit to activate path-gated and nested skills. */
async function recordTouchedPath(session: Session, filePath: string | undefined): Promise<void> {
  if (!filePath) return;
  const touched = session.skillTouchedPaths ?? [];
  if (!touched.includes(filePath)) {
    touched.push(filePath);
    if (touched.length > 200) touched.splice(0, touched.length - 200);
    session.skillTouchedPaths = touched;
  }
  for (const root of await discoverNestedProjectRoots(filePath)) {
    if (!(session.skillRoots ?? []).includes(root)) (session.skillRoots ??= []).push(root);
  }
}

function recordInvokedSkill(session: Session, skill: SkillDefinition, content: string): void {
  const invoked = session.invokedSkills ?? [];
  const entry: SessionInvokedSkill = {
    name: skill.name,
    path: skill.filePath,
    content,
    invokedAt: new Date().toISOString(),
  };
  const existing = invoked.findIndex((candidate) => candidate.name === skill.name);
  if (existing >= 0) invoked[existing] = entry;
  else invoked.push(entry);
  session.invokedSkills = invoked;
}

function sessionDirectoryRoots(session: Session): string[] {
  return [...new Set([workspaceRoot, ...(session.directories ?? [])])];
}

function sessionWorkingDirectory(session: Session): string {
  return session.cwd ?? workspaceRoot;
}

function sessionContextTokens(session: Session): number {
  if (session.contextTokens !== undefined) return session.contextTokens;
  return session.messages.reduce((largest, message) => Math.max(
    largest,
    message.usage ? message.usage.total ?? message.usage.input + message.usage.output : 0,
  ), 0);
}

function sessionTools(session: Session, approvalCapable = true): ToolDefinition[] {
  if (session.chatMode) return [...CHAT_MODE_TOOLS];
  if (session.agentType) {
    const definition = getAgentDefinition(agentDefinitions, session.agentType);
    return toolsForAgentMode(session.planMode?.active === true || definition.readOnly);
  }
  const tools = toolsForPlanMode(claudeCodeTools, session.planMode?.active === true, approvalCapable);
  return session.goal ? [...tools, GOAL_COMPLETE_TOOL] : tools;
}

function sessionSystemPrompt(
  session: Session,
  currentDirectory: string,
  model: string,
): string | import("./types.js").ProviderSystemBlock[] {
  if (session.chatMode) return chatModeSystemBlocks();
  const system = !session.agentType
    ? buildClaudeCodeSystemPrompt(
        currentDirectory,
        model,
        session.instructions?.user,
        session.instructions?.project,
      )
    : buildClaudeCodeAgentSystemPrompt(
        currentDirectory,
        model,
        getAgentDefinition(agentDefinitions, session.agentType).systemPrompt,
      );
  if (session.planMode?.active) system.push(planModeSystemBlock(session.planMode.planFilePath, Boolean(session.agentType)));
  return system;
}

function providerForSession(session: Session): LlmProvider {
  const catalog = activeProviderCatalog();
  return catalog.provider(session.model && catalog.has(session.model) ? session.model : undefined);
}

function isPlanModeTool(name: string): boolean {
  return name === ENTER_PLAN_MODE_TOOL_NAME || name === EXIT_PLAN_MODE_TOOL_NAME;
}

interface AgentExecutionResult {
  resultText: string;
  resultBlocks?: Array<{ type: "text"; text: string }>;
  abortAfterResult?: Error;
}

async function executeAgentCall(
  parent: Session,
  call: ToolCall,
  signal: AbortSignal,
  persistParent: () => Promise<void>,
  onUpdate: (call: ToolCall) => void,
): Promise<AgentExecutionResult> {
  const started = Date.now();
  call.status = "running";
  call.startedAt = new Date(started).toISOString();
  call.statusDisplay = { text: "RUNNING AGENT", appendElapsed: true };
  onUpdate(call);
  let resultText = "";
  let resultBlocks: Array<{ type: "text"; text: string }> | undefined;
  let abortAfterResult: Error | undefined;
  let child: Session | undefined;
  try {
    throwIfSessionAborted(signal);
    const input = parseAgentInput(call.input, agentDefinitions);
    const catalog = activeProviderCatalog();
    const agentDefinition = getAgentDefinition(agentDefinitions, input.subagentType);
    const agentModel = resolveAgentModel(
      agentDefinition.model,
      catalog.defaultAgentModel,
      parent.model && catalog.has(parent.model) ? parent.model : undefined,
      catalog.defaultModel,
    );
    child = await store.createAgentSession(
      parent,
      input.subagentType,
      input.description,
      agentModel,
      agentDefinition.thinking_level,
    );
    throwIfSessionAborted(signal);
    call.agentSessionId = child.id;
    call.agentType = input.subagentType;
    const agentModelInfo = catalog.model(child.model);
    call.agentModel = agentModelInfo.key;
    call.agentThinkingLevel = child.thinkingLevel ?? agentModelInfo.thinkingLevel;
    await persistParent();
    onUpdate(call);
    if (input.runInBackground) {
      const backgroundController = new AbortController();
      const abortBackground = () => backgroundController.abort();
      signal.addEventListener("abort", abortBackground, { once: true });
      if (signal.aborted) backgroundController.abort();
      const childId = child.id;
      const backgroundRun = runSessionPrompt(childId, input.prompt, backgroundController.signal);
      void backgroundRun.catch(async (error) => {
        try {
          const persistedChild = await store.get(childId);
          if (persistedChild?.agentStatus === "running") {
            persistedChild.agentStatus = isManualAgentStop(error) ? "stopped" : "error";
            await store.saveMeta(persistedChild);
            broadcastSessionEvent(persistedChild.id, "error", {
              error: errorMessage(error),
              ...pagedSessionPayload(persistedChild),
            });
          }
        } catch (persistError) {
          logServerError(`Could not persist background agent failure ${childId}`, persistError);
        }
      }).finally(() => {
        signal.removeEventListener("abort", abortBackground);
        // Runs after the failure-persist catch settles, so the child's status
        // is durable before the wake looks for finished background work. An
        // aborted parent run must not wake itself to report its own kill.
        if (!signal.aborted) scheduleSessionWake(parent.id);
      });

      resultText = `Agent running in background with ID: ${child.id}. Use TaskOutput with this ID to check its status or wait for its result; its result is also delivered as a task notification once it finishes.`;
      resultBlocks = [
        { type: "text", text: resultText },
        { type: "text", text: `agentId: ${child.id}` },
      ];
      call.status = "complete";
      call.output = resultText;
      call.statusDisplay = { text: "BACKGROUND" };
      await persistParent();
    } else {
      resultText = await runSessionPrompt(child.id, input.prompt, signal);
      const stats = await agentUsage(child.id);
      resultBlocks = [
        { type: "text", text: resultText },
        {
          type: "text",
          text: `agentId: ${child.id}\n`
            + `<usage>total_tokens: ${stats.totalTokens}\ntool_uses: ${stats.toolUses}\nduration_ms: ${Date.now() - started}</usage>`,
        },
      ];
      call.status = "complete";
      call.output = resultText;
      call.statusDisplay = { text: "AGENT COMPLETE" };
      await persistParent();
    }
  } catch (error) {
    call.status = "error";
    call.output = errorMessage(error);
    call.statusDisplay = { text: "AGENT FAILED" };
    resultText = call.output;
    if (error instanceof Error && error.name === "AbortError") abortAfterResult = error;
    if (child) {
      child.agentStatus = isManualAgentStop(error) ? "stopped" : "error";
      try {
        await store.saveMeta(child);
        broadcastSessionEvent(child.id, "error", { error: call.output, ...pagedSessionPayload(child) });
      } catch { /* preserve the original agent failure */ }
    }
    try {
      await persistParent();
    } catch {
      // Preserve the original agent failure in the tool result.
    }
  }
  call.durationMs = Date.now() - started;
  call.completedAt = new Date().toISOString();
  onUpdate(call);
  return {
    resultText,
    ...(resultBlocks ? { resultBlocks } : {}),
    ...(abortAfterResult ? { abortAfterResult } : {}),
  };
}

async function agentUsage(sessionId: string): Promise<{ totalTokens: number; toolUses: number }> {
  const session = await store.get(sessionId);
  if (!session) return { totalTokens: 0, toolUses: 0 };
  return {
    totalTokens: session.messages.reduce(
      (total, message) => total + (message.usage?.input ?? 0) + (message.usage?.output ?? 0),
      0,
    ),
    toolUses: session.messages.filter((message) => message.kind === "tool-result").length,
  };
}

async function completedBackgroundNotifications(session: Session): Promise<{
  notifications: Message[];
  updatedMessages: Message[];
}> {
  const notifications: Message[] = [];
  const updatedMessages: Message[] = [];
  for (const message of session.messages) {
    let messageUpdated = false;
    for (const call of message.toolCalls ?? []) {
      if (call.name === AGENT_TOOL_NAME
        && call.agentSessionId
        && !call.agentNotificationDeliveredAt) {
        const child = await store.get(call.agentSessionId);
        if (!child || (child.agentStatus !== "complete" && child.agentStatus !== "error" && child.agentStatus !== "stopped")) continue;
        const result = agentFinalMessage(child);
        const fallback = child.agentStatus === "stopped"
          ? "Agent stopped by the user."
          : child.agentStatus === "error" ? "Agent failed without a final response." : "Agent completed without a text response.";
        const deliveredAt = new Date().toISOString();
        call.agentNotificationDeliveredAt = deliveredAt;
        messageUpdated = true;
        notifications.push(notificationMessage(deliveredAt, [
          "<task-notification>",
          `<task-id>${child.id}</task-id>`,
          `<status>${child.agentStatus}</status>`,
          `<summary>${child.agentDescription ?? child.title}</summary>`,
          `<result>${result || fallback}</result>`,
          "</task-notification>",
        ].join("\n")));
      }
      if (call.name === BASH_TOOL.name
        && call.backgroundTaskId
        && !call.taskNotificationDeliveredAt) {
        const task = backgroundTasks.get(session.id, call.backgroundTaskId);
        if (!task || task.status === "running") continue;
        const deliveredAt = new Date().toISOString();
        call.taskNotificationDeliveredAt = deliveredAt;
        messageUpdated = true;
        notifications.push(notificationMessage(deliveredAt, [
          "<task-notification>",
          `<task-id>${task.id}</task-id>`,
          "<task-type>background-bash</task-type>",
          `<status>${task.status}</status>`,
          `<summary>${task.description}</summary>`,
          `<result>${backgroundTaskResult(task)}</result>`,
          "</task-notification>",
        ].join("\n")));
      }
    }
    if (messageUpdated) updatedMessages.push(message);
  }
  return { notifications, updatedMessages };
}

function notificationMessage(createdAt: string, content: string): Message {
  return {
    id: randomUUID(),
    role: "user",
    content,
    createdAt,
    status: "complete",
    kind: "agent-notification",
  };
}

const BACKGROUND_NOTIFICATION_OUTPUT_CHARACTERS = 4_000;

function backgroundTaskResult(task: BackgroundTask): string {
  const output = task.combinedOutput.trim();
  const tail = output.length > BACKGROUND_NOTIFICATION_OUTPUT_CHARACTERS
    ? `[older output truncated]\n${output.slice(-BACKGROUND_NOTIFICATION_OUTPUT_CHARACTERS)}`
    : output;
  return [
    `exit code: ${task.exitCode ?? "unknown"}`,
    ...(tail ? [`output:\n${tail}`] : []),
    ...(task.spillPath ? [`full output spilled to: ${task.spillPath}`] : []),
  ].join("\n");
}

async function hasPendingBackgroundNotifications(session: Session): Promise<boolean> {
  for (const message of session.messages) {
    for (const call of message.toolCalls ?? []) {
      if (call.name === AGENT_TOOL_NAME && call.agentSessionId && !call.agentNotificationDeliveredAt) {
        const child = await store.get(call.agentSessionId);
        if (child && child.agentStatus !== "running") return true;
      }
      if (call.name === BASH_TOOL.name && call.backgroundTaskId && !call.taskNotificationDeliveredAt) {
        const task = backgroundTasks.get(session.id, call.backgroundTaskId);
        if (task && task.status !== "running") return true;
      }
    }
  }
  return false;
}

/** Resolves background agent sub-sessions launched directly by a session. */
const backgroundAgentTasks: BackgroundAgentSource = {
  async task(parentSessionId, taskId) {
    const child = await store.get(taskId);
    if (!child || child.parentSessionId !== parentSessionId || !child.agentStatus) return null;
    return {
      id: child.id,
      agentType: child.agentType ?? "agent",
      description: child.agentDescription ?? child.title,
      status: child.agentStatus,
      result: agentFinalMessage(child),
      startedAt: child.createdAt,
      ...(child.agentStatus === "running" ? {} : { completedAt: child.updatedAt }),
    };
  },
};

function agentFinalMessage(session: Session): string {
  return session.messages
    .filter((message) => message.role === "assistant" && isModelMessage(message))
    .at(-1)?.content.trim() ?? "";
}

async function runSessionPrompt(sessionId: string, prompt: string, signal: AbortSignal): Promise<string> {
  const response = await fetch(loopbackSessionMessagesUrl(sessionId), {
    method: "POST",
    headers: { "content-type": "application/json", "x-amber-agent-token": agentRunToken },
    body: JSON.stringify({ content: prompt }),
    signal,
  });
  if (!response.ok) throw new Error(`Session failed (${response.status}): ${await response.text()}`);

  let result: string | undefined;
  for await (const { event, data } of readServerSentEvents(response)) {
    if (!data) continue;
    const payload = JSON.parse(data) as { error?: string; message?: Message };
    if (event === "done") result = payload.message?.content ?? "";
    if (event === "error") {
      const content = payload.message?.content?.trim() ?? "";
      throw new Error(content.startsWith(RESPONSE_INTERRUPTED_TEXT) ? content : payload.error ?? "Session failed");
    }
  }
  if (result === undefined) throw new Error("Session ended without a final response");
  return result || "Session completed without a text response.";
}

function loopbackSessionMessagesUrl(sessionId: string): string {
  const loopbackHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host.includes(":") ? `[${host}]` : host;
  return `http://${loopbackHost}:${port}/api/sessions/${sessionId}/messages`;
}

const wakingSessions = new Set<string>();
const wakeRecheckSessions = new Set<string>();

/**
 * Starts a run on an idle session so finished background agent or Bash results
 * are delivered as notifications. No-op when a run is already active or nothing
 * is pending; completions arriving during a run are picked up by the run-end
 * re-check or the owning run's next round.
 */
function scheduleSessionWake(sessionId: string): void {
  if (wakeDisabled || !providerCatalog) return;
  if (wakingSessions.has(sessionId)) {
    // A completion while a wake is still finishing must not be dropped: the
    // in-flight wake's POST stream only ends after its run does, and the
    // run-end re-check also lands inside that window. Defer one re-check.
    wakeRecheckSessions.add(sessionId);
    return;
  }
  wakingSessions.add(sessionId);
  void (async () => {
    try {
      const session = await store.get(sessionId);
      if (!session || activeSessions.has(sessionId)) return;
      if (!(await hasPendingBackgroundNotifications(session))) return;
      const response = await fetch(loopbackSessionMessagesUrl(sessionId), {
        method: "POST",
        headers: { "content-type": "application/json", "x-amber-agent-token": agentRunToken },
        body: JSON.stringify({ wake: true }),
      });
      // 409/404 and the no-op JSON reply are both benign; otherwise drain the
      // run to completion so the connection is released.
      if (response.ok && response.body) {
        for await (const _event of readServerSentEvents(response)) { /* drained */ }
      } else {
        await response.arrayBuffer().catch(() => undefined);
      }
    } catch (error) {
      logServerError(`Could not wake session ${sessionId}`, error);
    } finally {
      wakingSessions.delete(sessionId);
      if (wakeRecheckSessions.delete(sessionId)) scheduleSessionWake(sessionId);
    }
  })();
}

async function listDirectoryCompletions(response: ServerResponse, sessionId: string, url: URL): Promise<void> {
  const session = await store.get(sessionId);
  if (!session) { json(response, 404, { error: "Session not found" }); return; }
  const command = url.searchParams.get("command");
  if (command !== "cwd" && command !== "add-dir" && command !== "remove-dir" && command !== "file") {
    return json(response, 400, { error: "Path completion requires command=cwd, command=add-dir, command=remove-dir, or command=file" });
  }
  const fragment = url.searchParams.get("path") ?? "";
  if (fragment.includes("\0") || fragment.includes("\n") || fragment.length > 4_096) {
    return json(response, 400, { error: "Invalid directory completion path" });
  }
  const currentDirectory = sessionWorkingDirectory(session);
  if (command === "file") {
    return json(response, 200, {
      directories: await completeFiles(fragment, currentDirectory),
    });
  }
  if (command === "cwd" && fragment === "") {
    return json(response, 200, { directories: await completeDirectoryRoots(sessionDirectoryRoots(session)) });
  }
  if (command === "remove-dir") {
    // Only added roots are removable, and roots deleted from disk still count.
    const prefix = expandHomePath(fragment).toLocaleLowerCase();
    const directories = [...new Set(session.directories ?? [])]
      .filter((root) => root.toLocaleLowerCase().startsWith(prefix))
      .map((root) => ({ value: root, absolutePath: root }));
    return json(response, 200, { directories });
  }
  const directories = await completeDirectories(fragment, command === "cwd" ? currentDirectory : workspaceRoot);
  json(response, 200, { directories });
}

async function shouldAutoCompactSession(session: Session): Promise<boolean> {
  if (session.autoCompactDisabled) return false;
  if (!compactionTarget(session)) return false;
  // Agent sub-sessions only compact when the agent opts in; disabled by default.
  if (session.agentType && !agentDefinitions.find((agent) => agent.type === session.agentType)?.compact) return false;
  const catalog = activeProviderCatalog();
  const compactTokens = catalog.model(session.model && catalog.has(session.model) ? session.model : undefined).compactTokens;
  const history = buildProviderHistory(session.messages, undefined, session.compaction, undefined, await providerImages(session));
  return shouldAutoCompact(compactTokens, sessionContextTokens(session), history);
}

async function sessionImageLimitError(session: Session, appendedMessage?: Message): Promise<string | undefined> {
  return providerImageLimitError(buildProviderHistory(
    appendedMessage ? [...session.messages, appendedMessage] : session.messages,
    undefined,
    session.compaction,
    session.invokedSkills,
    await providerImages(session, appendedMessage),
  ));
}

/** Base64 for the stored images in the session's provider window, read from disk once per session object. */
async function providerImages(session: Session, appendedMessage?: Message): Promise<ReadonlyMap<string, string>> {
  let cache = providerImageCaches.get(session);
  if (!cache) {
    cache = new Map();
    providerImageCaches.set(session, cache);
  }
  await hydrateProviderImages(
    appendedMessage ? [...session.messages, appendedMessage] : session.messages,
    providerWindowStart(session.messages, session.compaction) + 1,
    cache,
    async (ref) => (await store.readImage(session.id, ref))?.toString("base64") ?? null,
  );
  return cache;
}

/** Moves new inline images to disk so nothing downstream carries their base64. */
async function externalizeImages(sessionId: string, images: MessageImage[]): Promise<MessageImage[]> {
  return Promise.all(images.map((image) => isStoredImage(image) ? image : store.storeImage(sessionId, image)));
}

function compactionTarget(session: Session): Message | undefined {
  const previousBoundary = session.compaction
    ? session.messages.findIndex((message) => message.id === session.compaction?.throughMessageId)
    : -1;
  const activeMessages = session.messages.slice(previousBoundary + 1);
  let targetIndex = -1;
  for (let index = 0; index < activeMessages.length; index += 1) {
    const message = activeMessages[index];
    if (message?.status === "complete" && isModelMessage(message)) targetIndex = index;
  }
  if (targetIndex < 0) return undefined;
  for (let index = targetIndex + 1; index < activeMessages.length; index += 1) {
    const message = activeMessages[index];
    if (message?.status === "complete" && isProviderMessage(message)) targetIndex = index;
  }
  return activeMessages[targetIndex];
}

async function compactSession(
  session: Session,
  signal: AbortSignal,
  onProgress?: (generatedCharacters: number) => void,
): Promise<void> {
  const throughMessage = compactionTarget(session);
  if (!throughMessage) {
    throw new Error(session.compaction ? "No new conversation to compact" : "No conversation to compact");
  }

  const imageData = await providerImages(session);
  const history = buildProviderHistory(session.messages, undefined, session.compaction, undefined, imageData);
  const beforeTokens = estimateHistoryTokens(history);
  const summary = await generateCompactionSummary(providerForSession(session), history, signal, onProgress);
  const now = new Date().toISOString();
  const coveredMessageCount = session.messages
    .slice(0, session.messages.findIndex((message) => message.id === throughMessage.id) + 1)
    .filter((message) => message.status === "complete" && isModelMessage(message)).length;
  const compaction = {
    summary,
    throughMessageId: throughMessage.id,
    createdAt: now,
    coveredMessageCount,
  };
  const afterTokens = estimateHistoryTokens(
    buildProviderHistory(session.messages, undefined, compaction, session.invokedSkills, imageData),
  );
  session.compaction = compaction;
  clearReadCache(session);
  session.contextTokens = afterTokens;
  const compactionBanner: Message = {
    id: randomUUID(),
    role: "assistant",
    content: formatCompactionBanner(beforeTokens, afterTokens, coveredMessageCount),
    createdAt: now,
    status: "complete",
    kind: "compact-banner",
    compactSummary: summary,
  };
  await store.appendMessages(session, [compactionBanner]);
}

interface CompactionRun {
  controller: AbortController;
  progress: { generatedCharacters: number };
  registeredActive: boolean;
  completion: Promise<{ compacted: boolean; error?: string }>; // never rejects
}
const compactionRuns = new Map<string, CompactionRun>();

/** Runs /compact server-side, decoupled from any client connection. */
function startSessionCompaction(
  session: Session,
  emit: (event: string, data: unknown) => void = (event, data) => broadcastSessionEvent(session.id, event, data),
  registerActive = true,
): CompactionRun {
  const existing = compactionRuns.get(session.id);
  if (existing) return existing;
  const controller = new AbortController();
  const run: CompactionRun = {
    controller,
    progress: { generatedCharacters: 0 },
    registeredActive: registerActive,
    completion: Promise.resolve({ compacted: false }),
  };
  // Register before notifying so a snapshot taken concurrently always sees the run.
  compactionRuns.set(session.id, run);
  if (run.registeredActive) activeSessions.register(session.id, session.parentSessionId, controller, session);
  emit("compaction_start", {});
  run.completion = (async () => {
    try {
      await compactSession(session, controller.signal, (generatedCharacters) => {
        run.progress.generatedCharacters = generatedCharacters;
        emit("compaction_progress", { generatedCharacters });
      });
      emit("compaction_complete", pagedSessionPayload(session));
      return { compacted: true };
    } catch (error) {
      const error_ = errorMessage(error);
      emit("compaction_error", { error: error_ });
      return { compacted: false, error: error_ };
    } finally {
      if (compactionRuns.get(session.id) === run) compactionRuns.delete(session.id);
      if (run.registeredActive) activeSessions.unregister(session.id, controller);
    }
  })();
  return run;
}

async function executeCommand(request: IncomingMessage, response: ServerResponse, sessionId: string): Promise<void> {
  const body = await readJson(request);
  const rawCommand = typeof body.command === "string" ? body.command.trim() : "";
  const firstWhitespace = rawCommand.search(/\s/);
  const command = (firstWhitespace === -1 ? rawCommand : rawCommand.slice(0, firstWhitespace)).toLowerCase();
  const argument = firstWhitespace === -1 ? "" : rawCommand.slice(firstWhitespace).trim();
  const runsDuringResponse = builtInCommand(rawCommand)?.runsDuringResponse === true;
  const joiningCompaction = command === "/compact" && compactionRuns.has(sessionId);
  if (activeSessions.has(sessionId) && !runsDuringResponse && !joiningCompaction) {
    return json(response, 409, { error: "Wait for the current response to finish" });
  }
  const session = activeSessions.session(sessionId) ?? await store.get(sessionId);
  if (!session) { json(response, 404, { error: "Session not found" }); return; }
  if (session.parentSessionId) { json(response, 403, { error: "Agent sub-sessions are read-only" }); return; }

  if (command === "/add-dir") {
    if (!argument) { json(response, 400, { error: "Usage: /add-dir <directory>" }); return; }
    try {
      const directory = await resolveAddedDirectory(argument);
      const firstAddDir = session.addDirInitialized !== true && (session.directories?.length ?? 0) === 0;
      if (directory !== workspaceRoot && !(session.directories ?? []).includes(directory)) {
        (session.directories ??= []).push(directory);
      }
      session.addDirInitialized = true;
      if (firstAddDir) session.cwd = directory;
      await store.saveMeta(session);
      return json(response, 200, { command: "add-dir", directory, cwdChanged: firstAddDir, ...pagedSessionPayload(session) });
    } catch (error) {
      return json(response, 400, { error: `Could not add directory: ${errorMessage(error)}` });
    }
  }

  if (command === "/remove-dir") {
    if (!argument) { json(response, 400, { error: "Usage: /remove-dir <directory>" }); return; }
    const directory = await resolveRemovedDirectory(argument);
    const directories = session.directories ?? [];
    const index = directories.indexOf(directory);
    if (index === -1) {
      return json(response, 400, { error: `Directory is not an /add-dir root: ${directory}` });
    }
    directories.splice(index, 1);
    if (directories.length === 0) delete session.directories;
    await store.saveMeta(session);
    return json(response, 200, { command: "remove-dir", directory, ...pagedSessionPayload(session) });
  }

  if (command === "/cwd") {
    const currentDirectory = sessionWorkingDirectory(session);
    if (!argument) { json(response, 200, { command: "cwd", directory: currentDirectory, ...pagedSessionPayload(session) }); return; }
    try {
      const expanded = expandHomePath(argument);
      const directory = await realpath(resolve(currentDirectory, expanded));
      if (!(await stat(directory)).isDirectory()) { json(response, 400, { error: `Not a directory: ${directory}` }); return; }
      session.cwd = directory;
      await store.saveMeta(session);
      return json(response, 200, { command: "cwd", directory, ...pagedSessionPayload(session) });
    } catch (error) {
      return json(response, 400, { error: `Could not change directory: ${errorMessage(error)}` });
    }
  }

  if (command === "/goal") {
    if (argument.toLowerCase() === "clear") {
      delete session.goal;
      delete session.goalSetAt;
      await store.saveMeta(session);
      return json(response, 200, { command: "goal", ...pagedSessionPayload(session) });
    }
    if (!argument) { json(response, 400, { error: "Usage: /goal <text> or /goal clear" }); return; }
    if (argument.length > MAX_GOAL_LENGTH) {
      return json(response, 400, { error: `Goals are limited to ${MAX_GOAL_LENGTH.toLocaleString()} characters` });
    }
    session.goal = argument;
    session.goalSetAt = new Date().toISOString();
    await store.saveMeta(session);
    // An idle set starts a turn from the reminder; a live set is read by the
    // active run's next natural stop, so no start message is returned.
    const idle = !activeSessions.has(sessionId);
    return json(response, 200, {
      command: "goal",
      ...(idle ? { message: formatGoalReminder(argument) } : {}),
      ...pagedSessionPayload(session),
    });
  }

  if (command === "/name") {
    await stopAutomaticSessionName(sessionId);
    if (argument) {
      const title = argument.replace(/\s+/g, " ").trim();
      if (title.length > 80) { json(response, 400, { error: "Session names must be 80 characters or fewer" }); return; }
      return json(response, 200, { command: "name", ...pagedSessionPayload(await store.rename(session, title)) });
    }

    const controller = new AbortController();
    request.once("aborted", () => controller.abort());
    activeSessions.register(sessionId, undefined, controller, session);
    try {
      const title = await generateSessionTitle(providerForSession(session), session.messages, controller.signal, session.compaction);
      return json(response, 200, { command: "name", ...pagedSessionPayload(await store.rename(session, title)) });
    } catch (error) {
      return json(response, 502, { error: errorMessage(error) });
    } finally {
      activeSessions.unregister(sessionId, controller);
    }
  }

  if (command === "/plugin") {
    const parsed = parsePluginCommand(argument);
    if (parsed.kind === "error") { json(response, 400, { error: parsed.message }); return; }
    let body: string;
    try {
      body = await runPluginCommand(parsed, session.cwd ?? workspaceRoot);
    } catch (error) {
      return json(response, 400, { error: errorMessage(error) });
    }
    await appendCommandTranscript(session, rawCommand, body);
    return json(response, 200, { command: "plugin", ...pagedSessionPayload(session) });
  }

  if (command === "/compact" && argument) {
    const setting = argument.toLowerCase();
    if (setting !== "on" && setting !== "off") {
      return json(response, 400, { error: "Usage: /compact [on|off]" });
    }
    session.autoCompactDisabled = setting === "off";
    await store.saveMeta(session);
    return json(response, 200, { command: "compact", ...pagedSessionPayload(session) });
  }

  if (argument) { json(response, 400, { error: `${command} does not accept arguments` }); return; }

  if (command === "/tasks" || command === "/bashes") {
    return json(response, 200, { command: "tasks", tasks: backgroundTasks.list(sessionId), ...pagedSessionPayload(session) });
  }

  if (command === "/clear") {
    return json(response, 200, { command: "clear", ...pagedSessionPayload(await store.clear(session)) });
  }
  if (command === "/compact") {
    const existing = compactionRuns.get(sessionId);
    if (!existing && !compactionTarget(session)) {
      return json(response, 400, { error: session.compaction ? "No new conversation to compact" : "No conversation to compact" });
    }
    const result = existing
      ? await existing.completion // join (e.g. client re-dispatch, second window)
      : await startSessionCompaction(session).completion;
    // Standalone command compaction has no message stream to publish a terminal
    // event, so close observers with the final snapshot here. A joined run owns
    // its own terminal event and must not be ended by this request.
    if (!existing) {
      const completed = await store.get(sessionId) ?? session;
      broadcastSessionEvent(sessionId, "done", pagedSessionPayload(completed));
    }
    if (!result.compacted) { json(response, 502, { error: result.error }); return; }
    return json(response, 200, { command: "compact", ...pagedSessionPayload(await store.get(sessionId) ?? session) });
  }
  if (command === "/fork") {
    const now = new Date().toISOString();
    const forkBanner: Message = {
      id: randomUUID(),
      role: "assistant",
      content: `Forked from session: ${session.id}`,
      createdAt: now,
      status: "complete",
      kind: "fork-banner",
      sourceSessionId: session.id,
    };
    const fork = await store.createFork(session, forkBanner);
    const sourceBanner: Message = {
      id: randomUUID(),
      role: "assistant",
      content: `Forked to session: ${fork.id}`,
      createdAt: now,
      status: "complete",
      kind: "fork-banner",
      forkedSessionId: fork.id,
    };
    await store.appendMessages(session, [sourceBanner]);
    return json(response, 201, { command: "fork", ...pagedSessionPayload(fork), previousSessionId: session.id });
  }
  if (command === "/usage") {
    const chatMessages = session.messages.filter(isModelMessage);
    const activeHistory = buildProviderHistory(
      session.messages, undefined, session.compaction, undefined, await providerImages(session),
    );
    const assistantMessages = chatMessages.filter((message) => message.role === "assistant" && message.status === "complete");
    const latestUsage = assistantMessages.slice().reverse().find((message) => message.usage)?.usage;
    const sessionUsage = aggregateSessionTokenUsage(chatMessages);
    const currentTokens = sessionContextTokens(session);
    const now = new Date().toISOString();
    const userMessage: Message = {
      id: randomUUID(), role: "user", content: command, createdAt: now, status: "complete", kind: "command",
    };
    const assistantMessage: Message = {
      id: randomUUID(),
      role: "assistant",
      content: [
        `**Usage · ${session.id}**`,
        "",
        `- Model: \`${providerForSession(session).model}\``,
        `- Active context: **${currentTokens.toLocaleString()} tokens** (latest input + output)`,
        `- Latest input / output / total: **${(latestUsage?.input ?? 0).toLocaleString()} / ${(latestUsage?.output ?? 0).toLocaleString()} / ${(latestUsage ? latestUsage.total ?? latestUsage.input + latestUsage.output : 0).toLocaleString()}**`,
        `- Session input: **${sessionUsage.input.toLocaleString()} tokens**`,
        `- Session output: **${sessionUsage.output.toLocaleString()} tokens**`,
        `- Session cache read (hit): **${sessionUsage.cacheRead.toLocaleString()} tokens**`,
        `- Session cache miss (input − cache read): **${sessionUsage.cacheMiss.toLocaleString()} tokens**`,
        `- Model messages: **${chatMessages.length}**`,
        `- Active provider messages: **${activeHistory.length}**${session.compaction ? ` (summary + messages after compaction)` : ""}`,
        ...(session.compaction ? [`- Compacted messages: **${session.compaction.coveredMessageCount}**`] : []),
      ].join("\n"),
      createdAt: now,
      status: "complete",
      kind: "command",
    };
    await store.appendMessages(session, [userMessage, assistantMessage]);
    return json(response, 200, { command: "usage", ...pagedSessionPayload(session) });
  }
  return json(response, 400, { error: `Unknown command: ${command || "(empty)"}` });
}

/** `sessionRoot` anchors `--project`: the session's own directory, not the server's. */
async function runPluginCommand(
  parsed: Exclude<ReturnType<typeof parsePluginCommand>, { kind: "error" }>,
  sessionRoot: string,
): Promise<string> {
  if (parsed.kind === "overview") return renderPluginOverview(await loadMarketplaceRegistry());
  if (parsed.kind === "marketplace-list") return renderMarketplaceList(await loadMarketplaceRegistry());
  if (parsed.kind === "marketplace-add") {
    const added = await addMarketplace({ spec: parsed.spec, ...(parsed.alias ? { alias: parsed.alias } : {}) });
    return [
      `Added marketplace **${added.name}** with ${added.manifest.plugins.length} published plugin(s).`,
      "",
      renderPluginList(await listMarketplacePlugins({ marketplace: added.name })),
    ].join("\n");
  }
  if (parsed.kind === "marketplace-remove") {
    await removeMarketplace(parsed.name);
    return `Removed marketplace **${parsed.name}**. Installed plugins from it are untouched.`;
  }
  if (parsed.kind === "marketplace-update") {
    return renderMarketplaceUpdate(await updateMarketplaces(parsed.name));
  }
  if (parsed.kind === "update-check") {
    return renderPluginUpdateReport(await checkPluginUpdates());
  }
  if (parsed.kind === "update") {
    const target = {
      name: parsed.name,
      scope: parsed.scope,
      ...(parsed.marketplace ? { marketplace: parsed.marketplace } : {}),
      ...(parsed.scope === "project" ? { projectRoot: sessionRoot } : {}),
    };
    // An update runs whatever the new commit brings, so it is confirmed like an install.
    if (!parsed.confirmed) return renderPluginUpdatePlan(await planPluginUpdate(target));
    return renderPluginUpdated(await updatePlugin(target));
  }
  if (parsed.kind === "installed") {
    return renderInstalledPlugins(
      await loadInstalledPlugins(),
      await sessionEnabledPlugins(sessionRoot, settings?.enabled_plugins),
    );
  }
  if (parsed.kind === "toggle") {
    const key = await installedPluginKey({
      name: parsed.name,
      scope: parsed.scope,
      ...(parsed.marketplace ? { marketplace: parsed.marketplace } : {}),
      ...(parsed.scope === "project" ? { projectRoot: sessionRoot } : {}),
    });
    const path = await writeEnabledPlugin({
      key,
      enabled: parsed.enabled,
      scope: parsed.scope,
      ...(parsed.scope === "project" ? { projectRoot: sessionRoot } : {}),
    });
    // The write lands on disk; the loaded settings carry the same state so the
    // toggle applies without waiting for a settings reload.
    if (parsed.scope === "user" && settings) {
      settings.enabled_plugins = { ...settings.enabled_plugins, [key]: parsed.enabled };
    }
    return [
      `${parsed.enabled ? "Enabled" : "Disabled"} **${key}** at ${parsed.scope} scope in \`${path}\`.`,
      "",
      "Skills are rediscovered on every message, so this takes effect immediately.",
    ].join("\n");
  }
  if (parsed.kind === "install") {
    const target = {
      name: parsed.name,
      scope: parsed.scope,
      ...(parsed.marketplace ? { marketplace: parsed.marketplace } : {}),
      ...(parsed.scope === "project" ? { projectRoot: sessionRoot } : {}),
    };
    // Installing a plugin runs third-party code, so the plan is shown and
    // confirmed before anything is fetched.
    if (!parsed.confirmed) return renderPluginInstallPlan(await planPluginInstall(target));
    return renderPluginInstalled(await installPlugin(target));
  }
  if (parsed.kind === "uninstall") {
    const removed = await uninstallPlugin({
      name: parsed.name,
      scope: parsed.scope,
      ...(parsed.marketplace ? { marketplace: parsed.marketplace } : {}),
      ...(parsed.scope === "project" ? { projectRoot: sessionRoot } : {}),
    });
    return `Uninstalled **${pluginKey(removed.name, removed.marketplace)}** \`${removed.version}\` from ${removed.scope} scope.`;
  }
  return renderPluginList(await listMarketplacePlugins(parsed.marketplace ? { marketplace: parsed.marketplace } : {}));
}

/** Records a command and its rendered output as a pair of transcript messages. */
async function appendCommandTranscript(session: Session, command: string, body: string): Promise<void> {
  const now = new Date().toISOString();
  const userMessage: Message = {
    id: randomUUID(), role: "user", content: command, createdAt: now, status: "complete", kind: "command",
  };
  const assistantMessage: Message = {
    id: randomUUID(), role: "assistant", content: body, createdAt: now, status: "complete", kind: "command",
  };
  await store.appendMessages(session, [userMessage, assistantMessage]);
}

function expandHomePath(path: string): string {
  return path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

async function resolveAddedDirectory(path: string): Promise<string> {
  const directory = await realpath(resolve(workspaceRoot, expandHomePath(path)));
  if (!(await stat(directory)).isDirectory()) throw new Error(`Not a directory: ${directory}`);
  return directory;
}

/** Matches a /remove-dir argument against the session's added roots, which may no longer exist. */
async function resolveRemovedDirectory(path: string): Promise<string> {
  const resolved = resolve(workspaceRoot, expandHomePath(path));
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}

async function readJson(request: IncomingMessage, maxBytes = 1_000_000): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new Error("Request body too large");
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

function exitWithMessage(message: string): never {
  const indented = message.split("\n").map((line) => `  ${line}`).join("\n");
  logServerError(`\n${indented}\n`);
  process.exit(1);
}

async function reloadSettingsFromDisk(): Promise<void> {
  try {
    const nextSettings = await loadSettings();
    try {
      const nextCatalog = await loadProviderCatalog(nextSettings);
      validateAgentModels(nextCatalog, nextSettings.agents);
      activateConfiguration(nextSettings, nextCatalog);
    } catch (error) {
      deactivateConfiguration(nextSettings, error);
    }
  } catch (error) {
    settings = undefined;
    providerCatalog = undefined;
    provider = undefined;
    agentDefinitions = [];
    claudeCodeTools = createClaudeCodeTools(agentDefinitions);
    configurationError = configurationErrorMessage(error);
    logServerError(`amber: ${configurationError}`);
  }
}

function activateConfiguration(nextSettings: AmberSettings, nextCatalog: ProviderCatalog): void {
  settings = nextSettings;
  providerCatalog = nextCatalog;
  providerCatalogLoadedAt = Date.now();
  provider = nextCatalog.provider(undefined);
  agentDefinitions = nextSettings.agents;
  claudeCodeTools = createClaudeCodeTools(agentDefinitions);
  configurationError = undefined;
  const failures = nextCatalog.discoveryFailures.join("; ");
  if (failures && failures !== loggedDiscoveryFailures) {
    loggedDiscoveryFailures = failures;
    logServerError(`amber: model discovery failed, using configured models only: ${failures}`);
  }
}

function deactivateConfiguration(nextSettings: AmberSettings, error: unknown): void {
  settings = nextSettings;
  providerCatalog = undefined;
  provider = undefined;
  agentDefinitions = nextSettings.agents;
  claudeCodeTools = createClaudeCodeTools(agentDefinitions);
  configurationError = configurationErrorMessage(error);
  logServerError(`amber: ${configurationError}`);
}

function loadProviderCatalog(candidate: AmberSettings): Promise<ProviderCatalog> {
  return ProviderCatalog.load(candidate, fetch, {
    openAICodexAuth: (signal) => openAICodexAuth.resolveAuth(signal),
  });
}

const MODEL_CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
/** Discovery that failed (network down at boot, firewall, provider outage) leaves only the configured defaults; it retries far sooner than the TTL. */
const FAILED_DISCOVERY_TTL_MS = 30 * 1000;
let modelCatalogRefresh: Promise<void> | undefined;

/** Re-discovers models when the in-memory catalog is stale, keeping the current catalog on failure. */
async function refreshStaleModelCatalog(): Promise<void> {
  const catalogSettings = settings;
  if (!catalogSettings || !providerCatalog) return;
  const ttl = providerCatalog.discoveryFailures.length > 0 ? FAILED_DISCOVERY_TTL_MS : MODEL_CATALOG_TTL_MS;
  if (Date.now() - providerCatalogLoadedAt < ttl) return;
  if (!modelCatalogRefresh) {
    modelCatalogRefresh = (async () => {
      try {
        const nextCatalog = await loadProviderCatalog(catalogSettings);
        validateAgentModels(nextCatalog, catalogSettings.agents);
        // Settings may have been re-saved while discovery was in flight; do not revert them.
        if (settings === catalogSettings) activateConfiguration(catalogSettings, nextCatalog);
      } catch (error) {
        logServerError(`Model catalog refresh failed: ${errorMessage(error)}`);
      } finally {
        modelCatalogRefresh = undefined;
      }
    })();
  }
  await modelCatalogRefresh;
}

function validateAgentModels(catalog: ProviderCatalog, definitions: AgentDefinition[]): void {
  for (const definition of definitions) {
    if (definition.model && !catalog.has(definition.model)) {
      throw new Error(`Agent type '${definition.type}' references unknown model '${definition.model}'`);
    }
  }
}

async function activateCompletedLogin(loginId: string, status: { status: string }): Promise<void> {
  if (status.status !== "complete") return;
  let activation = loginCatalogActivations.get(loginId);
  if (!activation) {
    activation = (async () => {
      try {
        if (!settings) throw new Error("Save valid settings before connecting OpenAI Codex");
        const nextCatalog = await loadProviderCatalog(settings);
        validateAgentModels(nextCatalog, settings.agents);
        activateConfiguration(settings, nextCatalog);
      } catch (error) {
        // The login itself succeeded; a failed model re-discovery must not
        // report it as failed. Keep the previous catalog and its fallback models.
        logServerError(`Model catalog refresh after login failed: ${errorMessage(error)}`);
      }
    })();
    loginCatalogActivations.set(loginId, activation);
  }
  await activation;
}

function activeProviderCatalog(): ProviderCatalog {
  if (providerCatalog) return providerCatalog;
  throw new Error(configurationError ?? "Save valid provider settings before using Amber");
}

function configurationRequired(response: ServerResponse): void {
  json(response, 503, { error: configurationError ?? "Save valid provider settings before using Amber" });
}

async function configPayload(): Promise<object> {
  const defaultProvider = settings?.default_provider ?? Object.keys(settings?.providers ?? {})[0];
  const authenticationRequired = Boolean(
    defaultProvider
    && settings?.providers[defaultProvider]?.auth === "openai-codex"
    && !(await openAICodexAuth.configured()),
  );
  return {
    configured: Boolean(providerCatalog && provider),
    authenticationRequired,
    ...(configurationError ? { configurationError } : {}),
    provider: provider?.name ?? "",
    model: provider?.model ?? "",
    defaultModel: providerCatalog?.defaultModel ?? "",
    models: providerCatalog?.models ?? [],
    mode: "live",
    homeDirectory: homedir(),
    workspaceRoot,
    authActionToken,
    theme: settings?.theme ?? "light+",
  };
}

function configurationErrorMessage(error: unknown): string {
  const detail = errorMessage(error);
  const prefix = `${settingsPath}: `;
  return detail.startsWith(prefix) ? detail.slice(prefix.length) : detail;
}

/** The settings modal's view of plugins: user-scope installs and their enable state. */
async function pluginSettingsPayload(): Promise<{
  plugins: ReturnType<typeof userPluginStates>;
  projectScoped: string[];
  enabled_plugins: Record<string, boolean>;
}> {
  const registry = await loadInstalledPlugins();
  return {
    plugins: userPluginStates(registry, settings?.enabled_plugins),
    projectScoped: projectPluginKeys(registry),
    enabled_plugins: { ...settings?.enabled_plugins },
  };
}

function authorizeLocalSettingsAccess(request: IncomingMessage, response: ServerResponse): boolean {
  if (isLoopbackWebRequest(request)) return true;
  json(response, 403, { error: "Settings can only be viewed from Amber's local interface" });
  return false;
}

function authorizeSettingsMutation(request: IncomingMessage, response: ServerResponse): boolean {
  if (!authorizeLocalSettingsAccess(request, response)) return false;
  if (request.headers["x-amber-auth-action-token"] === authActionToken) return true;
  json(response, 403, { error: "Invalid settings action token" });
  return false;
}

function authorizeAuthMutation(request: IncomingMessage, response: ServerResponse): boolean {
  if (!isLoopbackWebRequest(request)) {
    json(response, 403, { error: "Provider authentication can only be changed from Amber's local interface" });
    return false;
  }
  if (request.headers["x-amber-auth-action-token"] === authActionToken) return true;
  json(response, 403, { error: "Invalid auth action token" });
  return false;
}

function isLoopbackWebRequest(request: IncomingMessage): boolean {
  try {
    const hostHeader = request.headers.host;
    if (!hostHeader || !isLoopbackHostname(new URL(`http://${hostHeader}`).hostname)) return false;
    const origin = request.headers.origin;
    if (!origin) return true;
    const parsed = new URL(origin);
    return parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname) && parsed.port === String(port);
  } catch {
    return false;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

function sendEvent(response: ServerResponse, event: string, data: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function emitSessionEvent(sessionId: string, response: ServerResponse, event: string, data: unknown): void {
  sendEvent(response, event, data);
  broadcastSessionEvent(sessionId, event, data);
}

function broadcastSessionEvent(sessionId: string, event: string, data: unknown): void {
  const subscribers = sessionEventSubscribers.get(sessionId);
  if (!subscribers) return;
  for (const subscriber of subscribers) sendEvent(subscriber, event, data);
  // Subscribers stay attached across runs: a server-initiated wake run can
  // start at any time, and idle clients keep watching for it.
}

async function observeSessionEvents(
  request: IncomingMessage,
  response: ServerResponse,
  sessionId: string,
): Promise<void> {
  const session = activeSessions.session(sessionId) ?? await store.get(sessionId);
  if (!session) { json(response, 404, { error: "Session not found" }); return; }

  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  sendEvent(response, "snapshot", await sessionSnapshot(session));
  const subscribers = sessionEventSubscribers.get(sessionId) ?? new Set<ServerResponse>();
  subscribers.add(response);
  sessionEventSubscribers.set(sessionId, subscribers);
  const heartbeat = setInterval(() => {
    if (!response.destroyed && !response.writableEnded) response.write(": keep-alive\n\n");
  }, 15_000);
  const cleanup = () => {
    clearInterval(heartbeat);
    subscribers.delete(response);
    if (subscribers.size === 0 && sessionEventSubscribers.get(sessionId) === subscribers) {
      sessionEventSubscribers.delete(sessionId);
    }
  };
  request.once("aborted", cleanup);
  response.once("close", cleanup);
}

function pagedSessionPayload(session: Session): { session: Session; hasMore: boolean } {
  const page = paginateSession(session);
  return { session: page.session, hasMore: page.hasMore };
}

async function sessionSnapshot(session: Session): Promise<Record<string, unknown>> {
  const question = askUserQuestions.pending(session.id);
  const pendingPlan = planModeApprovals.pending(session.id);
  let planModeRequest: Record<string, unknown> | undefined;
  if (pendingPlan?.kind === "enter") {
    planModeRequest = pendingPlan;
  } else if (pendingPlan?.kind === "exit" && session.planMode) {
    const toolCall = session.messages
      .flatMap((message) => message.toolCalls ?? [])
      .find((call) => call.id === pendingPlan.toolUseId);
    parseExitPlanModeInput(toolCall?.input ?? {});
    planModeRequest = {
      ...pendingPlan,
      plan: await readPlanSnapshot(session.planMode.planFilePath),
      planFilePath: session.planMode.planFilePath,
    };
  }
  const compaction = compactionRuns.get(session.id);
  const page = paginateSession(session);
  return {
    session: page.session,
    hasMore: page.hasMore,
    active: activeSessions.has(session.id),
    ...(compaction ? { compaction: compaction.progress } : {}),
    ...(question ? { questionRequest: question } : {}),
    ...(planModeRequest ? { planModeRequest } : {}),
  };
}

async function serveFile(
  response: ServerResponse,
  path: string,
  contentType: string,
  cacheControl = "public, max-age=3600",
  transform?: (content: string) => string,
): Promise<void> {
  let content: Buffer | string = await readFile(path);
  if (transform) content = transform(content.toString("utf8"));
  response.writeHead(200, {
    "content-type": contentType,
    "cache-control": cacheControl,
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:",
  });
  response.end(content);
}

async function resolveBuildVersion(): Promise<string> {
  const override = process.env.AMBER_VERSION?.trim();
  if (override) return override;
  try {
    const stored = (await readFile(join(projectRoot, "dist", "build-version.txt"), "utf8")).trim();
    if (stored) return stored;
  } catch {
    // No recorded build version (e.g. compiled directly with tsc).
  }
  return "dev";
}

/** Prefix of every synthetic "the response did not finish" message content. */
const RESPONSE_INTERRUPTED_TEXT = "Response interrupted";
/** Interruption reason recorded when the user stops an agent sub-session. */
const MANUAL_AGENT_STOP_TEXT = "User manually stopped the agent";

function interruptionText(reason: string | undefined): string {
  return `${RESPONSE_INTERRUPTED_TEXT}${reason ? `: ${reason}` : ""}.`;
}

function isManualAgentStop(error: unknown): boolean {
  return errorMessage(error).startsWith(`${RESPONSE_INTERRUPTED_TEXT}: ${MANUAL_AGENT_STOP_TEXT}`);
}

/** The provider failure behind an interrupted response, if it was not an abort. */
function failureReason(error: unknown): string | undefined {
  return error instanceof Error && error.name === "AbortError" ? undefined : errorMessage(error);
}

/**
 * Maps a provider stop reason to a user-facing reason the response was cut
 * short. Unmapped reasons are normal completions (end_turn, tool_use) and must
 * not leak into message content.
 */
function interruptionStopReason(stopReason: string | undefined): string | undefined {
  switch (stopReason) {
    case "max_tokens":
    case "length":
    case "max_output_tokens":
      return "Ran out of tokens";
    case "content_filter":
      return "Blocked by content filter";
    default:
      return undefined;
  }
}

function throwIfSessionAborted(signal: AbortSignal): void {
  throwIfAborted(signal, "Session aborted");
}
