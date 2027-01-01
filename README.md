# github-issue-sync-bot

Matrix 群里的 GitHub issue bot。在群里发 `/issue`、`/bug` 之类的命令就能建 issue，GitHub 上的评论和状态变化也会同步回群里。

用 Koishi 写，配合 `@lhcfl/adapter-matrix` 和官方 Octokit，数据放在 SQLite 里。

## 跑起来

需要 Node.js 24 或更高版本（直接跑 TypeScript，不用编译）。

```fish
git clone https://github.com/Lhcfl/github-issue-sync-bot.git
cd github-issue-sync-bot
pnpm install
```

把 `config.example.json` 复制成 `config.json`，填上自己的信息：

```json
{
  "matrix": {
    "homeserverUrl": "https://matrix.example.org",
    "accessToken": "syt_xxx_xxx",
    "autoJoin": true
  },
  "github": {
    "appId": "123456",
    "privateKeyPath": "./issuebot.private-key.pem"
  },
  "llm": {
    "baseUrl": "https://api.deepseek.com/v1",
    "apiKey": "sk-xxx",
    "model": "deepseek-chat"
  }
}
```

- `matrix` 填 Matrix bot 的 homeserver、access token，`autoJoin` 控制要不要自动接受邀请。
- `github` 可以二选一：用 GitHub App 就填 `appId` 和 `privateKeyPath`，用 Personal Access Token 就填 `token`。
- `llm` 是可选的，给 `/llm` 命令用，接口兼容 OpenAI。不配的话 `/llm` 用不了。
- 配置文件默认读 `./config.json`，也可以用环境变量 `ISSUEBOT_CONFIG` 指定别的路径。

`config.json` 和 `*.pem` 已经写进 `.gitignore`，权限记得设成 `600`。

然后直接启动：

```fish
pnpm start
```

会生成 `data/issuebot.db`，日志里看到 `bot github-issue-sync 已启动` 就说明起来了。

## 挂在 systemd 上

写一个 user service，比如 `~/.config/systemd/user/github-issue-sync-bot.service`：

```ini
[Unit]
Description=github-issue-sync-bot
After=network-online.target

[Service]
Type=simple
WorkingDirectory=%h/path/to/github-issue-sync-bot
ExecStart=/path/to/node src/main.ts
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
```

```fish
systemctl --user daemon-reload
systemctl --user enable --now github-issue-sync-bot
journalctl --user -u github-issue-sync-bot -f
```

如果机器要走代理，注意 Node 自带的 `fetch`（Octokit 底层用的就是它）不会读 `HTTP_PROXY` / `HTTPS_PROXY`，得在 `[Service]` 里加一句 `Environment=NODE_USE_ENV_PROXY=1`，再保证服务环境里确实有代理变量。不然日志里会看到 `Connect Timeout Error (attempted address: api.github.com:443)`。

## 怎么用

先在群里把房间和仓库绑定起来（需要房间管理员权限）：

```
/room bind owner/repo
/room show
/room unbind
```

然后就能建 issue 了：

```
/issue A short title
/bug Login fails on Safari
/feat Support dark mode
/ux Button alignment
```

`/llm 1h` 可以让模型总结最近一段时间的聊天，顺便建议一些 issue。

## 开发

```fish
pnpm typecheck
pnpm test
pnpm check
```
