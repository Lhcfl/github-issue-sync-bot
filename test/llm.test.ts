import assert from "node:assert/strict";
import test from "node:test";
import { collectHistory, formatTime, markdownToElements, parseDuration } from "../src/lib/llm.ts";

test("parseDuration：相对与绝对时间", () => {
  const now = new Date("2026-12-13T12:00:00").getTime();
  const rel = parseDuration("1h30m", now);
  assert.equal(rel.ok, true);
  if (rel.ok) assert.equal(rel.since, now - 5_400_000);
  const abs = parseDuration("2026-12-13 10:00", now);
  assert.equal(abs.ok, true);
  if (abs.ok) assert.equal(abs.since, new Date("2026-12-13T10:00:00").getTime());
  assert.equal(parseDuration("nope", now).ok, false);
});

test("formatTime：YYYY-MM-DD HH:MM", () => {
  const ts = new Date(2026, 11, 13, 9, 5).getTime();
  assert.equal(formatTime(ts), "2026-12-13 09:05");
});

test("markdownToElements：标题、列表、行内样式与围栏代码块", () => {
  const elements = markdownToElements("## Summary\n\n- **粗** `代码`\n\n```ts\nconst a = 1\n```");
  const markup = elements.map((el) => el.toString()).join("");
  assert.match(markup, /Summary/);
  assert.match(markup, /• /);
  assert.match(markup, /<b>粗<\/b>/);
  assert.match(markup, /<code>代码<\/code>/);
  assert.match(markup, /<pre lang="ts">/);
});

test("collectHistory：按 since 截断、跳过指定消息与发送者，输出时间正序", async () => {
  const messages = [
    { id: "3", timestamp: 3000, user: { id: "u3", name: "c" }, elements: [{ type: "text", attrs: { content: "第三" } }] },
    { id: "2", timestamp: 2000, user: { id: "b", name: "b" }, elements: [{ type: "text", attrs: { content: "第二" } }] },
    { id: "1", timestamp: 1000, user: { id: "u1", name: "a" }, elements: [{ type: "text", attrs: { content: "第一" } }] },
  ];
  const source = {
    async getMessageList() {
      return { data: messages, next: undefined };
    },
  } as any;
  const result = await collectHistory(source, "!r", 1500, { skipMessageIds: ["3"], skipSenderId: "b" });
  assert.equal(result.lines.length, 0);
  const result2 = await collectHistory(source, "!r", 500, { skipMessageIds: ["3"], skipSenderId: "b" });
  assert.deepEqual(result2.lines.map((line) => line.text), ["第一"]);
});
