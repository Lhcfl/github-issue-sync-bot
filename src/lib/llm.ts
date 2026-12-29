import { h, type Session, type Universal } from "@koishijs/core";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, type LanguageModel } from "ai";

/** `/llm` 的时间段解析、历史抓取、markdown 渲染与模型调用。 */

export const MAX_HISTORY_MESSAGES = 500;

export interface HistoryLine {
  timestamp: number;
  sender: string;
  text: string;
}

export type DurationParse = { ok: true; since: number; label: string } | { ok: false; error: string };

export const DURATION_HINT = "Duration format: `30m`, `1h`, `1d`, `1h30m`, or `2026-12-13 18:00`";

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatTime(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };
const RELATIVE_PATTERN = /^(?:\d+[mhdw])+$/;
const ABSOLUTE_PATTERN = /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?$/;

export function parseDuration(input: string, now = Date.now()): DurationParse {
  const text = input.trim();
  if (!text) return { ok: false, error: "Missing duration" };

  if (RELATIVE_PATTERN.test(text)) {
    const parts = text.match(/\d+[mhdw]/g) ?? [];
    let total = 0;
    for (const part of parts) total += Number(part.slice(0, -1)) * (UNIT_MS[part.slice(-1)] ?? 0);
    if (total <= 0) return { ok: false, error: `Duration must be greater than 0: ${text}` };
    return { ok: true, since: now - total, label: `Last ${text}` };
  }

  if (ABSOLUTE_PATTERN.test(text)) {
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
    const timestamp = dateOnly
      ? new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3])).getTime()
      : new Date(text.replace(" ", "T")).getTime();
    if (Number.isNaN(timestamp)) return { ok: false, error: `Unrecognized time: ${text}` };
    if (timestamp > now) return { ok: false, error: `Time is in the future: ${text}` };
    return { ok: true, since: timestamp, label: `Since ${formatTime(timestamp)}` };
  }

  return { ok: false, error: `Unrecognized duration: ${text}` };
}

function elementText(element: h | string): string {
  if (typeof element === "string") return element;
  switch (element.type) {
    case "text":
      return String(element.attrs.content ?? "");
    case "br":
      return "\n";
    case "at":
      return `@${element.attrs.name ?? element.attrs.id ?? ""}`;
    case "sharp":
    case "channel":
      return `#${element.attrs.name ?? element.attrs.id ?? ""}`;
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
      return (element.children ?? []).map(elementText).join("");
  }
}

export function messageText(message: Universal.Message): string {
  const text = (message.elements ?? []).map(elementText).join("").trim();
  return text || (message.content ? h.unescape(message.content).trim() : "");
}

export interface HistoryResult {
  lines: HistoryLine[];
  truncated: boolean;
}

export interface CollectOptions {
  maxMessages?: number;
  skipMessageIds?: string[];
  skipSenderId?: string;
}

interface MessageSource {
  getMessageList(
    channelId: string,
    next?: string,
    direction?: Universal.Direction,
    limit?: number,
    order?: Universal.Order,
  ): Promise<Universal.BidiList<Universal.Message>>;
}

export async function collectHistory(
  source: MessageSource,
  roomId: string,
  since: number,
  options: CollectOptions = {},
): Promise<HistoryResult> {
  const maxMessages = Math.min(options.maxMessages ?? MAX_HISTORY_MESSAGES, MAX_HISTORY_MESSAGES);
  const skipIds = new Set(options.skipMessageIds ?? []);
  const picked: Universal.Message[] = [];
  let cursor: string | undefined;
  let truncated = false;

  while (picked.length < maxMessages) {
    const page = await source.getMessageList(roomId, cursor, "before", 100, "desc");
    if (!page.data?.length) break;
    let reachedOlder = false;
    let index = 0;
    for (; index < page.data.length; index++) {
      const message = page.data[index] as Universal.Message | undefined;
      if (!message) continue;
      if ((message.timestamp ?? 0) < since) {
        reachedOlder = true;
        break;
      }
      if (message.id && skipIds.has(message.id)) continue;
      if (options.skipSenderId && message.user?.id === options.skipSenderId) continue;
      if (picked.length >= maxMessages) break;
      picked.push(message);
    }
    if (reachedOlder) break;
    if (picked.length >= maxMessages && (index < page.data.length || page.next)) {
      truncated = true;
      break;
    }
    cursor = page.next;
    if (!cursor) break;
  }

  picked.reverse();
  const lines: HistoryLine[] = [];
  let chars = 0;
  let budgetHit = false;
  for (let index = picked.length - 1; index >= 0; index--) {
    const message = picked[index]!;
    const text = messageText(message);
    if (!text) continue;
    const sender = message.user?.name ?? message.user?.id ?? "unknown";
    const cost = text.length + sender.length + 8;
    if (chars + cost > 40_000) {
      budgetHit = true;
      break;
    }
    chars += cost;
    lines.unshift({ timestamp: message.timestamp ?? 0, sender, text });
  }
  return { lines, truncated: truncated || budgetHit };
}

const INLINE_PATTERN =
  /(\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\*[^*\n]+\*|_[^_\n]+_|`[^`\n]+`|\[[^\]\n]+\]\([^)\s]+\))/g;

export function parseInline(text: string): h[] {
  const elements: h[] = [];
  let lastIndex = 0;
  for (const match of text.matchAll(INLINE_PATTERN)) {
    const token = match[0];
    const index = match.index ?? 0;
    if (index > lastIndex) elements.push(h.text(text.slice(lastIndex, index)));
    lastIndex = index + token.length;
    const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(token);
    if (link) elements.push(h("a", { href: link[2]! }, [h.text(link[1]!)]));
    else if (token.startsWith("**") || token.startsWith("__")) elements.push(h("b", parseInline(token.slice(2, -2))));
    else if (token.startsWith("~~")) elements.push(h("s", parseInline(token.slice(2, -2))));
    else if (token.startsWith("`")) elements.push(h("code", [h.text(token.slice(1, -1))]));
    else elements.push(h("i", parseInline(token.slice(1, -1))));
  }
  if (lastIndex < text.length) elements.push(h.text(text.slice(lastIndex)));
  return elements;
}

function parseLine(line: string): h[] {
  const heading = /^\s*(#{1,6})\s+(.*)$/.exec(line);
  if (heading) return [h("b", parseInline(heading[2]!.trim()))];
  const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
  if (bullet) return [h.text(`${bullet[1]!}• `), ...parseInline(bullet[2]!)];
  const ordered = /^(\s*)(\d+)\.\s+(.*)$/.exec(line);
  if (ordered) return [h.text(`${ordered[1]!}${ordered[2]!}. `), ...parseInline(ordered[3]!)];
  const quote = /^\s*>\s?(.*)$/.exec(line);
  if (quote) return [h.text("▎ "), ...parseInline(quote[1]!)];
  const rule = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.exec(line);
  if (rule) return [h.text("———")];
  return parseInline(line);
}

export function markdownToElements(markdown: string): h[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const elements: h[] = [];
  let buffer: string[] = [];
  let fence: string[] | undefined;
  let fenceLang: string | undefined;

  const flushText = () => {
    if (!buffer.length) return;
    const pending = buffer;
    buffer = [];
    if (!pending.join("").trim()) return;
    pending.forEach((line, index) => {
      if (index > 0) elements.push(h.text("\n"));
      elements.push(...parseLine(line));
    });
  };

  for (const line of lines) {
    if (fence) {
      if (line.trim().startsWith("```")) {
        flushText();
        const code = fence.join("\n");
        elements.push(
          fenceLang
            ? h("pre", { lang: fenceLang }, [h("code", [h.text(code)])])
            : h("pre", [h("code", [h.text(code)])]),
        );
        fence = undefined;
        fenceLang = undefined;
        continue;
      }
      fence.push(line);
      continue;
    }
    const open = /^\s*```(\w*)\s*$/.exec(line);
    if (open) {
      flushText();
      fence = [];
      fenceLang = open[1] || undefined;
      continue;
    }
    buffer.push(line);
  }
  if (fence) buffer.push("```", ...fence);
  flushText();
  return elements;
}

export interface PromptInput {
  roomLabel: string;
  sinceLabel: string;
  lines: HistoryLine[];
  truncated: boolean;
}

export const SYSTEM_PROMPT = `You are a chat log analysis assistant helping a team find GitHub-worthy issues in Matrix group chat.

You will receive a chat log (time, sender, content). Please:

1. Summarize in at most 300 characters what people were discussing and where they got stuck.
2. Find at most 5 issues from the log that are worth filing. Only use what actually appears in the log; do not invent anything or pad the list.
3. For each issue, provide a \`/issue\` command that can be pasted directly into the room: the first line is the title, the remaining lines are the body (symptom, expected behavior, and which message it came from).

Write the summary and issue descriptions in the same language as the chat log. Follow the exact markdown structure below, with no other sections and no preamble or closing remarks:

## Summary

(a summary of at most 300 characters)

## Suggested issues

- (one sentence describing the problem)

\`\`\`markdown
/issue (title)
(body)
\`\`\`

- (description of the next problem)

\`\`\`markdown
/issue (title)
(body)
\`\`\`

If nothing in the log is worth filing, output only the "## Summary" section, then "## Suggested issues" with "- None" below it.`;

export function buildPrompt(input: PromptInput): string {
  const header = [
    `Room: ${input.roomLabel}`,
    `Time range: ${input.sinceLabel}`,
    `Messages: ${input.lines.length}${input.truncated ? " (truncated, only newer messages included)" : ""}`,
  ].join("\n");
  const body = input.lines.map((line) => `[${formatTime(line.timestamp)}] ${line.sender}: ${line.text}`).join("\n");
  return `${header}\n\n--- chat log start ---\n${body}\n--- chat log end ---`;
}

export class LlmClient {
  private readonly options: { baseUrl: string; apiKey: string; model: string };
  private cachedModel?: LanguageModel;

  constructor(options: { baseUrl: string; apiKey: string; model: string }) {
    this.options = options;
  }

  private model(): LanguageModel {
    if (!this.cachedModel) {
      this.cachedModel = createOpenAICompatible({
        name: "issuebot",
        baseURL: this.options.baseUrl,
        apiKey: this.options.apiKey,
      }).chatModel(this.options.model);
    }
    return this.cachedModel;
  }

  async summarize(input: PromptInput): Promise<string> {
    const result = await generateText({
      model: this.model(),
      system: SYSTEM_PROMPT,
      prompt: buildPrompt(input),
      temperature: 0.3,
    });
    return result.text.trim();
  }
}

export type { Session };
