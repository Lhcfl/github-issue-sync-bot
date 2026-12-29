import { readFile } from "node:fs/promises";
import path from "node:path";
import { Context } from "@koishijs/core";
import { HTTP } from "@koishijs/plugin-http";
import MatrixBot from "@lhcfl/adapter-matrix";
import SqliteDriver from "@koishijs/plugin-database-sqlite/lib/index.mjs";
import GithubService from "./plugins/github.ts";
import * as SyncPlugin from "./plugins/github-issue-sync.ts";

/**
 * 入口：读取配置，把插件组装起来并启动。
 *
 * 插件：
 * - HTTP / Matrix 适配器（Koishi 官方/社区插件）
 * - database（@koishijs/plugin-database-sqlite，现成的 SQLite 数据库插件）
 * - github（提供 ctx.github 服务）
 * - github-issue-sync（唯一的业务插件，双向同步）
 *
 * 配置校验由各插件的 Config schema 在 ctx.plugin() 加载时完成。
 */

const configPath = path.resolve(process.env.ISSUEBOT_CONFIG || "./config.json");
const raw = JSON.parse(await readFile(configPath, "utf8")) as Record<string, any>;

const ctx = new Context({ prefix: ["/"], prefixMode: "auto" });
ctx.baseDir = process.cwd();

ctx.plugin(HTTP);
ctx.plugin(SqliteDriver as never, { path: "data/issuebot.db" });
ctx.plugin(MatrixBot, raw.matrix);
ctx.plugin(GithubService, raw.github);
ctx.plugin(SyncPlugin, { llm: raw.llm, sync: raw.sync });

await ctx.start();
