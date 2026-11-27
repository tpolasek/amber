export type MessageRole = "user" | "assistant";
export type MessageStatus = "streaming" | "complete" | "error";
export type ProviderProtocol = "anthropic" | "openai";
export type ThinkingLevel = "none" | "low" | "medium" | "high" | "xhigh" | "max";

export type ImageMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

/** Base64-encoded image bytes (no data: URL prefix). */
export interface InlineImage {
  mediaType: ImageMediaType;
  data: string;
}

/** Image bytes kept under the session's image directory; `ref` is the file name. */
export interface StoredImage {
  mediaType: ImageMediaType;
  ref: string;
}

/** Messages written before images were stored on disk still carry inline base64. */
export type MessageImage = InlineImage | StoredImage;

export interface ImageSource {
  type: "base64";
  media_type: ImageMediaType;
  data: string;
}

export type ProviderImageBlock = { type: "image"; source: ImageSource; cache_control?: ProviderCacheControl };

export interface TokenUsage {
  input: number;
  output: number;
  total?: number;
  cached?: number;
}

export interface CacheUsage {
  input: number;
  cached: number;
  requests: number;
}

export interface SessionTokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheMiss: number;
}

export type ToolStatus = "queued" | "running" | "complete" | "error" | "timed_out";

export interface ToolStatusDisplay {
  text: string;
  appendElapsed?: boolean;
}

export interface ToolReadRange {
  startLine: number;
  endLine: number;
  totalLines: number;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  status: ToolStatus;
  output: string;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  exitCode?: number | null;
  workingDirectory?: string;
  timeoutMs?: number;
  filePath?: string;
  readRange?: ToolReadRange;
  statusDisplay?: ToolStatusDisplay;
  agentSessionId?: string;
  agentType?: string;
  agentModel?: string;
  agentThinkingLevel?: ThinkingLevel;
  agentNotificationDeliveredAt?: string;
  backgroundTaskId?: string;
  taskNotificationDeliveredAt?: string;
  skillModel?: string;
  skillEffort?: string;
}

export interface Message {
  id: string;
  role: MessageRole;
  content: string;
  thinking?: string;
  thinkingSignature?: string;
  thinkingProvider?: ProviderProtocol;
  createdAt: string;
  status: MessageStatus;
  kind?: "chat" | "command" | "fork-banner" | "agent-banner" | "plan-banner" | "compact-banner" | "tool-result" | "skill" | "skill-catalog" | "agent-notification";
  sourceSessionId?: string;
  forkedSessionId?: string;
  usage?: TokenUsage;
  toolCalls?: ToolCall[];
  toolUseId?: string;
  toolError?: boolean;
  contentBlocks?: Array<{ type: "text"; text: string }>;
  /** User-attached images, and images returned by image Reads (tool-result messages). */
  images?: MessageImage[];
  /** Skill name for hidden `kind: "skill"` messages. */
  skillName?: string;
  /** Summary a `kind: "compact-banner"` message recorded, shown in its disclosure. */
  compactSummary?: string;
}

export interface SessionCompaction {
  summary: string;
  throughMessageId: string;
  createdAt: string;
  coveredMessageCount: number;
}

export interface Session {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: Message[];
  model?: string;
  /** Per-session reasoning effort override; undefined uses the model default. */
  thinkingLevel?: ThinkingLevel;
  compaction?: SessionCompaction;
  directories?: string[];
  cwd?: string;
  addDirInitialized?: boolean;
  fileReadState?: Record<string, FileReadState>;
  parentSessionId?: string;
  agentType?: string;
  agentDescription?: string;
  agentStatus?: "running" | "complete" | "error" | "stopped";
  planningTasks?: import("./planning-task-tools.js").PlanningTask[];
  planningTaskHighWaterMark?: number;
  planningTaskArchiveHighWaterMark?: number;
  contextTokens?: number;
  cacheUsage?: CacheUsage;
  recentCacheUsage?: CacheUsage;
  cacheUsageResetThroughMessageId?: string;
  planMode?: SessionPlanMode;
  /** Chat mode active: minimal system prompt and Bash as the only tool. */
  chatMode?: boolean;
  /** Nested project directories with their own skills, discovered from touched files. */
  skillRoots?: string[];
  /** Project paths touched this session, activating `paths:`-gated skills. */
  skillTouchedPaths?: string[];
  /** Exact transformed content of each invoked skill, preserved across compaction. */
  invokedSkills?: SessionInvokedSkill[];
  /** AGENTS.md snapshots captured once when the session started. */
  instructions?: SessionInstructions;
  /** Active session goal; repeated at every natural stop until GoalComplete or /goal clear. */
  goal?: string;
  /** When the current goal was set; drives the client GOAL(Xm) indicator. */
  goalSetAt?: string;
  /** Set by /compact off; suppresses auto-compaction. Manual /compact still works. */
  autoCompactDisabled?: boolean;
}

export interface SessionInstructions {
  /** Snapshot of ~/.amber/AGENTS.md. */
  user?: string;
  /** Snapshot of the nearest project AGENTS.md from the session directory. */
  project?: string;
}

export interface SessionInvokedSkill {
  name: string;
  path: string;
  content: string;
  invokedAt: string;
}

export interface SessionPlanMode {
  active: boolean;
  planFilePath: string;
}

export interface FileReadState {
  mtimeMs: number;
  size: number;
  hash: string;
  full: boolean;
  totalLines?: number;
  ranges?: FileReadRange[];
  hasRead?: boolean;
}

export interface FileReadRange {
  startLine: number;
  endLine: number;
}

export interface SessionSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  preview: string;
  /** First matching excerpt when the session matched only in its contents. */
  match?: string;
}

export interface AgentSessionSummary {
  id: string;
  description: string;
  status: NonNullable<Session["agentStatus"]>;
}

export interface ProviderCacheControl {
  type: "ephemeral";
  scope?: "global";
}

export type ProviderContentBlock =
  | { type: "thinking"; thinking: string; signature: string; provider?: ProviderProtocol }
  | { type: "text"; text: string; cache_control?: ProviderCacheControl }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string | Array<{ type: "text"; text: string } | ProviderImageBlock>; is_error?: boolean; cache_control?: ProviderCacheControl }
  | ProviderImageBlock;

export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

export interface StreamOptions {
  tools?: ToolDefinition[];
  /** Null explicitly omits a system prompt; undefined uses the provider default. */
  system?: string | ProviderSystemBlock[] | null;
  temperature?: number;
  thinking?: boolean;
  /** Turn-level reasoning-effort override; falls back to the provider default. */
  thinkingLevel?: ThinkingLevel;
}

export interface ProviderSystemBlock {
  type: "text";
  text: string;
  cache_control?: ProviderCacheControl;
}

export interface ProviderMessage {
  role: MessageRole;
  content: string | ProviderContentBlock[];
}

export type StreamEvent =
  | { type: "delta"; text: string }
  | { type: "thinking_delta"; thinking: string }
  | { type: "thinking_signature_delta"; signature: string }
  | { type: "tool_use_start"; index: number; id: string; name: string }
  | { type: "tool_input_delta"; index: number; partialJson: string }
  | { type: "usage"; usage: Partial<TokenUsage> }
  | { type: "done"; stopReason?: string };

export interface LlmProvider {
  readonly name: string;
  readonly model: string;
  readonly protocol: ProviderProtocol;
  readonly mode: "live";
  stream(messages: ProviderMessage[], signal: AbortSignal, options?: StreamOptions): AsyncGenerator<StreamEvent>;
}
