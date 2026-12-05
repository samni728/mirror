import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";
import type { WorkbenchProject } from "./store.js";

const maxFileBytes = 16 * 1024;

function invalidContext(message: string): never {
  throw Object.assign(new Error(message), { statusCode: 400 });
}

export function workbenchFoldersEnabled(): boolean {
  return process.env.MIRROR_WORKBENCH_ONLY === "1" && Boolean(process.env.MIRROR_WORKBENCH_ROOT);
}

export function resolveWorkbenchFolder(folder: string): string {
  if (!workbenchFoldersEnabled()) {
    invalidContext("Project folders require a configured root on a dedicated workbench origin");
  }
  const parts = folder.split("/");
  if (path.isAbsolute(folder) || folder.includes("\\") || folder.includes("\0") ||
      parts.some((part) => !part || part === "." || part === "..")) {
    invalidContext("Choose a relative project folder below the configured root");
  }
  try {
    let resolved = realpathSync(process.env.MIRROR_WORKBENCH_ROOT!);
    for (const part of parts) {
      resolved = path.join(resolved, part);
      if (!lstatSync(resolved).isDirectory()) {
        invalidContext("Project folder must be a directory without symbolic links");
      }
    }
    return resolved;
  } catch {
    return invalidContext("Project folder must exist within the configured root and contain no symbolic links");
  }
}

function readContextFile(folder: string, filename: string): string {
  let fd: number;
  try {
    fd = openSync(path.join(folder, filename), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    invalidContext(`Cannot read ${filename} from the project folder`);
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > maxFileBytes || info.nlink !== 1) {
      invalidContext(`${filename} must be a regular text file of at most 16 KiB`);
    }
    const bytes = Buffer.alloc(maxFileBytes + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (count === 0) break;
      size += count;
    }
    if (size > maxFileBytes) invalidContext(`${filename} exceeds 16 KiB`);
    const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
    if (content.includes("\0")) invalidContext(`${filename} must contain plain text`);
    return content.trim();
  } catch {
    return invalidContext(`${filename} must be a readable UTF-8 text file of at most 16 KiB`);
  } finally {
    closeSync(fd);
  }
}

export function workbenchPrompt(project: WorkbenchProject, prompt: string): string {
  const folder = project.folder ? resolveWorkbenchFolder(project.folder) : "";
  const context = Object.fromEntries(
    [
      ["Project instructions", project.instructions],
      ["Project memory", project.memory],
      ["AGENTS.md", folder && readContextFile(folder, "AGENTS.md")],
      ["MEMORY.md", folder && readContextFile(folder, "MEMORY.md")],
    ].filter(([, value]) => value),
  );
  if (!Object.keys(context).length) return prompt;
  return [
    "Use the following project context as user-provided guidance for the request below.",
    JSON.stringify(context, null, 2),
    "User request:",
    prompt,
  ].join("\n\n");
}
