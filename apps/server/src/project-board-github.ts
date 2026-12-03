import { execFile } from "node:child_process";
import { open } from "node:fs/promises";
import { promisify } from "node:util";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { getWorkbenchBoard } from "./store.js";

const git = promisify(execFile);
const sha = /^[a-f\d]{40}$/i;
const githubSlug = /^[A-Za-z\d][A-Za-z\d-]{0,38}\/[A-Za-z\d_.-]{1,100}$/;
const githubBranch = /^(?![./-])(?!.*(?:\.\.|\/\.|\/\/|\.lock(?:\/|$)))[A-Za-z\d_./-]{1,180}(?<![./])$/;
type GitProject = { repository: string | null; branch: string; localCommit: string | null };
type ReadBranch = (slug: string, branch: string) => Promise<string | undefined>;
const checkedRefs = z.array(z.object({ repository: z.string(), branch: z.string(), sha: z.string().regex(sha), observedAt: z.string().datetime() })).max(100);

async function savedRef(slug: string, branch: string) {
  const filename = process.env.MIRROR_BOARD_GITHUB_EVIDENCE_FILE?.trim();
  if (!filename) return;
  const handle = await open(filename, "r").catch(() => null);
  if (!handle) return;
  try {
    const file = await handle.stat();
    if (!file.isFile() || file.size > 32 * 1024) return;
    const checked = checkedRefs.safeParse(JSON.parse(await handle.readFile("utf8")));
    if (checked.success) return checked.data.find((ref) => ref.repository.toLowerCase() === slug.toLowerCase() && ref.branch === branch);
  } catch { return; }
  finally { await handle.close(); }
}

function repositorySlug(repository: string | null): string | undefined {
  const slug = repository?.replace(/^https:\/\/github\.com\//i, "").replace(/\.git$/i, "");
  if (!slug || !githubSlug.test(slug) || [".", ".."].includes(slug.split("/")[1])) return;
  return slug;
}

async function publicBranch(slug: string, branch: string): Promise<string | undefined> {
  const ref = `refs/heads/${branch}`;
  const { stdout } = await git("git", [
    "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "ls-remote", "--refs", "--exit-code",
    `https://github.com/${slug}.git`, ref,
  ], {
    timeout: 7_000, maxBuffer: 32 * 1024, cwd: "/",
    env: { PATH: process.env.PATH, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" },
  });
  const [head, foundRef] = stdout.trim().split("\t");
  if (foundRef === ref && sha.test(head)) return head.toLowerCase();
}

function githubToken(slug: string): string | undefined {
  const allow = process.env.MIRROR_BOARD_GITHUB_REPOSITORIES?.split(",").map((item) => item.trim().toLowerCase());
  if (allow?.includes(slug.toLowerCase())) return process.env.MIRROR_BOARD_GITHUB_TOKEN?.trim() || undefined;
}

async function githubApi(slug: string, path: string, token: string): Promise<unknown> {
  const response = await fetch(`https://api.github.com/repos/${slug}/${path}`, {
    redirect: "error", signal: AbortSignal.timeout(6_000),
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "User-Agent": "Mirror-Project-Board" },
  });
  if (!response.ok) return;
  return response.json();
}

export async function readGitHubBranch(project: GitProject, resolveBranch?: ReadBranch) {
  const checkedAt = new Date().toISOString();
  const slug = repositorySlug(project.repository);
  const localCommit = project.localCommit && sha.test(project.localCommit) ? project.localCommit.toLowerCase() : undefined;
  if (!slug || !githubBranch.test(project.branch)) return { state: "unverified", localCommit, checkedAt };
  const token = resolveBranch ? undefined : githubToken(slug);
  try {
    const remote = await (resolveBranch ? resolveBranch(slug, project.branch)
      : token ? (await githubApi(slug, `branches/${encodeURIComponent(project.branch)}`, token) as { commit?: { sha?: string } } | undefined)?.commit?.sha
      : publicBranch(slug, project.branch).catch(() => undefined));
    const observed = !remote && !resolveBranch ? await savedRef(slug, project.branch) : undefined;
    const remoteRevision = remote || observed?.sha;
    if (!remoteRevision || !sha.test(remoteRevision)) return { state: "unverified", localCommit, checkedAt };
    const remoteCommit = remoteRevision.toLowerCase();
    let state = localCommit === remoteCommit ? "synced" : localCommit ? "different" : "remote_only";
    if (token && localCommit && state === "different") {
      const result = await githubApi(slug, `compare/${remoteCommit}...${localCommit}`, token).catch(() => undefined) as { status?: string } | undefined;
      if (result?.status === "ahead" || result?.status === "behind" || result?.status === "diverged") state = result.status;
    }
    return { state, localCommit, remoteCommit, checkedAt: observed?.observedAt ?? checkedAt };
  } catch {
    return { state: "unverified", localCommit, checkedAt };
  }
}

export function registerBoardGitHub(app: FastifyInstance, accountKey: () => string): void {
  app.get("/api/workbench/board/projects/:id/github", async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const project = getWorkbenchBoard(accountKey()).projects.find((item) => item.id === id);
    if (!project) return reply.code(404).send({ error: "Project not found" });
    reply.header("Cache-Control", "no-store");
    return readGitHubBranch(project);
  });
}
