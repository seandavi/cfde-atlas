/**
 * Versions of the workspace (#82): a git commit after every answered run, and, for
 * conversations a signed-in user has saved, a best-effort push to a Cloudflare Artifacts
 * repo (one per conversation).
 *
 * The SQLite-backed workspace stays the live copy. Local git history (in the same SQLite)
 * powers the version list in the panel for everyone; Artifacts is the durable, cloneable
 * copy, and its failures never affect the conversation.
 */
import type { Workspace } from "@cloudflare/computer";
import { hook, GenerationTask, type Extension } from "@earendil-works/pi-durable";

const DIR = "/workspace";
const AUTHOR = { name: "CFDE Atlas agent", email: "agent@cfde-atlas.cancerdatasci.org" };

export type Version = { oid: string; message: string; at: number };

async function hasRepo(workspace: Workspace): Promise<boolean> {
  try {
    await workspace.git.revParse({ dir: DIR, ref: "HEAD" });
    return true;
  } catch {
    return false;
  }
}

/** Commit everything in /workspace; returns the commit, or null when nothing changed. */
export async function snapshot(workspace: Workspace, message: string): Promise<string | null> {
  const entries = await workspace.fs.find(DIR, undefined, { limit: 1 }).catch(() => []);
  if (entries.length === 0) return null; // nothing written yet
  if (!(await hasRepo(workspace))) await workspace.git.init({ dir: DIR, defaultBranch: "main" });
  await workspace.git.add({ dir: DIR, paths: ["."], all: true } as never);
  const status = await workspace.git.status({ dir: DIR });
  const changed = status.some((e) => e.index !== " ");
  if (!changed) return null;
  const result = await workspace.git.commit({ dir: DIR, message: message.slice(0, 2000) || "Update", author: AUTHOR });
  return (result as { oid?: string }).oid ?? null;
}

/** Commits that changed `path` (relative to /workspace), newest first. */
export async function versionsOf(workspace: Workspace, path: string, limit = 50): Promise<Version[]> {
  if (!(await hasRepo(workspace))) return [];
  const commits = await workspace.git.log({ dir: DIR, depth: 200 });
  const out: Version[] = [];
  let previous: string | null | undefined;
  // Walk oldest -> newest so "changed" means the blob differs from the commit before.
  for (const c of [...commits].reverse()) {
    const blob = await blobAt(workspace, c.oid, path);
    if (blob && blob !== previous) out.push({ oid: c.oid, message: c.message.trim(), at: c.committer.timestamp * 1000 });
    previous = blob;
  }
  return out.reverse().slice(0, limit);
}

async function blobAt(workspace: Workspace, ref: string, path: string): Promise<string | null> {
  const parts = path.split("/").filter(Boolean);
  let tree = ref;
  for (let i = 0; i < parts.length; i++) {
    let entries;
    try {
      entries = await workspace.git.lsTree({ dir: DIR, ref: tree });
    } catch {
      return null;
    }
    const hit = entries.find((e) => e.path === parts[i]);
    if (!hit) return null;
    if (i === parts.length - 1) return hit.type === "blob" ? hit.oid : null;
    if (hit.type !== "tree") return null;
    tree = hit.oid;
  }
  return null;
}

/** A file's bytes as of commit `oid`, or null. */
export async function fileAt(workspace: Workspace, oid: string, path: string): Promise<Uint8Array | null> {
  if (!/^[0-9a-f]{7,40}$/.test(oid)) return null;
  const blob = await blobAt(workspace, oid, path);
  if (!blob) return null;
  return (await workspace.git.catFile({ dir: DIR, oid: blob } as never)).bytes;
}

/** Push to this conversation's Artifacts repo, creating it on first use. Best effort. */
export async function pushToArtifacts(
  workspace: Workspace,
  artifacts: Artifacts,
  repoName: string
): Promise<{ remote: string } | null> {
  if (!(await hasRepo(workspace))) return null;
  let repo: ArtifactsRepo;
  try {
    repo = await artifacts.get(repoName);
  } catch {
    await artifacts.create(repoName, { description: "CFDE Atlas conversation workspace", setDefaultBranch: "main" });
    repo = await artifacts.get(repoName);
  }
  const { remote } = await repo.info();
  const token = await repo.createToken("write", 600);
  await workspace.git.push({
    dir: DIR,
    url: remote,
    ref: "main",
    remoteRef: "main",
    force: true,
    headers: { authorization: `Bearer ${token.plaintext}` }
  });
  return { remote };
}

/**
 * After every answered run: commit the workspace with the user's prompt as the message, then
 * (when `shouldPush` says so) push to Artifacts. Never throws into the run.
 */
export function createVersionsExtension(
  workspace: Workspace,
  push: () => Promise<void>
): Extension {
  return {
    name: "versions",
    hooks: [
      hook(GenerationTask, {
        async afterRun(run, api, context) {
          try {
            // The run's own entries; the prompt is the newest user entry at or before its start.
            const page = await api.entries({ maxEntryId: run.last, direction: "backward" } as never, 40, undefined, context);
            const prompt = page.items
              .flatMap((e) => (e.kind === "pi.user" ? ((e.model ?? []) as unknown as { content?: unknown }[]) : []))
              .map((m) => (typeof m.content === "string" ? m.content : ""))
              .find(Boolean);
            const oid = await snapshot(workspace, prompt ? `Answer to: ${prompt}` : "Answer");
            if (oid) await push();
          } catch (error) {
            console.warn("workspace version failed", error);
          }
          return undefined;
        }
      })
    ]
  };
}
