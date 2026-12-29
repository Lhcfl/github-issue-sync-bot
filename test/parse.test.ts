import assert from "node:assert/strict";
import test from "node:test";
import {
  commandRemainder,
  displayName,
  markupToMarkdown,
  sessionCommandText,
  splitIssueInput,
  withTitlePrefix,
} from "../src/lib/parse.ts";

test("splitIssueInput：单行、换行、引号三种写法", () => {
  assert.deepEqual(splitIssueInput("一句话"), { title: "一句话" });
  assert.deepEqual(splitIssueInput("标题\n描述\n第二行"), { title: "标题", description: "描述\n第二行" });
  assert.deepEqual(splitIssueInput('"标题" "描述"'), { title: "标题", description: "描述" });
  assert.deepEqual(splitIssueInput("「标题」「描述」"), { title: "标题", description: "描述" });
  assert.deepEqual(splitIssueInput('"标题" 描述'), { title: "标题", description: "描述" });
  assert.equal(splitIssueInput("   "), undefined);
});

test("commandRemainder：剥掉前缀和命令词，保留换行与 @bot 触发形式", () => {
  assert.equal(commandRemainder("/issue 标题\n描述", "/", "issue"), "标题\n描述");
  assert.equal(commandRemainder("issue 标题", "", "issue"), "标题");
  assert.equal(commandRemainder('<at id="@bot:x"/> /bug 崩溃', "/", "bug"), "崩溃");
  assert.equal(commandRemainder("/llm 1h", "/", "llm"), "1h");
});

test("withTitlePrefix：加类型前缀", () => {
  assert.equal(withTitlePrefix("登录失败"), "登录失败");
  assert.equal(withTitlePrefix("登录失败", "bug: "), "bug: 登录失败");
});

test("markupToMarkdown：把 Satori 元素转成 GitHub Markdown", () => {
  const markup = '/issue 标题 <b>粗</b> <i>斜</i> <code>a+b</code> <a href="https://x">链接</a><br/>第二行 <at id="@a:b" name="alice"/>';
  assert.equal(
    markupToMarkdown(markup),
    "/issue 标题 **粗** *斜* `a+b` [链接](https://x)\n第二行 **<code>@</code>alice**",
  );
});

test("markupToMarkdown：保留标签旁的真实换行（Matrix 的 <br/> 换行）", () => {
  const markup = '/issue test\n<at id="@nil:example.org" name="Nil Carulia"/> test';
  assert.equal(markupToMarkdown(markup), "/issue test\n**<code>@</code>Nil Carulia** test");
  assert.equal(splitIssueInput(commandRemainder(markupToMarkdown(markup), "/", "issue"))?.title, "test");
  assert.equal(markupToMarkdown("<b>x</b>\ny"), "**x**\ny");
});

test("markupToMarkdown：转义 @ 提及，避免 GitHub 误 @ 到别人", () => {
  assert.equal(markupToMarkdown('<at id="@nil:example.org" name="Nil Carulia"/>'), "**<code>@</code>Nil Carulia**");
  assert.equal(markupToMarkdown("hi @foo-bar and mail a@b.com"), "hi **<code>@</code>foo-bar** and mail a@b.com");
});

test("markupToMarkdown：代码块、删除线、引用和资源占位", () => {
  assert.equal(markupToMarkdown("<s>旧</s>"), "~~旧~~");
  assert.equal(markupToMarkdown("<codeblock lang=\"ts\">const a = 1</codeblock>"), "```ts\nconst a = 1\n```");
  assert.equal(markupToMarkdown("<quote id=\"$q\">引用</quote>正文"), "正文");
  assert.equal(markupToMarkdown("<img src=\"x\"/>"), "[image]");
});

test("sessionCommandText：优先 event.message.content，并去掉开头 @bot", () => {
  const session = {
    content: "/issue 标题",
    event: { message: { content: '/issue 标题 <at id="@bot:x"/>' } },
  } as any;
  assert.equal(sessionCommandText(session), "/issue 标题 **<code>@</code>bot:x**");
});

test("displayName：Matrix 显示名优先，跳过与 userId 相同的回落名", () => {
  const session = {
    userId: "@a:x",
    username: "@a:x",
    event: { message: { user: { name: "Alice" } } },
  } as any;
  assert.equal(displayName(session), "Alice");
  assert.equal(displayName({ userId: "@a:x", username: "@a:x" } as any), undefined);
});
