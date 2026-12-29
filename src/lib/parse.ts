import { h, type Session } from "@koishijs/core";

/** `/issue` 之后的文本 → title / description（支持单行、换行、引号三种写法）。 */

export interface IssueInput {
  title: string;
  description?: string;
}

const QUOTE_PAIRS: Record<string, string> = {
  '"': '"',
  "'": "'",
  "“": "”",
  "‘": "’",
  "「": "」",
  "『": "』",
};

function readQuoted(text: string): { value: string; rest: string } | undefined {
  const open = text[0];
  if (!open) return undefined;
  const close = QUOTE_PAIRS[open];
  if (!close || text.length < 2) return undefined;
  const end = text.indexOf(close, 1);
  if (end < 0) return undefined;
  return { value: text.slice(1, end), rest: text.slice(end + 1) };
}

export function splitIssueInput(raw: string): IssueInput | undefined {
  const text = raw.replace(/\r\n?/g, "\n").trim();
  if (!text) return undefined;

  const first = readQuoted(text);
  if (first) {
    const title = first.value.trim();
    let rest = first.rest.trim();
    if (!rest) return { title };
    const second = readQuoted(rest);
    if (second && !second.rest.trim()) rest = second.value.trim();
    return { title, description: rest };
  }

  const newline = text.indexOf("\n");
  if (newline >= 0) {
    const title = text.slice(0, newline).trim();
    const description = text.slice(newline + 1).trim();
    return description ? { title, description } : { title };
  }
  return { title: text };
}

/** 从会话原文里抠出命令词后面的部分（走原文，保留换行） */
export function commandRemainder(content: string, prefix = "", command = "issue"): string {
  let text = content.replace(/\r\n?/g, "\n");
  if (prefix && text.startsWith(prefix)) text = text.slice(prefix.length);
  text = text.replace(/^\s+/, "").replace(/^(?:<at[^>]*\/>\s*)+/i, "");
  const match = new RegExp(`^${command}(?=\\s|$)`, "i").exec(text);
  if (match) return text.slice(match[0].length).trimStart();
  const space = text.search(/\s/);
  return space < 0 ? "" : text.slice(space + 1).trimStart();
}

export function withTitlePrefix(title: string, prefix?: string): string {
  return prefix ? `${prefix}${title}` : title;
}

/** 给 # 频道补前缀（标签名本身可能已带前缀，不重复加） */
function formatMention(prefix: string, label: unknown): string {
  const text = String(label ?? "");
  if (!text) return prefix;
  return text.startsWith(prefix) ? text : `${prefix}${text}`;
}

/**
 * 防止 GitHub 把 `@name` 解析成真实用户提及：把 @ 放进 code 里，
 * 整个提及加粗作为一个整体显示。
 */
function formatGitHubMention(name: string): string {
  const text = name.startsWith("@") ? name.slice(1) : name;
  return `**<code>@</code>${text}**`;
}

/** 纯文本里的 `@username` 同样可能被 GitHub 误当成提及 */
export function escapeGitHubMentions(text: string): string {
  return text.replace(/(?<![A-Za-z0-9_])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))/g, (_match, name: string) =>
    formatGitHubMention(name),
  );
}

/**
 * Satori 的 h.parse 会删掉标签边界处单独成行的换行（pretty markup 归一化），
 * 但 Matrix 的换行是真实内容，解析前先用占位符保护起来。
 */
const NEWLINE_PLACEHOLDER = "\uE000";
const decodeNewlines = (text: string) => text.replaceAll(NEWLINE_PLACEHOLDER, "\n");

/** 元素 → GitHub Markdown（递归返回字符串，不靠累加器参数） */
function elementToMarkdown(element: h): string {
  const children = element.children ?? [];
  const inner = () => children.map(elementToMarkdown).join("");

  switch (element.type) {
    case "text":
      return escapeGitHubMentions(decodeNewlines(String(element.attrs.content ?? "")));
    case "br":
      return "\n";
    case "b":
    case "strong":
      return `**${inner()}**`;
    case "i":
    case "em":
      return `*${inner()}*`;
    case "s":
    case "del":
      return `~~${inner()}~~`;
    case "code":
      return `\`${children.map((child) => decodeNewlines(String(child.attrs?.content ?? ""))).join("")}\``;
    case "codeblock": {
      const lang = String(element.attrs?.lang ?? "");
      const body = children.map((child) => decodeNewlines(String(child.attrs?.content ?? ""))).join("");
      return `\`\`\`${lang}\n${body}\n\`\`\``;
    }
    case "a": {
      const label = inner();
      const href = String(element.attrs?.href ?? "");
      return label ? `[${label}](${href})` : href;
    }
    case "at":
      return formatGitHubMention(decodeNewlines(String(element.attrs.name ?? element.attrs.id ?? "")));
    case "sharp":
    case "channel":
      return formatMention("#", element.attrs.name ?? element.attrs.id);
    case "emoji":
      return `:${element.attrs.name ?? element.attrs.id ?? ""}:`;
    case "quote":
      return "";
    case "img":
    case "image":
      return "[image]";
    case "audio":
    case "record":
      return "[voice]";
    case "video":
      return "[video]";
    case "file":
      return `[file${element.attrs.title ? ` ${element.attrs.title}` : ""}]`;
    default:
      return inner();
  }
}

/** Satori 元素串 → GitHub Markdown（用于发到 issue 标题/正文/评论） */
export function markupToMarkdown(markup: string): string {
  const protectedMarkup = markup.replaceAll("\n", NEWLINE_PLACEHOLDER);
  return h.parse(protectedMarkup).map(elementToMarkdown).join("");
}

function sessionMarkup(session: Session): string {
  const message = (session.event as { message?: { content?: string } } | undefined)?.message;
  if (typeof message?.content === "string") return message.content;
  const stripped = (session as unknown as { stripped?: { content?: string } }).stripped;
  return stripped?.content ?? session.content ?? "";
}

export function sessionPlainText(session: Session): string {
  return markupToMarkdown(sessionMarkup(session));
}

export function sessionCommandText(session: Session): string {
  const markup = sessionMarkup(session).replace(/^\s*(?:<at\b[^>]*\/>\s*)+/i, "");
  return markupToMarkdown(markup);
}

/** koishi 解析出的前缀（'/'，走 @bot 触发时为空串） */
export function strippedPrefix(session: Session): string {
  const stripped = (session as unknown as { stripped?: { prefix?: string | null } }).stripped;
  return stripped?.prefix ?? "";
}

/** 发送者显示名：Matrix 下 session.username 会回落成 ID，真正的名字在 author/event.user */
export function displayName(session: Session): string | undefined {
  const candidates = [
    (session as unknown as { author?: { name?: string; nick?: string } }).author,
    session.event?.message?.user,
    session.event?.user,
  ];
  for (const user of candidates) {
    const name = user?.name ?? user?.nick;
    if (name && name !== session.userId) return name;
  }
  const username = (session as unknown as { username?: string }).username;
  return username && username !== session.userId ? username : undefined;
}
