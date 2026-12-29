import { readFile } from "node:fs/promises";
import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "octokit";
import { Context, Schema, Service } from "@koishijs/core";

/**
 * GitHub 服务插件：用官方 Octokit 封装 issue 相关操作，通过 `ctx.github` 提供给其它插件。
 *
 * 配置二选一：
 * - PAT：`{ token }`
 * - GitHub App：`{ appId, privateKeyPath, installationId? }`
 */

export interface Config {
  token?: string;
  appId?: string;
  privateKeyPath?: string;
  installationId?: string;
}

export interface CreatedIssue {
  number: number;
  url: string;
}

export interface IssueComment {
  id: number;
  issueNumber: number;
  body: string;
  author: string;
  url: string;
  createdAt: string;
}

export interface IssueSnapshot {
  number: number;
  state: "open" | "closed";
  title: string;
  url: string;
  closedBy?: string;
  stateReason?: string;
}

export interface IssueStateEvent {
  id: number;
  issueNumber: number;
  type: "closed" | "reopened";
  actor: string;
  createdAt: string;
  stateReason?: string;
}

const tokenSchema = Schema.object({
  token: Schema.string().required().description("Personal Access Token"),
}).description("PAT");

const appSchema = Schema.object({
  appId: Schema.string().required().description("GitHub App ID"),
  privateKeyPath: Schema.string().required().description("PEM 私钥路径"),
  installationId: Schema.string().description("强制指定 installation（一般留空）"),
}).description("GitHub App");

/** 固定 GitHub REST API 版本，避免 GitHub 以 deprecation 响应头提示「未指定版本」 */
const API_HEADERS = { headers: { "x-github-api-version": "2022-11-28" } } as const;

export function splitRepo(project: string): { owner: string; repo: string } {
  const [owner, repo, ...rest] = project.split("/");
  if (!owner || !repo || rest.length) throw new Error(`Not in owner/repo form: ${project}`);
  return { owner, repo };
}

export default class GithubService extends Service<Config> {
  static inject = ["logger"];
  static Config = Schema.union([tokenSchema, appSchema]);

  private base?: Octokit;
  private appOctokit?: Octokit;
  private privateKey?: string;
  private readonly installationClients = new Map<string, Octokit>();

  constructor(ctx: Context, config: Config) {
    super(ctx, "github");
    this.config = config;
  }

  protected async start() {
    const { token, appId, privateKeyPath } = this.config;
    const hasApp = Boolean(appId || privateKeyPath);
    if (token && hasApp) throw new Error("github：token 与 appId/privateKeyPath 只能二选一");
    if (!token && !hasApp) throw new Error("github：需要 token，或 appId + privateKeyPath");

    if (token) {
      this.base = new Octokit({ auth: token, ...API_HEADERS });
    } else {
      if (!appId || !privateKeyPath) throw new Error("github：App 需要 appId 和 privateKeyPath");
      this.privateKey = await readFile(privateKeyPath, "utf8");
      this.appOctokit = new Octokit({
        authStrategy: createAppAuth,
        auth: { appId, privateKey: this.privateKey },
        ...API_HEADERS,
      });
    }
    this.ctx.logger("github").info("GitHub 服务已启动");
  }

  private async octokitFor(project: string): Promise<Octokit> {
    if (this.base) return this.base;
    const { owner, repo } = splitRepo(project);
    const appId = this.config.appId!;
    const privateKey = this.privateKey!;

    const key = this.config.installationId ? `id:${this.config.installationId}` : `owner:${owner}`;
    const cached = this.installationClients.get(key);
    if (cached) return cached;

    let installationId = this.config.installationId;
    if (!installationId) {
      const { data } = await this.appOctokit!.rest.apps.getRepoInstallation({ owner, repo });
      installationId = String(data.id);
    }
    const octokit = new Octokit({
      authStrategy: createAppAuth,
      auth: { appId, privateKey, installationId },
      ...API_HEADERS,
    });
    this.installationClients.set(key, octokit);
    return octokit;
  }

  /** 当前 GitHub 身份（用于识别 bot 自己发的评论） */
  async ownLogin(): Promise<string> {
    const octokit = this.base ?? this.appOctokit;
    if (!octokit) throw new Error("GitHub 服务尚未就绪");
    const { data } = await octokit.rest.users.getAuthenticated();
    return data.login;
  }

  async createIssue(project: string, title: string, body: string, labels?: string[]): Promise<CreatedIssue> {
    const { owner, repo } = splitRepo(project);
    const octokit = await this.octokitFor(project);
    const { data } = await octokit.rest.issues.create({
      owner,
      repo,
      title,
      body,
      ...(labels?.length ? { labels } : {}),
    });
    return { number: data.number, url: data.html_url };
  }

  async updateIssue(project: string, issueNumber: number, title: string, body: string): Promise<CreatedIssue> {
    const { owner, repo } = splitRepo(project);
    const octokit = await this.octokitFor(project);
    const { data } = await octokit.rest.issues.update({ owner, repo, issue_number: issueNumber, title, body });
    return { number: data.number, url: data.html_url };
  }

  async listComments(project: string, since?: string): Promise<IssueComment[]> {
    const { owner, repo } = splitRepo(project);
    const octokit = await this.octokitFor(project);
    const comments = await octokit.paginate(octokit.rest.issues.listCommentsForRepo, {
      owner,
      repo,
      per_page: 100,
      ...(since ? { since } : {}),
    });
    return comments.map((comment) => ({
      id: Number(comment.id),
      issueNumber: Number(String(comment.issue_url ?? "").split("/").pop()),
      body: String(comment.body ?? ""),
      author: String(comment.user?.login ?? "unknown"),
      url: String(comment.html_url ?? ""),
      createdAt: String(comment.created_at ?? ""),
    }));
  }

  /** 拉取 issue 的关闭/重开事件（timeline API，禁止靠轮询当前 state 猜测变化） */
  async listIssueStateEvents(project: string, issueNumber: number): Promise<IssueStateEvent[]> {
    const { owner, repo } = splitRepo(project);
    const octokit = await this.octokitFor(project);
    const events = await octokit.paginate(octokit.rest.issues.listEventsForTimeline, {
      owner,
      repo,
      issue_number: issueNumber,
      per_page: 100,
    });
    const result: IssueStateEvent[] = [];
    for (const event of events) {
      const raw = event as {
        id?: number;
        event?: string;
        actor?: { login?: string } | null;
        created_at?: string;
        state_reason?: string | null;
      };
      if (raw.event !== "closed" && raw.event !== "reopened") continue;
      if (raw.id === undefined) continue;
      result.push({
        id: Number(raw.id),
        issueNumber,
        type: raw.event,
        actor: raw.actor?.login ?? "unknown",
        createdAt: raw.created_at ?? "",
        ...(raw.state_reason ? { stateReason: raw.state_reason } : {}),
      });
    }
    return result;
  }

  async listIssues(project: string, since?: string): Promise<IssueSnapshot[]> {
    const { owner, repo } = splitRepo(project);
    const octokit = await this.octokitFor(project);
    const issues = await octokit.paginate(octokit.rest.issues.listForRepo, {
      owner,
      repo,
      state: "all",
      per_page: 100,
      ...(since ? { since } : {}),
    });
    return issues
      .filter((issue) => !issue.pull_request)
      .map((issue) => ({
        number: Number(issue.number),
        state: issue.state === "closed" ? ("closed" as const) : ("open" as const),
        title: String(issue.title ?? ""),
        url: String(issue.html_url ?? ""),
        ...(issue.closed_by?.login ? { closedBy: String(issue.closed_by.login) } : {}),
        ...(issue.state_reason ? { stateReason: String(issue.state_reason) } : {}),
      }));
  }

  async updateComment(project: string, commentId: number, body: string): Promise<{ id: number; url: string }> {
    const { owner, repo } = splitRepo(project);
    const octokit = await this.octokitFor(project);
    const { data } = await octokit.rest.issues.updateComment({
      owner,
      repo,
      comment_id: commentId,
      body,
    });
    return { id: Number(data.id), url: String(data.html_url ?? "") };
  }

  async createComment(project: string, issueNumber: number, body: string): Promise<{ id: number; url: string }> {
    const { owner, repo } = splitRepo(project);
    const octokit = await this.octokitFor(project);
    const { data } = await octokit.rest.issues.createComment({
      owner,
      repo,
      issue_number: issueNumber,
      body,
    });
    return { id: Number(data.id), url: String(data.html_url ?? "") };
  }
}

declare module "@koishijs/core" {
  interface Context {
    github: GithubService;
  }
}
