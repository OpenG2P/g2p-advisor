/**
 * Deterministic file-tree substitutions used by the Phase 2 codegen.
 *
 * Two operations:
 *   - copyTree(src, dest, options)        — recursive file copy with rename + filter hooks
 *   - substituteInTree(root, replacements) — text replace across all files under root
 *   - removeFiles(root, predicate)        — drop files matching a predicate (e.g. obsolete model files)
 *
 * Both keep things plain and synchronous-ish (await fs); no clever streaming.
 * Trees we operate on are at most a few hundred small files.
 */

import "server-only";
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

export interface CopyOptions {
  /** Skip a source path entirely (relative to src root). Return true to skip. */
  skip?: (relPath: string) => boolean;
  /** Rename destination relative path. Return undefined to keep as-is. */
  renameTo?: (relPath: string) => string | undefined;
}

/**
 * Recursively copy `src` into `dest`. Both must be absolute. `dest` is created
 * if missing. Existing files in `dest` are overwritten.
 */
export async function copyTree(src: string, dest: string, opts: CopyOptions = {}): Promise<void> {
  await mkdir(dest, { recursive: true });
  await walkAndCopy(src, src, dest, opts);
}

async function walkAndCopy(
  rootSrc: string,
  curSrc: string,
  dest: string,
  opts: CopyOptions,
): Promise<void> {
  const entries = await readdir(curSrc, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = join(curSrc, entry.name);
    const rel = relative(rootSrc, srcPath);
    if (opts.skip?.(rel)) continue;

    const finalRel = opts.renameTo?.(rel) ?? rel;
    const destPath = join(dest, finalRel);

    if (entry.isDirectory()) {
      await mkdir(destPath, { recursive: true });
      await walkAndCopy(rootSrc, srcPath, dest, opts);
    } else if (entry.isFile()) {
      await mkdir(dirname(destPath), { recursive: true });
      await copyFile(srcPath, destPath);
    }
    // ignore symlinks / sockets / etc — none expected in the reference repo
  }
}

export interface Replacement {
  /** Literal string or regex to match. */
  find: string | RegExp;
  replace: string;
}

const TEXT_FILE_EXTENSIONS = new Set([
  ".py",
  ".sql",
  ".yml",
  ".yaml",
  ".toml",
  ".md",
  ".txt",
  ".json",
  ".sh",
  ".env",
  ".cfg",
  ".ini",
  ".dockerfile",
]);

function looksLikeText(name: string): boolean {
  if (!name.includes(".")) {
    // Files without extensions: we explicitly handle Dockerfile, README, LICENSE.
    if (name === "Dockerfile" || name === "README" || name === "LICENSE") return true;
    return false;
  }
  const ext = name.slice(name.lastIndexOf("."));
  return TEXT_FILE_EXTENSIONS.has(ext.toLowerCase());
}

/**
 * Apply text replacements to every plain-text file under `root`. Skips binary
 * files (logos, etc) by extension allow-list. The replacements run in order;
 * each one operates on the result of the previous, so callers should put more
 * specific patterns first to avoid double-substitution.
 *
 * Both string `find`s and regex `find`s replace ALL occurrences. Regex `find`s
 * that don't carry the `g` flag are upgraded to global so callers don't have
 * to remember.
 */
export async function substituteInTree(root: string, replacements: Replacement[]): Promise<void> {
  // Upgrade non-global regex patterns once, up front, so we don't allocate a
  // new RegExp per file.
  const normalised = replacements.map((r) => {
    if (typeof r.find === "string") return r;
    return r.find.flags.includes("g") ? r : { ...r, find: new RegExp(r.find.source, r.find.flags + "g") };
  });
  const files = await listAllFiles(root);
  for (const file of files) {
    const base = file.split("/").pop() ?? "";
    if (!looksLikeText(base)) continue;
    const original = await readFile(file, "utf8");
    let updated = original;
    for (const r of normalised) {
      if (typeof r.find === "string") {
        updated = updated.split(r.find).join(r.replace);
      } else {
        updated = updated.replace(r.find, r.replace);
      }
    }
    if (updated !== original) {
      await writeFile(file, updated, "utf8");
    }
  }
}

/**
 * Remove every file under `root` for which `predicate(relPath)` returns true.
 * Empty parent directories are left in place.
 */
export async function removeFiles(root: string, predicate: (relPath: string) => boolean): Promise<string[]> {
  const removed: string[] = [];
  const files = await listAllFiles(root);
  for (const file of files) {
    const rel = relative(root, file);
    if (predicate(rel)) {
      await rm(file, { force: true });
      removed.push(rel);
    }
  }
  return removed;
}

/** Move a single directory (rename). Used for the Python-package-dir rename. */
export async function moveDirectory(src: string, dest: string): Promise<void> {
  // Naive: copy then remove. Robust across filesystem boundaries.
  await copyTree(src, dest);
  await rm(src, { recursive: true, force: true });
}

async function listAllFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) await walk(p);
      else if (entry.isFile()) out.push(p);
    }
  }
  await walk(root);
  return out;
}

/** True if a path exists. */
export async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}
