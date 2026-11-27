import { createReadStream } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { appendFile, copyFile, link, mkdir, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createHash, randomInt, randomUUID } from "node:crypto";
import type { AgentSessionSummary, InlineImage, Message, Session, SessionSummary, StoredImage } from "./types.js";
import { BASIC_ENGLISH_2000 } from "./basic-english-2000.js";
import { isStoredImage } from "./message-images.js";

const SESSION_ID = /^(?:[a-f0-9-]{36}|[a-z]+(?:\.[a-z]+){2})(?:\.[2-9]\d*)?(?:\.[a-z0-9]{8})*$/;
/** Stored image file names: the content hash plus an extension naming its media type. */
const IMAGE_REF = /^[a-f0-9]{64}\.(?:png|jpg|gif|webp)$/;
const IMAGE_EXTENSION: Record<InlineImage["mediaType"], string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
};
const SHORT_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const SESSION_WORDS = [...new Set(
  BASIC_ENGLISH_2000
    .map((word) => word.toLowerCase().replace(/[^a-z]/g, ""))
    .filter(Boolean),
)];

// Session storage is split per session: a small `<id>.meta.json` document with
// everything except messages (plus denormalized messageCount/preview so the
// session list never loads message logs), and an append-only `<id>.log.jsonl`
// of message operations. Appending one operation replaces rewriting the whole
// document, and replaying the log replaces re-parsing it after the first load.
const META_SUFFIX = ".meta.json";
const LOG_SUFFIX = ".log.jsonl";

/** Sessions kept fully materialized in memory; the least recently used is evicted. */
const CACHE_LIMIT_DEFAULT = 10;
/** Message characters the cache may hold before the least recently used session goes. */
const CACHE_CHAR_BUDGET_DEFAULT = 128 * 1024 * 1024;
/** Update lines a log must carry before their bulk alone justifies a rewrite. */
const UPDATE_REWRITE_FLOOR_CHARS = 4 * 1024 * 1024;

/** Logs scanned in parallel during a content search. */
const SEARCH_CONCURRENCY = 4;
const execFileAsync = promisify(execFile);
/** Characters of context kept on each side of a content match. */
const SEARCH_EXCERPT_RADIUS = 60;
const SEARCH_EXCERPT_MAX = 200;

type MessageLogOperation =
  | { op: "add"; message: Message }
  | { op: "insert"; before: string | null; messages: Message[] }
  | { op: "update"; message: Message }
  | { op: "reset"; messages: Message[] };

interface SessionMetadata {
  /** Session fields as stored flat in `<id>.meta.json`, without messages. */
  session: Omit<Session, "messages">;
  messageCount: number;
  preview: string;
}

/** What a session's log currently holds, for the rewrite rules in #appendOperations. */
interface LogStats {
  lines: number;
  chars: number;
  /** Characters of update operations, which repeat messages already in the log. */
  updateChars: number;
}

export class SessionStore {
  readonly #directory: string;
  readonly #planDirectory: string;
  readonly #imageDirectory: string;
  readonly #cacheLimit: number;
  readonly #cacheCharBudget: number;
  readonly #cache = new Map<string, Session>();
  readonly #cacheChars = new Map<string, number>();
  #cacheCharsTotal = 0;
  readonly #writeChains = new Map<string, Promise<void>>();
  readonly #logStats = new Map<string, LogStats>();

  /** Sessions that stay materialized whatever the budget, such as those with a live run. */
  isPinned?: (sessionId: string) => boolean;

  constructor(
    directory: string,
    planDirectory = join(dirname(directory), "plans"),
    cacheLimit = CACHE_LIMIT_DEFAULT,
    cacheCharBudget = CACHE_CHAR_BUDGET_DEFAULT,
    imageDirectory = join(dirname(directory), "images"),
  ) {
    this.#directory = directory;
    this.#planDirectory = planDirectory;
    this.#imageDirectory = imageDirectory;
    this.#cacheLimit = cacheLimit;
    this.#cacheCharBudget = cacheCharBudget;
  }

  async initialize(): Promise<void> {
    await Promise.all([
      mkdir(this.#directory, { recursive: true }),
      mkdir(this.#planDirectory, { recursive: true }),
      mkdir(this.#imageDirectory, { recursive: true }),
    ]);
  }

  async create(): Promise<Session> {
    let id = "";
    do id = randomSessionId();
    while (await this.get(id));
    return this.#createWithId(id);
  }

  async createAgentSession(
    parent: Session,
    agentType: string,
    description: string,
    model?: string,
    thinkingLevel?: Session["thinkingLevel"],
  ): Promise<Session> {
    let id = "";
    do id = `${parent.id}.${randomShortId()}`;
    while (await this.get(id));

    const now = new Date().toISOString();
    const sessionModel = model ?? parent.model;
    const session: Session = {
      id,
      title: description,
      createdAt: now,
      updatedAt: now,
      messages: [{
        id: randomShortId(),
        role: "assistant",
        content: `Agent sub-session of: ${parent.id}`,
        createdAt: now,
        status: "complete",
        kind: "agent-banner",
        sourceSessionId: parent.id,
      }],
      parentSessionId: parent.id,
      agentType,
      agentDescription: description,
      agentStatus: "running",
      ...(sessionModel ? { model: sessionModel } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(parent.directories ? { directories: structuredClone(parent.directories) } : {}),
      ...(parent.cwd ? { cwd: parent.cwd } : {}),
      ...(parent.addDirInitialized !== undefined ? { addDirInitialized: parent.addDirInitialized } : {}),
      ...(parent.planMode?.active ? { planMode: structuredClone(parent.planMode) } : {}),
      ...(parent.skillRoots ? { skillRoots: structuredClone(parent.skillRoots) } : {}),
      ...(parent.skillTouchedPaths ? { skillTouchedPaths: structuredClone(parent.skillTouchedPaths) } : {}),
    };
    await this.save(session);
    return session;
  }

  async clear(session: Session): Promise<Session> {
    session.messages = [];
    delete session.compaction;
    delete session.fileReadState;
    delete session.contextTokens;
    delete session.cacheUsageResetThroughMessageId;
    delete session.planMode;
    delete session.chatMode;
    delete session.skillRoots;
    delete session.skillTouchedPaths;
    delete session.invokedSkills;
    delete session.goal;
    delete session.goalSetAt;
    await this.save(session);
    return session;
  }

  async rename(session: Session, title: string): Promise<Session> {
    session.title = title;
    await this.saveMeta(session);
    return session;
  }

  /** Writes an image's bytes under the session's image directory, content-addressed so retries are idempotent. */
  async storeImage(sessionId: string, image: InlineImage): Promise<StoredImage> {
    if (!SESSION_ID.test(sessionId)) throw new Error("Invalid session id");
    const bytes = Buffer.from(image.data, "base64");
    const ref = `${createHash("sha256").update(bytes).digest("hex")}${IMAGE_EXTENSION[image.mediaType]}`;
    await mkdir(this.#imageDirectoryPath(sessionId), { recursive: true });
    await writeFile(this.#imagePath(sessionId, ref), bytes, { flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    return { mediaType: image.mediaType, ref };
  }

  /** The stored image's bytes, or null when the ref is malformed or its file is gone. */
  async readImage(sessionId: string, ref: string): Promise<Buffer | null> {
    if (!SESSION_ID.test(sessionId) || !IMAGE_REF.test(ref)) return null;
    return readFile(this.#imagePath(sessionId, ref)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  }

  async remove(id: string): Promise<boolean> {
    if (!SESSION_ID.test(id)) return false;
    try {
      await unlink(this.#metaPath(id));
      await unlink(this.#logPath(id)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      await unlink(this.#planPath(id)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      // The metadata unlink above is the commit point; a failure to clear the
      // images only leaves an orphan directory, so it must not fail the request.
      await rm(this.#imageDirectoryPath(id), { recursive: true, force: true }).catch(() => undefined);
      this.#cache.delete(id);
      this.#cacheCharsTotal -= this.#cacheChars.get(id) ?? 0;
      this.#cacheChars.delete(id);
      this.#logStats.delete(id);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async createFork(session: Session, banner: Message): Promise<Session> {
    let id = "";
    do id = randomSessionId();
    while (await this.get(id));

    const now = new Date().toISOString();
    const forkPlanMode = session.planMode
      ? { active: session.planMode.active, planFilePath: this.#planPath(id) }
      : undefined;
    if (session.planMode && forkPlanMode) {
      const plan = await readFile(session.planMode.planFilePath, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (plan !== undefined) await writeFile(forkPlanMode.planFilePath, plan, "utf8");
    }
    const fork: Session = {
      id,
      title: id,
      createdAt: now,
      updatedAt: now,
      messages: [...structuredClone(session.messages), banner],
      ...(session.compaction ? { compaction: structuredClone(session.compaction) } : {}),
      ...(session.directories ? { directories: structuredClone(session.directories) } : {}),
      ...(session.cwd ? { cwd: session.cwd } : {}),
      ...(session.addDirInitialized !== undefined ? { addDirInitialized: session.addDirInitialized } : {}),
      ...(session.fileReadState ? { fileReadState: structuredClone(session.fileReadState) } : {}),
      ...(session.planningTasks ? { planningTasks: structuredClone(session.planningTasks) } : {}),
      ...(session.planningTaskHighWaterMark !== undefined
        ? { planningTaskHighWaterMark: session.planningTaskHighWaterMark }
        : {}),
      ...(session.planningTaskArchiveHighWaterMark !== undefined
        ? { planningTaskArchiveHighWaterMark: session.planningTaskArchiveHighWaterMark }
        : {}),
      ...(session.contextTokens !== undefined ? { contextTokens: session.contextTokens } : {}),
      ...(session.model ? { model: session.model } : {}),
      ...(session.thinkingLevel ? { thinkingLevel: session.thinkingLevel } : {}),
      ...(forkPlanMode ? { planMode: forkPlanMode } : {}),
      ...(session.chatMode !== undefined ? { chatMode: session.chatMode } : {}),
      ...(session.skillRoots ? { skillRoots: structuredClone(session.skillRoots) } : {}),
      ...(session.skillTouchedPaths ? { skillTouchedPaths: structuredClone(session.skillTouchedPaths) } : {}),
      ...(session.invokedSkills ? { invokedSkills: structuredClone(session.invokedSkills) } : {}),
    };
    await this.#linkImages(session, fork.id);
    await this.save(fork);
    return fork;
  }

  async createPlanImplementation(session: Session, banner: Message): Promise<Session> {
    let id = "";
    do id = randomSessionId();
    while (await this.get(id));

    const now = new Date().toISOString();
    const implementation: Session = {
      id,
      title: id,
      createdAt: now,
      updatedAt: now,
      messages: [banner],
      ...(session.model ? { model: session.model } : {}),
      ...(session.thinkingLevel ? { thinkingLevel: session.thinkingLevel } : {}),
      ...(session.directories ? { directories: structuredClone(session.directories) } : {}),
      ...(session.cwd ? { cwd: session.cwd } : {}),
      ...(session.addDirInitialized !== undefined ? { addDirInitialized: session.addDirInitialized } : {}),
    };
    await this.save(implementation);
    return implementation;
  }

  /**
   * Returns the session, materialized once and kept in a bounded in-memory
   * cache. Mutating the returned session and persisting through the
   * incremental methods (appendMessages/updateMessage/...) never re-reads the
   * message log; a cache hit is a plain object lookup.
   */
  async get(id: string): Promise<Session | null> {
    if (!SESSION_ID.test(id)) return null;
    const cached = this.#cache.get(id);
    if (cached) {
      this.#cache.delete(id);
      this.#cache.set(id, cached);
      return cached;
    }
    const metadata = await this.#readMetadata(id);
    if (!metadata) return null;
    const { messages, stats, torn } = await this.#readLog(id);
    const session: Session = { ...metadata.session, messages };
    this.#cacheSession(session);
    this.#logStats.set(id, stats);
    // A torn tail means a crash mid-append left bytes without a final newline,
    // and the next append would merge onto them and be lost; a log dwarfed by
    // update lines was written before the byte rule bounded it. Both are
    // rewritten canonically from the replayed state. Only uncached sessions
    // are loaded, so no live writer with queued operations can race this.
    if (torn || updateOutweighsConversation(stats)) {
      await this.#enqueue(id, () => this.#rewriteLog(session));
    }
    return session;
  }

  /** Persists metadata and rewrites the message log canonically (one add per message). */
  async save(session: Session): Promise<void> {
    if (!SESSION_ID.test(session.id)) throw new Error("Invalid session id");
    this.#cacheSession(session);
    session.updatedAt = new Date().toISOString();
    // Both documents are serialized from one synchronous snapshot, and the log
    // commits first: it is the source of truth for messages, so a crash between
    // the two renames can leave stale metadata but never metadata advertising
    // messages the log lacks (an empty /clear resurrecting, a fork listed with
    // messages it cannot replay).
    const canonical = canonicalLines(session.messages);
    const meta = `${JSON.stringify(this.#metadataOf(session), null, 2)}\n`;
    const logPath = this.#logPath(session.id);
    const logTemporary = `${logPath}.${process.pid}.${randomUUID()}.tmp`;
    const metaPath = this.#metaPath(session.id);
    const metaTemporary = `${metaPath}.${process.pid}.${randomUUID()}.tmp`;
    const id = session.id;
    const stats: LogStats = { lines: session.messages.length, chars: canonical.length, updateChars: 0 };
    await this.#enqueue(id, async () => {
      await writeFile(logTemporary, canonical, "utf8");
      await rename(logTemporary, logPath);
      await writeFile(metaTemporary, meta, "utf8");
      await rename(metaTemporary, metaPath);
      this.#logStats.set(id, stats);
    });
  }

  /** Persists metadata only, for changes that do not touch messages. */
  async saveMeta(session: Session): Promise<void> {
    if (!SESSION_ID.test(session.id)) throw new Error("Invalid session id");
    this.#cacheSession(session);
    session.updatedAt = new Date().toISOString();
    const metaPath = this.#metaPath(session.id);
    const metaTemporary = `${metaPath}.${process.pid}.${randomUUID()}.tmp`;
    const meta = `${JSON.stringify(this.#metadataOf(session), null, 2)}\n`;
    await this.#enqueue(session.id, async () => {
      await writeFile(metaTemporary, meta, "utf8");
      await rename(metaTemporary, metaPath);
    });
  }

  /** Appends new messages to the session and its log. */
  async appendMessages(session: Session, messages: Message[]): Promise<void> {
    if (messages.length === 0) return;
    session.messages.push(...messages);
    await this.#appendOperations(
      session,
      messages.map((message) => ({ op: "add", message } as const)),
      messages.length,
    );
  }

  /** Inserts messages into the session and its log (null appends). */
  async insertMessages(session: Session, before: string | null, messages: Message[]): Promise<void> {
    if (messages.length === 0) return;
    const index = before === null ? -1 : session.messages.findIndex((message) => message.id === before);
    session.messages.splice(index < 0 ? session.messages.length : index, 0, ...messages);
    await this.#appendOperations(session, [{ op: "insert", before, messages }], 1);
  }

  /** Records the latest state of messages that were mutated in place. */
  async updateMessage(session: Session, message: Message): Promise<void> {
    await this.updateMessages(session, [message]);
  }

  async updateMessages(session: Session, messages: Message[]): Promise<void> {
    if (messages.length === 0) return;
    await this.#appendOperations(
      session,
      messages.map((message) => ({ op: "update", message } as const)),
      messages.length,
    );
  }

  async list(limit = 30): Promise<SessionSummary[]> {
    const entries = await this.#readMetadataEntries();
    return entries
      .filter((metadata) => !metadata.session.parentSessionId)
      .sort((left, right) => right.session.updatedAt.localeCompare(left.session.updatedAt))
      .slice(0, limit)
      .map((metadata) => this.#summaryOf(metadata));
  }

  /** Search all sessions, returning the newest matching results. */
  async search(query: string, limit = 30): Promise<SessionSummary[]> {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return this.list(limit);
    const entries = (await this.#readMetadataEntries())
      .filter((metadata) => !metadata.session.parentSessionId)
      .sort((left, right) => right.session.updatedAt.localeCompare(left.session.updatedAt));
    const candidates = await this.#searchCandidates(needle);
    const hits: SessionSummary[] = [];
    for (let start = 0; start < entries.length && hits.length < limit; start += limit) {
      const batch = entries.slice(start, start + limit);
      const results = await mapWithConcurrency(batch, SEARCH_CONCURRENCY, async (metadata): Promise<SessionSummary | null> => {
        const summary = this.#summaryOf(metadata);
        if (summaryMatchesQuery(summary, needle)) return summary;
        const previewExcerpt = matchExcerpt(summary.preview, needle);
        if (previewExcerpt !== null) return { ...summary, match: previewExcerpt };
        if (candidates && !candidates.has(summary.id) && !this.#cache.has(summary.id)) return null;
        const match = await this.#findContentMatch(summary.id, needle);
        return match === null ? null : { ...summary, match };
      });
      hits.push(...results.filter((result): result is SessionSummary => result !== null));
    }
    return hits.slice(0, limit);
  }

  async listAgents(parentSessionId: string): Promise<AgentSessionSummary[]> {
    if (!SESSION_ID.test(parentSessionId)) return [];
    const entries = await this.#readMetadataEntries(parentSessionId);
    return entries
      .filter((metadata) =>
        metadata.session.parentSessionId === parentSessionId
        && metadata.session.agentStatus !== undefined
      )
      .sort((left, right) => right.session.createdAt.localeCompare(left.session.createdAt))
      .map((metadata) => ({
        id: metadata.session.id,
        description: metadata.session.agentDescription ?? metadata.session.title,
        status: metadata.session.agentStatus!,
      }));
  }

  /** The session's root followed by every persisted descendant of that root, read from metadata alone. */
  async familyIds(id: string): Promise<string[]> {
    if (!SESSION_ID.test(id)) return [];
    let root = await this.#readMetadata(id);
    if (!root) return [];
    const seen = new Set([root.session.id]);
    while (root.session.parentSessionId && !seen.has(root.session.parentSessionId)) {
      const parent = await this.#readMetadata(root.session.parentSessionId);
      if (!parent) break;
      root = parent;
      seen.add(parent.session.id);
    }

    const entries = await this.#readMetadataEntries();
    const ids = [root.session.id];
    const members = new Set(ids);
    let foundDescendant = true;
    while (foundDescendant) {
      foundDescendant = false;
      for (const metadata of entries) {
        const parentId = metadata.session.parentSessionId;
        if (parentId && members.has(parentId) && !members.has(metadata.session.id)) {
          members.add(metadata.session.id);
          ids.push(metadata.session.id);
          foundDescendant = true;
        }
      }
    }
    return ids;
  }

  async family(id: string): Promise<Session[]> {
    const family: Session[] = [];
    for (const memberId of await this.familyIds(id)) {
      const member = await this.get(memberId);
      if (member) family.push(member);
    }
    return family;
  }

  async #createWithId(id: string): Promise<Session> {
    const now = new Date().toISOString();
    const session: Session = {
      id,
      title: id,
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    await this.save(session);
    return session;
  }

  async #appendOperations(session: Session, operations: MessageLogOperation[], lineCount: number): Promise<void> {
    if (!SESSION_ID.test(session.id)) throw new Error("Invalid session id");
    this.#cacheSession(session);
    session.updatedAt = new Date().toISOString();
    const logPath = this.#logPath(session.id);
    let updateChars = 0;
    // Serialized synchronously so later mutations of the live session cannot
    // tear a write that is queued behind the session's write chain.
    const serialized = operations.map((operation) => {
      const json = JSON.stringify(operation);
      if (operation.op === "update") updateChars += json.length + 1;
      return json;
    });
    const lines = `${serialized.join("\n")}\n`;
    const metaPath = this.#metaPath(session.id);
    const metaTemporary = `${metaPath}.${process.pid}.${randomUUID()}.tmp`;
    const meta = `${JSON.stringify(this.#metadataOf(session), null, 2)}\n`;
    const id = session.id;
    await this.#enqueue(id, async () => {
      await appendFile(logPath, lines);
      await writeFile(metaTemporary, meta, "utf8");
      await rename(metaTemporary, metaPath);
      const previous = this.#logStats.get(id) ?? { lines: 0, chars: 0, updateChars: 0 };
      const grown: LogStats = {
        lines: previous.lines + lineCount,
        chars: previous.chars + lines.length,
        updateChars: previous.updateChars + updateChars,
      };
      this.#logStats.set(id, grown);
      if (grown.lines > this.#compactionThreshold(session.messages.length) || updateOutweighsConversation(grown)) {
        await this.#rewriteLog(session);
      }
    });
  }

  /** Serializes per-session writes so appended operations keep their order. */
  #enqueue(id: string, write: () => Promise<void>): Promise<void> {
    const previous = this.#writeChains.get(id) ?? Promise.resolve();
    const chained = previous.then(write, write);
    const settled = chained.catch(() => undefined);
    this.#writeChains.set(id, settled);
    // The chain matters only while a write is pending; a later enqueue stores
    // its own chain first, so this never drops a live one.
    void settled.then(() => {
      if (this.#writeChains.get(id) === settled) this.#writeChains.delete(id);
    });
    return chained;
  }

  #compactionThreshold(messageCount: number): number {
    return messageCount * 4 + 256;
  }

  async #rewriteLog(session: Session): Promise<void> {
    const logPath = this.#logPath(session.id);
    const temporary = `${logPath}.${process.pid}.${randomUUID()}.tmp`;
    const canonical = canonicalLines(session.messages);
    await writeFile(temporary, canonical, "utf8");
    await rename(temporary, logPath);
    this.#logStats.set(session.id, { lines: session.messages.length, chars: canonical.length, updateChars: 0 });
  }

  #cacheSession(session: Session): void {
    const previous = this.#cacheChars.get(session.id);
    if (previous !== undefined) this.#cacheCharsTotal -= previous;
    this.#cache.delete(session.id);
    this.#cache.set(session.id, session);
    const chars = residentChars(session);
    this.#cacheChars.set(session.id, chars);
    this.#cacheCharsTotal += chars;
    // Map iteration is insertion order, so the least recently used entry comes
    // first and the session just inserted is only reached once it is alone.
    for (const id of this.#cache.keys()) {
      if (this.#cache.size <= this.#cacheLimit && this.#cacheCharsTotal <= this.#cacheCharBudget) break;
      if (id === session.id || this.isPinned?.(id)) continue;
      this.#cache.delete(id);
      this.#cacheCharsTotal -= this.#cacheChars.get(id) ?? 0;
      this.#cacheChars.delete(id);
    }
  }

  async #readMetadata(id: string): Promise<SessionMetadata | null> {
    let contents: string;
    try {
      contents = await readFile(this.#metaPath(id), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const parsed = JSON.parse(contents) as Partial<SessionMetadata["session"]> & {
      messageCount?: unknown;
      preview?: unknown;
    };
    if (typeof parsed.id !== "string") return null;
    const { messageCount, preview, ...session } = parsed;
    return {
      session: { ...session, id: parsed.id } as Omit<Session, "messages">,
      messageCount: typeof messageCount === "number" ? messageCount : 0,
      preview: typeof preview === "string" ? preview : "No messages yet",
    };
  }

  async #readMetadataEntries(prefix?: string): Promise<SessionMetadata[]> {
    const entries = await readdir(this.#directory, { withFileTypes: true });
    const names = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(META_SUFFIX))
      .filter((entry) => prefix === undefined || entry.name.startsWith(`${prefix}.`))
      .map((entry) => entry.name.slice(0, -META_SUFFIX.length))
      .filter((id) => SESSION_ID.test(id));
    const metadata = await Promise.all(names.map((id) => this.#readMetadata(id)));
    return metadata.filter((entry): entry is SessionMetadata => entry !== null);
  }

  #summaryOf(metadata: SessionMetadata): SessionSummary {
    return {
      id: metadata.session.id,
      title: metadata.session.title,
      createdAt: metadata.session.createdAt,
      updatedAt: metadata.session.updatedAt,
      messageCount: metadata.messageCount,
      preview: metadata.preview,
    };
  }

  async #searchCandidates(needle: string): Promise<Set<string> | null> {
    try {
      const encoded = JSON.stringify(needle).slice(1, -1);
      const { stdout } = await execFileAsync("rg", [
        "--no-config", "--files-with-matches", "--fixed-strings", "--ignore-case",
        "--hidden", "--no-ignore", "--glob", `*${LOG_SUFFIX}`, "--", encoded, this.#directory,
      ], { maxBuffer: 4 * 1_024 * 1_024 });
      return new Set(stdout.trimEnd().split("\n").map((path) => basename(path, LOG_SUFFIX)));
    } catch (error) {
      // rg exits 1 when it finds no matches; that is a valid empty result,
      // not a search failure. Anything else means search is unavailable.
      if ((error as { code?: number }).code === 1) return new Set();
      return null;
    }
  }

  async #findContentMatch(id: string, needle: string): Promise<string | null> {
    const cached = this.#cache.get(id);
    if (cached) return firstMessageMatch(cached.messages, needle);
    const replayed = new Map<string, Message>();
    const exists = await streamLogLines(this.#logPath(id), (line) => {
      if (!line) return;
      try {
        applyOperation(replayed, JSON.parse(line) as MessageLogOperation);
      } catch {
        // Damaged lines are skipped; a content search only needs the survivors.
      }
    });
    return exists === null ? null : firstMessageMatch(replayed.values(), needle);
  }

  // A well-formed log ends with a newline. Anything after the last newline is
  // a write the crash interrupted; an unparseable final complete line is the
  // same damage after a later append merged onto it.
  async #readLog(id: string): Promise<{ messages: Message[]; stats: LogStats; torn: boolean }> {
    // A Map preserves insertion order, and re-setting an existing key replaces
    // it in place, which is exactly the update-in-place replay semantic.
    const replayed = new Map<string, Message>();
    const stats: LogStats = { lines: 0, chars: 0, updateChars: 0 };
    let lastLineDamaged = false;
    const complete = await streamLogLines(this.#logPath(id), (line) => {
      stats.chars += line.length + 1;
      if (!line) return;
      let operation: MessageLogOperation;
      try {
        operation = JSON.parse(line) as MessageLogOperation;
      } catch {
        lastLineDamaged = true;
        return;
      }
      lastLineDamaged = false;
      if (operation.op === "update") stats.updateChars += line.length + 1;
      applyOperation(replayed, operation);
      stats.lines += 1;
    });
    if (complete === null) return { messages: [], stats, torn: false };
    return { messages: [...replayed.values()], stats, torn: !complete || lastLineDamaged };
  }

  /** The flat `<id>.meta.json` document: session fields plus list summaries. */
  #metadataOf(session: Session): Omit<Session, "messages"> & { messageCount: number; preview: string } {
    const { messages, ...sessionFields } = session;
    let messageCount = 0;
    let lastVisible: Message | undefined;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (!message || message.kind === "tool-result" || message.kind === "skill" || message.kind === "agent-notification") continue;
      messageCount += 1;
      lastVisible ??= message;
    }
    return {
      ...sessionFields,
      messageCount,
      preview: lastVisible?.content.slice(0, 120)
        || (lastVisible?.images?.length ? "[image message]" : "")
        || "No messages yet",
    };
  }

  #metaPath(id: string): string {
    return join(this.#directory, `${id}${META_SUFFIX}`);
  }

  #logPath(id: string): string {
    return join(this.#directory, `${id}${LOG_SUFFIX}`);
  }

  #planPath(id: string): string {
    return join(this.#planDirectory, `${id}.md`);
  }

  #imageDirectoryPath(id: string): string {
    return join(this.#imageDirectory, id);
  }

  #imagePath(id: string, ref: string): string {
    return join(this.#imageDirectory, id, ref);
  }

  /** A fork shares its parent's image files; a source already gone leaves the fork's copy missing too. */
  async #linkImages(parent: Session, forkId: string): Promise<void> {
    const refs = new Set(
      parent.messages.flatMap((message) => (message.images ?? []).flatMap((image) => isStoredImage(image) ? [image.ref] : [])),
    );
    if (refs.size === 0) return;
    await mkdir(this.#imageDirectoryPath(forkId), { recursive: true });
    await Promise.all([...refs].map(async (ref) => {
      const from = this.#imagePath(parent.id, ref);
      const to = this.#imagePath(forkId, ref);
      try {
        await link(from, to);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return;
        if (code !== "EXDEV" && code !== "EPERM") throw error;
        await copyFile(from, to).catch((copyError: NodeJS.ErrnoException) => {
          if (copyError.code !== "ENOENT") throw copyError;
        });
      }
    }));
  }
}

/** Fields whose match is already visible in the list, so no excerpt is needed. */
function summaryMatchesQuery(summary: SessionSummary, needle: string): boolean {
  return [summary.title, summary.id, String(summary.messageCount)]
    .some((value) => value.toLocaleLowerCase().includes(needle));
}

function firstMessageMatch(messages: Iterable<Message>, needle: string): string | null {
  for (const message of messages) {
    const match = matchExcerpt(message.content, needle);
    if (match !== null) return match;
  }
  return null;
}

/** A one-paragraph window around the first case-insensitive occurrence. */
function matchExcerpt(text: string, needle: string): string | null {
  const index = text.toLocaleLowerCase().indexOf(needle);
  if (index < 0) return null;
  const start = Math.max(0, index - SEARCH_EXCERPT_RADIUS);
  const end = Math.min(text.length, index + needle.length + SEARCH_EXCERPT_RADIUS);
  const body = text.slice(start, end).replace(/\s+/g, " ").trim();
  const clipped = body.length > SEARCH_EXCERPT_MAX ? `${body.slice(0, SEARCH_EXCERPT_MAX).trimEnd()}…` : body;
  return `${start > 0 ? "…" : ""}${clipped}${end < text.length ? "…" : ""}`;
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

/** The canonical log body: one add operation per message, newline-terminated. */
function canonicalLines(messages: Message[]): string {
  return messages.length
    ? `${messages.map((message) => JSON.stringify({ op: "add", message })).join("\n")}\n`
    : "";
}

/**
 * Streams the newline-terminated lines of a log to `visit` without holding the
 * whole file. Resolves to null when the file does not exist, false when it
 * ended without a newline (that partial tail is withheld), true otherwise.
 */
async function streamLogLines(path: string, visit: (line: string) => void): Promise<boolean | null> {
  let pending = "";
  // Large reads keep the per-chunk overhead down; each still parses in a few
  // milliseconds, so the event loop gets its turn between chunks.
  try {
    for await (const chunk of createReadStream(path, { encoding: "utf8", highWaterMark: 1024 * 1024 })) {
      pending += chunk;
      let start = 0;
      let newline = pending.indexOf("\n", start);
      while (newline !== -1) {
        visit(pending.slice(start, newline));
        start = newline + 1;
        newline = pending.indexOf("\n", start);
      }
      pending = start === 0 ? pending : pending.slice(start);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return pending === "";
}

/** Message characters a materialized session retains; its strings dominate, its object overhead does not. */
function residentChars(session: Session): number {
  let total = 0;
  for (const message of session.messages) {
    total += message.content.length + (message.thinking?.length ?? 0) + (message.thinkingSignature?.length ?? 0);
    for (const image of message.images ?? []) total += isStoredImage(image) ? 0 : image.data.length;
    for (const call of message.toolCalls ?? []) total += call.output.length;
  }
  return total;
}

/**
 * Tool results are appended as placeholders and later updated with their full
 * output, so update lines repeat what the log already holds. Once they carry
 * more than the rest of the log, a canonical rewrite is cheaper than carrying them.
 */
function updateOutweighsConversation(stats: LogStats): boolean {
  return stats.updateChars > UPDATE_REWRITE_FLOOR_CHARS && stats.updateChars * 2 > stats.chars;
}

function applyOperation(replayed: Map<string, Message>, operation: MessageLogOperation): void {
  if (operation.op === "add" || operation.op === "update") {
    replayed.set(operation.message.id, operation.message);
    return;
  }
  if (operation.op === "insert") {
    const anchor = operation.before !== null && replayed.has(operation.before) ? operation.before : null;
    if (anchor === null) {
      for (const message of operation.messages) replayed.set(message.id, message);
      return;
    }
    const rebuilt = new Map<string, Message>();
    for (const [id, message] of replayed) {
      if (id === anchor) for (const inserted of operation.messages) rebuilt.set(inserted.id, inserted);
      rebuilt.set(id, message);
    }
    replayed.clear();
    for (const [id, message] of rebuilt) replayed.set(id, message);
    return;
  }
  if (operation.op === "reset") {
    replayed.clear();
    for (const message of operation.messages) replayed.set(message.id, message);
  }
}

function randomSessionId(): string {
  const words = new Set<string>();
  while (words.size < 3) words.add(SESSION_WORDS[randomInt(SESSION_WORDS.length)] ?? "amber");
  return [...words].join(".");
}

function randomShortId(): string {
  return Array.from({ length: 8 }, () => SHORT_ID_ALPHABET[randomInt(SHORT_ID_ALPHABET.length)]).join("");
}
