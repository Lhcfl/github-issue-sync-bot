# AGENTS.md — github-issue-sync-bot

另外，如果仓库里存在 `AGENTS.local.md`，还需要额外查看它（本机私有信息，已 gitignore）。

Matrix 群里的 issue bot：Koishi + `@lhcfl/adapter-matrix` + 官方 Octokit + Koishi 数据库（JSON 文件存储）。

## 常用命令

```fish
pnpm install
pnpm typecheck        # tsc --noEmit
pnpm test             # node --test test/**/*.test.ts
pnpm start            # node src/main.ts（读 config.json）
pnpm migrate <old-dir>  # 从旧版 issuebot 迁移数据
```

## 硬性约束

- **不要手写 GitHub REST/JWT**：用 Octokit（`octokit` + `@octokit/auth-app`），入口统一在 `src/github/index.ts`。
- **不要把业务数据写进配置文件或手写 JSON 文件**：房间 ↔ 仓库、issue 关联、bot 评论 id 都在 Koishi 数据库（`src/db/index.ts` 的三张表）。配置文件只放身份/连接信息。
- **用 Koishi 的数据库插件读写**：不要直接读写 `data/database/jsondb/*.json`；数据库是 `koishi-plugin-database-jsondb`（实现 minato Driver），通过 `src/db/index.ts` 的 Store 访问。
- **只用 `@koishijs/core`，不 import `koishi` 伞包**：伞包 ESM 入口在 Node 下会崩。jsondb 插件内部 `require('koishi')`，所以 `koishi` 仍需作为依赖安装。
- **不要用 Bun**：`matrix-bot-sdk` 依赖 undici 的 `response.body.bytes()`。
- 源码里不能用 TS 的 `namespace` 和构造函数参数属性（Node 只有 strip-types）。
- `@matrix-org/matrix-sdk-crypto-nodejs` 固定 0.7.0（pnpm-workspace.yaml overrides），postinstall 从 GitHub 下 `.node` 二进制；网络不通时把旧项目的 `.node` 和对应 `.version` 文件放进 `node_modules/.pnpm/.../matrix-sdk-crypto-nodejs/`。

## Koishi / adapter 的坑

1. 回复一律用 `h.text(...)` 包一层，否则文本里的 `<命令>` 会被当元素树解析。
2. 入站内容先 `h.unescape()`；`session.content` 是元素树 `toString()`。
3. 分段读会话原文，不要读 argv（会丢换行）；用 `src/commands/parse.ts` 的 `commandRemainder()` + `sessionCommandText()`。
4. 命令声明要带 `slash: true`；带 `[content:text]` 参数时 `captureQuote: false`。
5. `session.channelId` / `session.guildId` 在 Matrix 里都等于 roomId。
6. 显示名走 `src/util/session.ts` 的 `displayName()`（`session.username` 在 Matrix 下会回落成 ID）。
7. 编辑消息事件是 `message-updated`，不是 middleware。

## 数据模型（`src/db/index.ts`）

- `room`：`roomId`（唯一）→ `repo`（`owner/repo`）
- `issue_link`：`(repo, number)` 唯一；`roomId`、`reporterId/Name`、`sourceEventId`（触发命令的原消息）、`noticeEventIds`（bot 通知消息 id 列表）、`lastCommentId`、`state`
- `own_comment`：bot 自己发到 GitHub 的评论 id（轮询跳过）

## 测试

- `node:test` + `node:assert/strict`
- 数据库测试用临时目录 + `mkdtemp`，真起 Koishi + jsondb 插件
- GitHub 测试用假 Octokit 对象，不打网络

## 密钥

`config.json` 和 `*.pem` 在 `.gitignore` 里，权限 `600`；不要把 token/key 打进日志或聊天。
