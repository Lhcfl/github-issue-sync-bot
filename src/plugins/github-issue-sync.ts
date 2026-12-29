import { Context, h, Schema } from "@koishijs/core";
import type { Session } from "@koishijs/core";
import type { MatrixBot } from "@lhcfl/adapter-matrix";
import type { IssueStateEvent } from "./github.ts";
import {
  collectHistory,
  DURATION_HINT,
  LlmClient,
  markdownToElements,
  MAX_HISTORY_MESSAGES,
  parseDuration,
} from "../lib/llm.ts";
import {
  commandRemainder,
  displayName,
  escapeGitHubMentions,
  sessionCommandText,
  sessionPlainText,
  splitIssueInput,
  strippedPrefix,
  withTitlePrefix,
} from "../lib/parse.ts";

/**
 * 唯一的业务插件：双向同步。
 *
 * - 平台 → GitHub：`/issue` 等命令建 issue；编辑自己的 `/issue` 消息更新 issue；回复 bot 的消息作为评论发回 GitHub
 * - GitHub → 平台：轮询新评论和 close/reopen，通知原房间
 *
 * 数据库只存两个映射：
 * - room: (roomId, repo)
 * - message_issue: (roomId, messageId, repo, issueNumber)
 *
 * 游标、状态基线等易失状态只在内存里；报题人从 Matrix 原消息现场读取。
 */

export const name = "github-issue-sync";
export const inject = ["database", "github"];

export interface Config {
  llm?: {
    baseUrl: string;
    apiKey: string;
    model: string;
    maxMessages?: number;
  };
  sync?: {
    intervalSeconds?: number;
  };
}

export const Config: Schema<Config> = Schema.object({
  llm: Schema.object({
    baseUrl: Schema.string().required().description("OpenAI 兼容接口地址（到 /v1 为止）"),
    apiKey: Schema.string().required().description("API Key"),
    model: Schema.string().required().description("模型名"),
    maxMessages: Schema.number().min(1).max(MAX_HISTORY_MESSAGES).default(MAX_HISTORY_MESSAGES).description("最多总结多少条消息"),
  }),
  sync: Schema.object({
    intervalSeconds: Schema.number().min(0).default(30).description("评论轮询间隔（秒），0 表示关闭"),
  }).default({ intervalSeconds: 30 }),
});

// ---------------------------------------------------------------------------
// 数据库：两张关系表
// ---------------------------------------------------------------------------

declare module "@koishijs/core" {
  interface Tables {
    room: RoomRow;
    message_issue: MessageIssueRow;
    message_comment: MessageCommentRow;
  }
}

export interface RoomRow {
  id: number;
  roomId: string;
  repo: string;
}

export interface MessageIssueRow {
  id: number;
  roomId: string;
  messageId: string;
  repo: string;
  issueNumber: number;
}

/** Matrix 消息 ↔ GitHub 评论（用于编辑回复消息时更新评论） */
export interface MessageCommentRow {
  id: number;
  roomId: string;
  messageId: string;
  repo: string;
  commentId: number;
}

function registerTables(ctx: Context) {
  ctx.model.extend(
    "room",
    { id: "unsigned(8)", roomId: "string(255)", repo: "string(255)" },
    { autoInc: true, primary: "id", unique: ["roomId"] },
  );
  ctx.model.extend(
    "message_issue",
    {
      id: "unsigned(8)",
      roomId: "string(255)",
      messageId: "string(255)",
      repo: "string(255)",
      issueNumber: "integer",
    },
    { autoInc: true, primary: "id", unique: [["roomId", "messageId"]], indexes: [["repo", "issueNumber"]] },
  );
  ctx.model.extend(
    "message_comment",
    {
      id: "unsigned(8)",
      roomId: "string(255)",
      messageId: "string(255)",
      repo: "string(255)",
      commentId: "integer",
    },
    { autoInc: true, primary: "id", unique: [["roomId", "messageId"]], indexes: [["repo", "commentId"]] },
  );
}

async function getRoom(ctx: Context, roomId: string): Promise<string | undefined> {
  const [row] = await ctx.database.get("room", { roomId });
  return row?.repo;
}

async function setRoom(ctx: Context, roomId: string, repo: string): Promise<string | undefined> {
  const [existing] = await ctx.database.get("room", { roomId });
  if (existing) {
    await ctx.database.set("room", { id: existing.id }, { repo });
    return existing.repo;
  }
  await ctx.database.create("room", { roomId, repo });
  return undefined;
}

async function removeRoom(ctx: Context, roomId: string): Promise<boolean> {
  const [existing] = await ctx.database.get("room", { roomId });
  if (!existing) return false;
  await ctx.database.remove("room", { roomId });
  return true;
}

async function listRooms(ctx: Context): Promise<RoomRow[]> {
  return ctx.database.get("room", {});
}

async function listMessageIssues(ctx: Context): Promise<MessageIssueRow[]> {
  return ctx.database.get("message_issue", {});
}

async function findIssueByMessage(ctx: Context, roomId: string, messageId: string): Promise<MessageIssueRow | undefined> {
  const [row] = await ctx.database.get("message_issue", { roomId, messageId });
  return row;
}

async function linkMessageToIssue(
  ctx: Context,
  roomId: string,
  messageId: string,
  repo: string,
  issueNumber: number,
): Promise<void> {
  const existing = await findIssueByMessage(ctx, roomId, messageId);
  if (existing) return;
  await ctx.database.create("message_issue", { roomId, messageId, repo, issueNumber });
}

async function findCommentByMessage(
  ctx: Context,
  roomId: string,
  messageId: string,
): Promise<MessageCommentRow | undefined> {
  const [row] = await ctx.database.get("message_comment", { roomId, messageId });
  return row;
}

async function linkMessageToComment(
  ctx: Context,
  roomId: string,
  messageId: string,
  repo: string,
  commentId: number,
): Promise<void> {
  const existing = await findCommentByMessage(ctx, roomId, messageId);
  if (existing) return;
  await ctx.database.create("message_comment", { roomId, messageId, repo, commentId });
}

// ---------------------------------------------------------------------------
// issue 解析与组装
// ---------------------------------------------------------------------------

interface IssueCommandSpec {
  name: string;
  description: string;
  titlePrefix?: string;
  labels?: string[];
}

const ISSUE_COMMANDS: IssueCommandSpec[] = [
  { name: "issue", description: "File an issue" },
  { name: "bug", description: "File a bug issue", titlePrefix: "bug: ", labels: ["type: bug"] },
  { name: "feat", description: "File a feature issue", titlePrefix: "feature: ", labels: ["type: feature"] },
  { name: "ux", description: "File a UX issue", titlePrefix: "ux: ", labels: ["type: ux"] },
];

const USAGE = [
  "Usage:",
  "/issue A short title",
  "/issue A short title (newline) description",
  '/issue "A title" "A description"',
].join("\n");

interface IssuePayload {
  repo: string;
  roomId: string;
  title: string;
  description: string;
  userId?: string;
  userName?: string;
  messageId?: string;
}

function buildIssueContext(roomId: string, messageId: string | undefined, reporter: { id?: string; name?: string }): string {
  const link = messageId ? `https://matrix.to/#/${roomId}/${messageId}` : `https://matrix.to/#/${roomId}`;
  const reporterLine = reporter.id
    ? reporter.name
      ? `reporter: ${escapeGitHubMentions(reporter.name)} (\`${reporter.id}\`)`
      : `reporter: \`${reporter.id}\``
    : undefined;
  return [`see [message](${link})`, reporterLine].filter(Boolean).join("\n");
}

async function parseIssueCommand(
  spec: IssueCommandSpec,
  session: Session,
  content: string | undefined,
  ctx: Context,
): Promise<IssuePayload | string> {
  const roomId = session.channelId || session.guildId;
  if (!roomId) return "Cannot determine the room ID, so the issue cannot be routed to a project";
  const repo = await getRoom(ctx, roomId);
  if (!repo) return "This room has no GitHub project bound. Ask an admin to run /room bind owner/repo";

  const raw = sessionCommandText(session);
  const remainder = commandRemainder(raw, strippedPrefix(session), spec.name) || content || "";
  const input = splitIssueInput(remainder);
  if (!input?.title) return USAGE;

  const reporterName = session.userId ? displayName(session) : undefined;
  const context = buildIssueContext(roomId, session.messageId, {
    ...(session.userId ? { id: session.userId } : {}),
    ...(reporterName ? { name: reporterName } : {}),
  });
  return {
    repo,
    roomId,
    title: withTitlePrefix(input.title, spec.titlePrefix),
    description: input.description ? `${input.description}\n\n${context}` : context,
    ...(session.userId ? { userId: session.userId } : {}),
    ...(reporterName ? { userName: reporterName } : {}),
    ...(session.messageId ? { messageId: session.messageId } : {}),
  };
}

function detectIssueCommand(session: Session): IssueCommandSpec | undefined {
  const raw = sessionCommandText(session).replace(/^\s+/, "");
  const match = /^\/?([a-z][\w-]*)(?=\s|$)/i.exec(raw);
  if (!match) return undefined;
  const name = match[1]?.toLowerCase();
  return ISSUE_COMMANDS.find((spec) => spec.name.toLowerCase() === name);
}

/** 原提交者信息：从 Matrix 原消息现场读取（拿不到再退回编辑会话的显示名） */
async function reporterOf(ctx: Context, roomId: string, eventId: string): Promise<{ id?: string; name?: string }> {
  const bot = roomBot(ctx) as MatrixBot | undefined;
  if (!bot) return {};
  try {
    const message = await bot.getMessage(roomId, eventId);
    if (!message) return {};
    const id = message.user?.id ?? message.user?.name;
    const name = message.user?.name ?? message.user?.nick ?? message.member?.nick;
    return { ...(id ? { id } : {}), ...(name && name !== id ? { name } : {}) };
  } catch {
    return {};
  }
}

async function parseEditedIssue(
  spec: IssueCommandSpec,
  session: Session,
  roomId: string,
  sourceEventId: string,
): Promise<{ title: string; body: string } | string> {
  const raw = sessionCommandText(session).replace(/^\s+/, "");
  const prefix = raw.startsWith("/") ? "/" : "";
  const remainder = commandRemainder(raw, prefix, spec.name);
  const input = splitIssueInput(remainder);
  if (!input?.title) return USAGE;

  const title = withTitlePrefix(input.title, spec.titlePrefix);
  const reporterName = displayName(session);
  const context = buildIssueContext(roomId, sourceEventId, {
    ...(session.userId ? { id: session.userId } : {}),
    ...(reporterName ? { name: reporterName } : {}),
  });
  return { title, body: input.description ? `${input.description}\n\n${context}` : context };
}

// ---------------------------------------------------------------------------
// 通知消息
// ---------------------------------------------------------------------------

function buildIssueCreatedNotice(number: number, url: string, title: string, quoteId?: string): h[] {
  return [
    ...(quoteId ? [h("quote", { id: quoteId })] : []),
    h.text("➕️ "),
    h("a", { href: url }, [h("b", [h.text(`issue #${number}`)])]),
    h.text(`: ${title}`),
  ];
}

function buildStateNotification(
  issue: { number: number; title: string; url: string },
  event: IssueStateEvent,
  quoteId?: string,
): h[] {
  const closed = event.type === "closed";
  const reason =
    event.stateReason === "not_planned"
      ? "not planned"
      : event.stateReason === "completed"
        ? "completed"
        : event.stateReason === "duplicate"
          ? "duplicate"
          : undefined;
  const icon = !closed ? "🔓" : reason === "completed" ? "✅" : reason ? "⭕" : "🟣";
  const head: h[] = [
    h.text(`${icon} `),
    h("a", { href: issue.url }, [h("b", [h.text(`#${issue.number}`)])]),
    h.text(closed ? (reason ? ` closed as ${reason}` : " closed") : " reopened"),
  ];
  if (closed && event.actor) head.push(h.text(" by "), h("b", [h.text(`@${event.actor}`)]));
  head.push(h.text("\n"), h.text(issue.title));
  return [...(quoteId ? [h("quote", { id: quoteId })] : []), ...head];
}

function buildCommentNotification(
  number: number,
  comment: { body: string; author: string; url: string },
  quoteId?: string,
): h[] {
  const header = [
    ...(quoteId ? [h("quote", { id: quoteId })] : []),
    h.text("💬 "),
    h("a", { href: comment.url }, [h("b", [h.text(`issue #${number}`)])]),
    h.text(" by "),
    h("b", [h.text(`@${comment.author}`)]),
    h.text("\n"),
  ];
  return [...header, ...markdownToElements(comment.body)];
}

function commentFromSession(content: string, session: { username?: string; userId?: string }): string {
  const lines: string[] = [];
  if (session.username || session.userId) {
    const safeName = (session.username ?? session.userId ?? "").replaceAll("@", "<code>@</code>");
    lines.push(
      `**${safeName}**${session.userId && session.username ? ` (\`${session.userId}\`)` : ""} reply:`,
      "",
    );
  }
  lines.push(content.trim());
  return lines.join("\n");
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function roomBot(ctx: Context) {
  return ctx.bots.find((bot) => bot.platform === "matrix") ?? ctx.bots[0];
}

async function sendToRoom(ctx: Context, roomId: string, content: h[]): Promise<string | undefined> {
  const bot = roomBot(ctx);
  if (!bot) throw new Error("没有可用的 bot 实例");
  const [id] = await bot.sendMessage(roomId, content);
  return id;
}

// ---------------------------------------------------------------------------
// 易失状态：只用于避免重复转发，进程重启后从当前时刻重新开始
// ---------------------------------------------------------------------------

/** 机器人启动时间：早于它的事件/评论视为历史，不再转发 */
const STARTED_AT = Date.now();
const forwardedCommentIds = new Set<number>();
const forwardedEventIds = new Set<number>();
const ownCommentIds = new Set<number>();
/** 每个 repo 上次成功轮询的时间，用于 since 增量拉取（只需拉最近变更的 issue） */
const repoLastPolledAt = new Map<string, number>();

function issueKey(repo: string, number: number) {
  return `${repo}#${number}`;
}

// ---------------------------------------------------------------------------
// 命令
// ---------------------------------------------------------------------------

function registerIssueCommands(ctx: Context) {
  for (const spec of ISSUE_COMMANDS) {
    ctx
      .command(`${spec.name} [content:text]`, spec.description, { captureQuote: false, slash: true })
      .example(`/${spec.name} ${spec.titlePrefix ?? ""}login fails`)
      .action(async ({ session }, content) => {
        if (!session) return h.text(USAGE);
        const result = await parseIssueCommand(spec, session, content, ctx);
        if (typeof result === "string") return h.text(result);

        try {
          const issue = await ctx.github.createIssue(
            result.repo,
            result.title,
            result.description,
            spec.labels ? [...spec.labels] : undefined,
          );
          const notice = buildIssueCreatedNotice(issue.number, issue.url, result.title, result.messageId);
          const [noticeEventId] = await session.bot.sendMessage(result.roomId, notice).catch(() => [undefined]);

          // 记录 原命令消息 → issue；bot 的创建通知也映射到同一个 issue，方便群里回复
          if (result.messageId) {
            await linkMessageToIssue(ctx, result.roomId, result.messageId, result.repo, issue.number);
          }
          if (noticeEventId) {
            await linkMessageToIssue(ctx, result.roomId, noticeEventId, result.repo, issue.number);
          }
        } catch (error) {
          ctx.logger("issuebot").warn("建 issue 失败：%s", errorText(error));
          return h.text(`Failed to create issue: ${errorText(error)}`);
        }
      });
  }
}

/** 房间管理员的 power level 下限（Matrix 惯例：管理员 50，群主 100） */
const ADMIN_POWER_LEVEL = 50;

/** 取发送者在房间里的 Matrix power level（adapter 把 role id 映射为数字字符串） */
async function roomPowerLevel(session: Session, roomId: string): Promise<number> {
  if (!session.userId) return 0;
  const bot = session.bot as unknown as {
    getGuildMember?: (guildId: string, userId: string) => Promise<{ roles?: { id: string }[] } | undefined>;
  };
  try {
    const member = await bot.getGuildMember?.(roomId, session.userId);
    const role = member?.roles?.find((item) => /^\d+$/.test(item.id));
    return role ? Number(role.id) : 0;
  } catch {
    return 0;
  }
}

function registerRoomCommand(ctx: Context) {
  const usage = ["Usage:", "/room bind owner/repo", "/room show", "/room unbind", "/room list"].join("\n");
  ctx
    .command("room <action:string> [repo:string]", "Manage this room's GitHub repo binding", { slash: true })
    .action(async ({ session }, action, repo) => {
      if (!session) return h.text(usage);
      const roomId = session.channelId || session.guildId;
      if (!roomId) return h.text("Cannot determine the room ID");
      const verb = (action ?? "").trim().toLowerCase();

      const isWrite = verb === "bind" || verb === "set" || verb === "unbind" || verb === "remove" || verb === "clear";
      if (isWrite && (await roomPowerLevel(session, roomId)) < ADMIN_POWER_LEVEL) {
        return h.text("Only room admins can bind or unbind a GitHub repo");
      }

      if (verb === "show" || verb === "get" || !verb) {
        const current = await getRoom(ctx, roomId);
        return h.text(current ? `This room is bound to ${current}` : "This room is not bound to any GitHub repo");
      }
      if (verb === "bind" || verb === "set") {
        const value = (repo ?? "").trim();
        if (!/^[\w.-]+\/[\w.-]+$/.test(value)) {
          return h.text(`Repo must be in owner/repo form, got ${JSON.stringify(value)}`);
        }
        const previous = await setRoom(ctx, roomId, value);
        return h.text(previous ? `Rebound this room from ${previous} to ${value}` : `Bound this room to ${value}`);
      }
      if (verb === "unbind" || verb === "remove" || verb === "clear") {
        const removed = await removeRoom(ctx, roomId);
        return h.text(removed ? "Unbound this room" : "This room is not bound to any GitHub repo");
      }
      if (verb === "list") {
        const rows = await listRooms(ctx);
        if (!rows.length) return h.text("No room bindings yet");
        return h.text(rows.map((row) => `${row.roomId} → ${row.repo}`).join("\n"));
      }
      return h.text(usage);
    });
}

const LLM_USAGE = [
  "Usage: /llm <duration>",
  DURATION_HINT,
  "Example: /llm 1h, /llm 30m, /llm 1d, /llm 2026-12-13 18:00",
].join("\n");

function registerLlmCommand(ctx: Context, config: Config) {
  const llm = config.llm ? new LlmClient(config.llm) : undefined;
  ctx
    .command("llm [duration:text]", "Summarize recent chat with an LLM and suggest issues", {
      captureQuote: false,
      slash: true,
    })
    .example("/llm 1h")
    .action(async ({ session }, content) => {
      if (!session) return h.text(LLM_USAGE);
      if (!llm) return h.text("LLM is not configured (missing llm.baseUrl / apiKey / model)");
      const roomId = session.channelId || session.guildId;
      if (!roomId) return h.text("Cannot determine the room ID");

      const raw = commandRemainder(sessionCommandText(session), strippedPrefix(session), "llm") || content || "";
      const parsed = parseDuration(raw || "1h");
      if (!parsed.ok) return h.text(`${parsed.error}\n\n${LLM_USAGE}`);

      const { lines, truncated } = await collectHistory(session.bot, roomId, parsed.since, {
        maxMessages: config.llm?.maxMessages ?? MAX_HISTORY_MESSAGES,
        skipMessageIds: session.messageId ? [session.messageId] : [],
        skipSenderId: session.selfId,
      });
      if (!lines.length) return h.text(`${parsed.label}: no messages to summarize`);

      try {
        const text = await llm.summarize({ roomLabel: roomId, sinceLabel: parsed.label, lines, truncated });
        const footer = [
          "",
          `${parsed.label}: ${lines.length} message${lines.length === 1 ? "" : "s"}${truncated ? " (truncated)" : ""}. The suggestions above are just ideas; a human decides whether to file an issue.`,
        ].join("\n");
        return [...markdownToElements(text), h.text(footer)];
      } catch (error) {
        ctx.logger("issuebot").warn("llm 总结失败：%s", errorText(error));
        return h.text(`LLM call failed: ${errorText(error)}`);
      }
    });
}

function registerHelpCommand(ctx: Context) {
  const inputFormats = [
    "/issue A short title",
    "/issue A short title (newline) description",
    '/issue "A title" "A description"',
  ];
  const generalHelp = () => {
    const lines = ["Available commands:"];
    for (const spec of ISSUE_COMMANDS) {
      const prefix = spec.titlePrefix ? ` (title is prefixed with ${spec.titlePrefix.trim()})` : "";
      lines.push(`  /${spec.name} — ${spec.description}${prefix}`);
    }
    lines.push("  /room bind owner/repo — Bind this room to a GitHub repo (stored in the database)");
    lines.push("  /llm <duration> — Summarize recent chat with an LLM and suggest issues (does not file issues itself)");
    lines.push("  /help [command] — Show available commands");
    lines.push("", ...inputFormats);
    lines.push("(/bug, /feat and /ux work the same way; their titles get a prefix automatically)");
    lines.push("", "/llm durations: 30m, 1h, 1d, 1h30m, or 2026-12-13 18:00");
    lines.push("", "Send /help <command> for detailed usage of a command");
    return lines.join("\n");
  };
  const commandHelp = (spec: IssueCommandSpec) => {
    const lines = [`/${spec.name} — ${spec.description}`];
    if (spec.titlePrefix) lines.push(`Titles are automatically prefixed with ${spec.titlePrefix.trimEnd()}`);
    lines.push("", "Usage:", ...inputFormats.map((line) => line.replace("/issue", `/${spec.name}`)));
    return lines.join("\n");
  };
  ctx.command("help [command:string]", "Show available commands", { slash: true }).action((_ctx, name) => {
    const spec = name
      ? ISSUE_COMMANDS.find((item) => item.name.toLowerCase() === name.toLowerCase().trim())
      : undefined;
    return h.text(spec ? commandHelp(spec) : generalHelp());
  });
}

// ---------------------------------------------------------------------------
// 平台 → GitHub：编辑原命令消息、回复 bot 消息
// ---------------------------------------------------------------------------

function registerEditEvent(ctx: Context) {
  ctx.on("message-updated", async (session) => {
    try {
      const roomId = session.channelId || session.guildId;
      const sourceEventId = session.messageId;
      if (!roomId || !sourceEventId) return;

      const mapping = await findIssueByMessage(ctx, roomId, sourceEventId);
      if (!mapping) return;

      // 只认原报题人本人的编辑
      const reporter = await reporterOf(ctx, roomId, sourceEventId);
      if (reporter.id && session.userId !== reporter.id) return;

      const spec = detectIssueCommand(session);
      if (!spec) {
        // 回复评论消息的编辑：查独立的 message_comment 映射，同步更新对应 GitHub 评论
        const commentMapping = await findCommentByMessage(ctx, roomId, sourceEventId);
        if (!commentMapping) return;
        const raw = sessionPlainText(session).trim();
        if (!raw) return;
        try {
          const comment = await ctx.github.updateComment(
            commentMapping.repo,
            commentMapping.commentId,
            commentFromSession(raw, {
              ...(displayName(session) ? { username: displayName(session) } : {}),
              ...(session.userId ? { userId: session.userId } : {}),
            }),
          );
          ctx.logger("issuebot").info("已同步评论编辑 %s#%s：%s", mapping.repo, mapping.issueNumber, comment.url);
          await session.send([
            h.text(`Synced edit to ${mapping.repo}#${mapping.issueNumber}${comment.url ? `\n${comment.url}` : ""}`),
          ]);
        } catch (error) {
          ctx.logger("issuebot").warn("更新评论失败：%s", errorText(error));
          await session.send([h.text(`Failed to update comment: ${errorText(error)}`)]);
        }
        return;
      }
      const parsed = await parseEditedIssue(spec, session, roomId, sourceEventId);
      if (typeof parsed === "string") return void (await session.send([h.text(parsed)]));

      try {
        const issue = await ctx.github.updateIssue(mapping.repo, mapping.issueNumber, parsed.title, parsed.body);
        ctx.logger("issuebot").info("已同步编辑 %s#%s：%s", mapping.repo, mapping.issueNumber, parsed.title);
        await session.send([
          h.text(`Synced edit to ${mapping.repo}#${mapping.issueNumber}${issue.url ? `\n${issue.url}` : ""}`),
        ]);
      } catch (error) {
        ctx.logger("issuebot").warn("更新 issue 失败：%s", errorText(error));
        await session.send([h.text(`Failed to update issue: ${errorText(error)}`)]);
      }
    } catch (error) {
      ctx.logger("issuebot").warn("处理消息编辑失败：%s", errorText(error));
    }
  });
}

function registerCommentBridge(ctx: Context) {
  ctx.middleware(async (session, next) => {
    const quoteId = session.quote?.id;
    const roomId = session.channelId || session.guildId;
    if (!quoteId || !roomId) return next();

    const mapping = await findIssueByMessage(ctx, roomId, quoteId);
    if (!mapping) return next();

    const raw = sessionPlainText(session).trim();
    if (!raw || raw.startsWith("/")) return next();

    try {
      const comment = await ctx.github.createComment(
        mapping.repo,
        mapping.issueNumber,
        commentFromSession(raw, {
          ...(displayName(session) ? { username: displayName(session) } : {}),
          ...(session.userId ? { userId: session.userId } : {}),
        }),
      );
      ownCommentIds.add(comment.id);
      // 回复消息映射到 issue（方便继续回复）；评论 id 存在独立的 message_comment 表
      if (session.messageId) {
        await linkMessageToIssue(ctx, roomId, session.messageId, mapping.repo, mapping.issueNumber);
        await linkMessageToComment(ctx, roomId, session.messageId, mapping.repo, comment.id);
      }
      ctx.logger("sync").info("已把群消息同步到 %s#%s", mapping.repo, mapping.issueNumber);
      return h.text(`Synced to ${mapping.repo}#${mapping.issueNumber}${comment.url ? `\n${comment.url}` : ""}`);
    } catch (error) {
      ctx.logger("sync").warn("发评论失败：%s", errorText(error));
      return h.text(`Sync failed: ${errorText(error)}`);
    }
  });
}

// ---------------------------------------------------------------------------
// GitHub → 平台：轮询（游标/状态在内存）
// ---------------------------------------------------------------------------

async function syncOnce(ctx: Context): Promise<number> {
  const links = await listMessageIssues(ctx);
  const ownLogin = await ctx.github.ownLogin().catch(() => undefined);
  let notified = 0;

  // issueKey -> 映射消息行（首行是原命令消息，用于引用和取报题人）
  const rowsByIssue = new Map<string, MessageIssueRow[]>();
  for (const row of links) {
    const key = issueKey(row.repo, row.issueNumber);
    const rows = rowsByIssue.get(key);
    if (rows) rows.push(row);
    else rowsByIssue.set(key, [row]);
  }
  const repos = [...new Set(links.map((row) => row.repo))];

  for (const repo of repos) {
    const startedAt = Date.now();
    let complete = true;
    // 多回退 60s 防时钟/更新延迟；重复事件靠 forwarded*Ids 去重
    const since = new Date((repoLastPolledAt.get(repo) ?? STARTED_AT) - 60_000).toISOString();
    const issueNumbers = new Set(
      links.filter((row) => row.repo === repo).map((row) => row.issueNumber),
    );
    const notifyFor = (number: number) => {
      const rows = rowsByIssue.get(issueKey(repo, number));
      const first = rows?.[0];
      if (!first) return undefined;
      return async (content: h[]): Promise<boolean> => {
        try {
          const noticeId = await sendToRoom(ctx, first.roomId, content);
          if (noticeId) await linkMessageToIssue(ctx, first.roomId, noticeId, repo, number);
          notified += 1;
          return true;
        } catch (error) {
          ctx.logger("sync").warn("通知 %s#%s 失败：%s", repo, number, errorText(error));
          return false;
        }
      };
    };

    // 评论：一次拉整个 repo 最近更新的评论
    let comments: Awaited<ReturnType<typeof ctx.github.listComments>> = [];
    try {
      comments = await ctx.github.listComments(repo, since);
    } catch (error) {
      complete = false;
      ctx.logger("sync").warn("拉取 %s 的评论失败：%s", repo, errorText(error));
    }
    for (const comment of comments) {
      const number = comment.issueNumber;
      if (!issueNumbers.has(number)) continue;
      if (forwardedCommentIds.has(comment.id)) continue;
      if (ownCommentIds.has(comment.id)) continue;
      if (ownLogin && comment.author === ownLogin) {
        forwardedCommentIds.add(comment.id);
        continue;
      }
      if (Date.parse(comment.createdAt) < STARTED_AT) {
        forwardedCommentIds.add(comment.id);
        continue;
      }
      const notify = notifyFor(number);
      if (!notify) continue;
      if (await notify(buildCommentNotification(number, comment, rowsByIssue.get(issueKey(repo, number))?.[0]?.messageId))) {
        forwardedCommentIds.add(comment.id);
        ctx.logger("sync").info("已转发 %s#%s 的评论 %s", repo, number, comment.url);
      }
    }

    // 状态事件：只对 since 之后有更新的 issue 拉 timeline，避免对全部历史 issue 逐个请求
    let snapshots: Awaited<ReturnType<typeof ctx.github.listIssues>> = [];
    try {
      snapshots = await ctx.github.listIssues(repo, since);
    } catch (error) {
      complete = false;
      ctx.logger("sync").warn("拉取 %s 的 issue 列表失败：%s", repo, errorText(error));
    }
    for (const snapshot of snapshots) {
      const number = snapshot.number;
      if (!issueNumbers.has(number)) continue;
      let events: IssueStateEvent[];
      try {
        events = await ctx.github.listIssueStateEvents(repo, number);
      } catch (error) {
        complete = false;
        ctx.logger("sync").warn("拉取 %s#%s 的事件失败：%s", repo, number, errorText(error));
        continue;
      }
      for (const event of events) {
        if (forwardedEventIds.has(event.id)) continue;
        if (ownLogin && event.actor === ownLogin) {
          forwardedEventIds.add(event.id);
          continue;
        }
        if (Date.parse(event.createdAt) < STARTED_AT) {
          forwardedEventIds.add(event.id);
          continue;
        }
        const notify = notifyFor(number);
        if (!notify) continue;
        if (await notify(buildStateNotification(snapshot, event, rowsByIssue.get(issueKey(repo, number))?.[0]?.messageId))) {
          forwardedEventIds.add(event.id);
          ctx.logger("sync").info("已转发 %s#%s 的 %s 事件", repo, number, event.type);
        }
      }
    }

    // 只有整轮拉取成功才推进 since，失败的下轮重试（去重集合保证不会重复通知）
    if (complete) repoLastPolledAt.set(repo, startedAt);
  }
  return notified;
}

function startPolling(ctx: Context, intervalSeconds: number): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const tick = async () => {
    if (stopped) return;
    try {
      await syncOnce(ctx);
    } catch (error) {
      ctx.logger("sync").warn("本轮同步失败：%s", errorText(error));
    }
    if (!stopped) timer = setTimeout(tick, intervalSeconds * 1000);
  };
  timer = setTimeout(tick, intervalSeconds * 1000);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

// ---------------------------------------------------------------------------
// 插件 apply
// ---------------------------------------------------------------------------

export function apply(ctx: Context, config: Config) {
  registerTables(ctx);
  registerIssueCommands(ctx);
  registerRoomCommand(ctx);
  registerLlmCommand(ctx, config);
  registerHelpCommand(ctx);
  registerEditEvent(ctx);
  registerCommentBridge(ctx);

  let stop: (() => void) | undefined;
  const interval = config.sync?.intervalSeconds ?? 30;
  ctx.on("ready", () => {
    ctx.logger("bot").info("github-issue-sync 已启动，评论同步 %s", interval > 0 ? `${interval}s` : "关闭");
    if (interval > 0) stop = startPolling(ctx, interval);
  });
  ctx.on("dispose", () => stop?.());
}
