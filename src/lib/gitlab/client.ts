/**
 * GitLab REST API client for the Phase 2 build orchestrator.
 *
 * Scope (all the orchestrator needs from GitLab):
 *   - resolve / create per-implementer subgroup under the configured parent
 *     (default `OpenG2P/g2p-advisor`)
 *   - create the two projects (`<mnemonic>-extension`, `<mnemonic>-deployment`)
 *     as private with default branch `develop`
 *   - add the implementer as a Developer on each project (by email invitation)
 *   - poll the latest pipeline on `develop` until it terminates, returning a
 *     URL the implementer can click on failure
 *   - verify that every expected image tag is present in the deployment
 *     project's Container Registry
 *
 * NOT in scope here:
 *   - `git push` itself — the orchestrator runs the git CLI directly with a
 *     token-injected remote URL. Doing pushes through the API would mean
 *     uploading files one-by-one which is impractical for the ~100 file count
 *     of a generated extension.
 *
 * Auth: a PAT or group access token in `GITLAB_TOKEN` with `api`,
 *       `read_repository`, `write_repository`, and `read_registry` scopes,
 *       owning at least Maintainer on the parent group.
 *
 * Configuration:
 *   GITLAB_TOKEN          (required)
 *   GITLAB_API_URL        (default: https://gitlab.com/api/v4)
 *   GITLAB_PARENT_GROUP   (default: openg2p/g2p-advisor)
 *   GITLAB_REGISTRY_HOST  (default: registry.gitlab.com)
 *
 * The expected pipeline + image catalogue per build is fixed by the
 * Farmer-Registry-derived deployment shape (see docs/farmer-registry-audit.md
 * §3 / §6). The orchestrator passes the explicit list when calling
 * `verifyExpectedImages` rather than the client hard-coding it.
 */

import "server-only";

const DEFAULT_API_URL = "https://gitlab.com/api/v4";
const DEFAULT_PARENT_GROUP = "openg2p/g2p-advisor";
const DEFAULT_REGISTRY_HOST = "registry.gitlab.com";

const DEVELOPER_ACCESS_LEVEL = 30;

export interface GitLabConfig {
  apiUrl: string;
  token: string;
  parentGroup: string;
  registryHost: string;
}

export interface GitLabGroup {
  id: number;
  full_path: string;
  web_url: string;
}

export interface GitLabProject {
  id: number;
  name: string;
  path_with_namespace: string;
  web_url: string;
  ssh_url_to_repo: string;
  http_url_to_repo: string;
  default_branch: string | null;
  container_registry_enabled: boolean;
  /** ISO timestamp set by GitLab when the project is queued for deletion. */
  marked_for_deletion_at?: string | null;
  /** Same signal, set on some endpoints. */
  marked_for_deletion_on?: string | null;
}

export interface GitLabPipeline {
  id: number;
  iid: number;
  ref: string;
  sha: string;
  status: "created" | "waiting_for_resource" | "preparing" | "pending" | "running"
        | "success" | "failed" | "canceled" | "skipped" | "manual" | "scheduled";
  web_url: string;
  created_at: string;
  updated_at: string;
}

export interface GitLabRegistryRepository {
  id: number;
  name: string;
  path: string;            // e.g. "openg2p/g2p-advisor/foo/health-worker-deployment/staff-portal-api"
  location: string;        // full image reference (registry.gitlab.com/...)
  tags?: GitLabRegistryTag[];
}

export interface GitLabRegistryTag {
  name: string;            // e.g. "develop"
  path: string;            // e.g. ".../staff-portal-api:develop"
  location: string;
}

export interface ExpectedImage {
  /** Last segment of the registry path, e.g. "staff-portal-api". */
  name: string;
  /** Tag to verify (default `develop`). */
  tag?: string;
}

export class GitLabError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly path: string,
    public readonly body: unknown,
  ) {
    super(`${message} [HTTP ${status} ${path}]`);
    this.name = "GitLabError";
  }
}

function loadConfig(): GitLabConfig {
  const token = process.env.GITLAB_TOKEN;
  if (!token) {
    throw new Error(
      "GITLAB_TOKEN is not set. Required for Phase 2 build orchestration. " +
        "Generate a PAT or group access token with api / read_repository / " +
        "write_repository / read_registry scopes and at least Maintainer on " +
        "the parent group.",
    );
  }
  return {
    apiUrl: (process.env.GITLAB_API_URL ?? DEFAULT_API_URL).replace(/\/+$/, ""),
    token,
    parentGroup: (process.env.GITLAB_PARENT_GROUP ?? DEFAULT_PARENT_GROUP)
      .replace(/^\/+|\/+$/g, "")
      .toLowerCase(),
    registryHost: process.env.GITLAB_REGISTRY_HOST ?? DEFAULT_REGISTRY_HOST,
  };
}

async function request<T>(
  config: GitLabConfig,
  path: string,
  init: RequestInit & { allowStatuses?: number[] } = {},
): Promise<T> {
  const url = `${config.apiUrl}${path}`;
  const allow = init.allowStatuses ?? [];
  const headers = new Headers(init.headers ?? {});
  headers.set("PRIVATE-TOKEN", config.token);
  headers.set("Accept", "application/json");
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const res = await fetch(url, { ...init, headers });
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (!res.ok && !allow.includes(res.status)) {
    throw new GitLabError(
      `GitLab API call failed: ${(parsed as { message?: string })?.message ?? res.statusText}`,
      res.status,
      path,
      parsed,
    );
  }
  return parsed as T;
}

export class GitLabClient {
  private parentGroupCache?: GitLabGroup;

  constructor(public readonly config: GitLabConfig = loadConfig()) {}

  // ------ groups / subgroups ------

  /** Look up a group by its URL-encoded full path. Returns null on 404. */
  async getGroupByPath(path: string): Promise<GitLabGroup | null> {
    const encoded = encodeURIComponent(path);
    const result = await request<GitLabGroup | { message: string }>(
      this.config,
      `/groups/${encoded}`,
      { allowStatuses: [404] },
    );
    if ((result as { message?: string }).message === "404 Group Not Found") return null;
    return result as GitLabGroup;
  }

  async getParentGroup(): Promise<GitLabGroup> {
    if (this.parentGroupCache) return this.parentGroupCache;
    const group = await this.getGroupByPath(this.config.parentGroup);
    if (!group) {
      throw new Error(
        `Parent group "${this.config.parentGroup}" does not exist. ` +
          `Create it once during advisor provisioning, or set GITLAB_PARENT_GROUP ` +
          `to an existing group's full path.`,
      );
    }
    this.parentGroupCache = group;
    return group;
  }

  /**
   * Resolve the per-implementer subgroup at <parent>/<handle>, creating it if
   * missing. Subgroup names use the GitLab username as-is (lowercase).
   */
  async ensureUserSubgroup(handle: string): Promise<GitLabGroup> {
    const parent = await this.getParentGroup();
    const subgroupPath = `${this.config.parentGroup}/${handle.toLowerCase()}`;
    const existing = await this.getGroupByPath(subgroupPath);
    if (existing) return existing;

    return request<GitLabGroup>(this.config, `/groups`, {
      method: "POST",
      body: JSON.stringify({
        name: handle,
        path: handle.toLowerCase(),
        parent_id: parent.id,
        visibility: "private",
        description: `G2P Advisor workspace for @${handle}`,
      }),
    });
  }

  // ------ projects ------

  async getProjectByPath(fullPath: string): Promise<GitLabProject | null> {
    const encoded = encodeURIComponent(fullPath);
    const result = await request<GitLabProject | { message: string }>(
      this.config,
      `/projects/${encoded}`,
      { allowStatuses: [404] },
    );
    if ((result as { message?: string }).message === "404 Project Not Found") return null;
    return result as GitLabProject;
  }

  /**
   * Create-if-missing a private project named `name` under `groupId`. Default
   * branch `develop`. Container Registry enabled. Idempotent.
   *
   * Refuses to use a project that is in GitLab's deletion grace period —
   * these projects respond to lookups by their old path but reject pushes
   * (403 "You are not allowed to push code to this project"). On gitlab.com
   * Free, deleted projects sit in this state for ~7 days. The clear error
   * tells the implementer to either wait or pick a different mnemonic.
   */
  async ensureProject(groupId: number, name: string): Promise<GitLabProject> {
    const parent = await this.getParentGroup();
    const subgroup = await request<GitLabGroup>(this.config, `/groups/${groupId}`);
    const fullPath = `${subgroup.full_path}/${name}`;
    const existing = await this.getProjectByPath(fullPath);
    if (existing) {
      if (
        existing.marked_for_deletion_at ||
        existing.marked_for_deletion_on ||
        existing.path_with_namespace.includes("-deletion_scheduled-")
      ) {
        throw new GitLabError(
          `Project ${fullPath} is in GitLab's deletion grace period ` +
            `(scheduled for ${existing.marked_for_deletion_at ?? existing.marked_for_deletion_on ?? "deletion"}). ` +
            `Pushes will fail with 403 until the deletion completes (~7 days on gitlab.com Free), ` +
            `or you manually permanently-delete it via the GitLab UI, ` +
            `or you use a different registry_mnemonic for this build.`,
          409,
          fullPath,
          existing,
        );
      }
      return existing;
    }

    return request<GitLabProject>(this.config, `/projects`, {
      method: "POST",
      body: JSON.stringify({
        name,
        path: name,
        namespace_id: groupId,
        visibility: "private",
        default_branch: "develop",
        initialize_with_readme: true,
        container_registry_enabled: true,
        description: `Generated by G2P Advisor under ${parent.full_path}.`,
      }),
    });
  }

  // ------ CI_JOB_TOKEN cross-project access ------

  /**
   * Allow the `target` project's CI_JOB_TOKEN to access this (`source`)
   * project. GitLab restricts cross-project CI_JOB_TOKEN access by default,
   * even between sibling repos in the same group. The deployment project's
   * CI clones the extension project at build time, so the extension project
   * must explicitly allowlist the deployment project here.
   *
   * Idempotent — a 400 from a duplicate entry (or already allowlisted) is
   * treated as success.
   */
  async allowJobTokenAccess(sourceProjectId: number, targetProjectId: number): Promise<void> {
    await request<unknown>(
      this.config,
      `/projects/${sourceProjectId}/job_token_scope/allowlist`,
      {
        method: "POST",
        body: JSON.stringify({ target_project_id: targetProjectId }),
        allowStatuses: [200, 201, 400, 422],
      },
    );
  }

  // ------ branch protection ------

  /**
   * Remove branch protection on `branch` for `projectId`. Idempotent — a 404
   * (no such protection exists) is treated as success. The orchestrator
   * re-pushes the same branch from scratch on every build, so a force push
   * is always required; that needs the branch unprotected.
   *
   * GitLab auto-protects `develop`, `main`, `master`, and `release/*` on
   * project creation; this call disables that for the duration of our
   * push. The user can re-protect via the GitLab UI later if they want.
   */
  async unprotectBranch(projectId: number, branch: string): Promise<void> {
    await request<unknown>(
      this.config,
      `/projects/${projectId}/protected_branches/${encodeURIComponent(branch)}`,
      {
        method: "DELETE",
        allowStatuses: [200, 204, 404],
      },
    );
  }

  // ------ membership ------

  /**
   * Invite an email as a Developer. Idempotent: a 409 from a duplicate invite
   * (or already-a-member) is treated as success.
   */
  async inviteDeveloperByEmail(projectId: number, email: string): Promise<void> {
    await request<unknown>(this.config, `/projects/${projectId}/invitations`, {
      method: "POST",
      body: JSON.stringify({
        email,
        access_level: DEVELOPER_ACCESS_LEVEL,
      }),
      allowStatuses: [201, 200, 409, 400],
    });
  }

  // ------ pipelines ------

  async latestPipeline(projectId: number, ref: string): Promise<GitLabPipeline | null> {
    const list = await request<GitLabPipeline[]>(
      this.config,
      `/projects/${projectId}/pipelines?ref=${encodeURIComponent(ref)}&order_by=id&sort=desc&per_page=1`,
    );
    return list[0] ?? null;
  }

  /**
   * Poll the latest pipeline on `ref` until it reaches a terminal status. The
   * orchestrator triggers a push first then calls this; pipelines on `develop`
   * normally start within seconds.
   *
   * Returns the terminal pipeline. Throws if no pipeline appears within
   * `appearTimeoutMs`, or if it never terminates within `terminalTimeoutMs`.
   */
  async waitForPipelineToTerminate(
    projectId: number,
    ref: string,
    options: {
      onTick?: (pipeline: GitLabPipeline | null) => void;
      pollIntervalMs?: number;
      appearTimeoutMs?: number;
      terminalTimeoutMs?: number;
    } = {},
  ): Promise<GitLabPipeline> {
    const pollMs = options.pollIntervalMs ?? 8_000;
    const appearMs = options.appearTimeoutMs ?? 90_000;
    const terminalMs = options.terminalTimeoutMs ?? 30 * 60_000;

    const startedAt = Date.now();
    let appeared: GitLabPipeline | null = null;

    while (!appeared) {
      appeared = await this.latestPipeline(projectId, ref);
      options.onTick?.(appeared);
      if (appeared) break;
      if (Date.now() - startedAt > appearMs) {
        throw new Error(
          `No pipeline appeared on ${ref} within ${appearMs}ms. The push may not ` +
            `have triggered CI; check the project's CI/CD settings.`,
        );
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }

    let current = appeared;
    while (!isTerminal(current.status)) {
      await new Promise((r) => setTimeout(r, pollMs));
      const refreshed = await request<GitLabPipeline>(
        this.config,
        `/projects/${projectId}/pipelines/${current.id}`,
      );
      options.onTick?.(refreshed);
      current = refreshed;
      if (Date.now() - startedAt > terminalMs) {
        throw new Error(
          `Pipeline ${current.id} did not terminate within ${terminalMs}ms ` +
            `(last status: ${current.status}). See ${current.web_url}.`,
        );
      }
    }
    return current;
  }

  // ------ CI traces (diagnostic only — primary build is local) ------

  /** List jobs in a pipeline, in the order GitLab returns them. */
  async listPipelineJobs(projectId: number, pipelineId: number): Promise<Array<{
    id: number;
    name: string;
    status: string;
    stage: string;
    web_url: string;
  }>> {
    return request(this.config, `/projects/${projectId}/pipelines/${pipelineId}/jobs?per_page=100`);
  }

  /** Plain-text trace (job log) for a single CI job. May be very large. */
  async getJobTrace(projectId: number, jobId: number): Promise<string> {
    const url = `${this.config.apiUrl}/projects/${projectId}/jobs/${jobId}/trace`;
    const headers = new Headers();
    headers.set("PRIVATE-TOKEN", this.config.token);
    const res = await fetch(url, { headers });
    if (!res.ok) {
      throw new GitLabError(
        `Failed to fetch job trace`,
        res.status,
        `/projects/${projectId}/jobs/${jobId}/trace`,
        await res.text(),
      );
    }
    return res.text();
  }

  // ------ container registry ------

  async listRegistryRepositories(projectId: number): Promise<GitLabRegistryRepository[]> {
    return request<GitLabRegistryRepository[]>(
      this.config,
      `/projects/${projectId}/registry/repositories?tags=true&per_page=100`,
    );
  }

  /**
   * Verify that every expected image is present at the expected tag. Returns
   * the list of missing `<image>:<tag>` strings (empty list ⇒ all present).
   */
  async findMissingImages(
    projectId: number,
    expected: ExpectedImage[],
  ): Promise<string[]> {
    const repos = await this.listRegistryRepositories(projectId);
    const missing: string[] = [];

    for (const want of expected) {
      const tag = want.tag ?? "develop";
      const repo = repos.find((r) => r.name === want.name || r.path.endsWith(`/${want.name}`));
      if (!repo) {
        missing.push(`${want.name}:${tag}`);
        continue;
      }
      const tags = repo.tags ?? [];
      if (!tags.some((t) => t.name === tag)) missing.push(`${want.name}:${tag}`);
    }
    return missing;
  }

  // ------ helpers ------

  /**
   * Build a token-injected HTTPS clone URL the orchestrator can pass to
   * `git push`. Format: https://oauth2:<token>@gitlab.com/<full_path>.git .
   * Treat the resulting string as a secret — do not log it.
   */
  authenticatedHttpUrl(httpUrl: string): string {
    return httpUrl.replace(/^https?:\/\//, `https://oauth2:${this.config.token}@`);
  }

  /**
   * Image reference the deployment repo should bake into Helm values and
   * docker-compose for the sandbox: `<registry>/<full_path>/<service>:<tag>`.
   */
  imageRef(deploymentProject: GitLabProject, service: string, tag = "develop"): string {
    return `${this.config.registryHost}/${deploymentProject.path_with_namespace}/${service}:${tag}`;
  }
}

function isTerminal(status: GitLabPipeline["status"]): boolean {
  return status === "success" || status === "failed" || status === "canceled" || status === "skipped";
}

const globalForGitLab = globalThis as unknown as { _gitlabClient?: GitLabClient };
export function getGitLabClient(): GitLabClient {
  if (!globalForGitLab._gitlabClient) {
    globalForGitLab._gitlabClient = new GitLabClient();
  }
  return globalForGitLab._gitlabClient;
}
