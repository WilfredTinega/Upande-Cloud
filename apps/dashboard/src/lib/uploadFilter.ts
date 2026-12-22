// Picking a project folder in the browser returns every file in it, including
// dependency folders the build reinstalls anyway. Uploading those makes the
// request huge (node_modules alone is often 10k+ files) and pushes it past the
// API's file limit. Leave them out before uploading.

// Must match the API's FilesInterceptor limit in apps.controller.ts.
export const MAX_UPLOAD_FILES = 5000;

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".svn",
  ".hg",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".parcel-cache",
  ".idea",
  ".vscode",
]);

const SKIP_FILES = new Set([".DS_Store", "Thumbs.db"]);

/** A file plus its path inside the chosen folder (folder name first). */
export interface PickedFile {
  file: File;
  path: string;
}

export interface PickedFolder {
  /** The chosen folder's own name. */
  name: string;
  files: PickedFile[];
  /** Names of the skipped folders, e.g. ["node_modules", ".git"]. */
  skippedDirs: string[];
}

/** Files from <input webkitdirectory>, minus dependency/VCS folders. */
export function filterUploadFiles(picked: File[]): PickedFolder {
  const skipped = new Set<string>();
  const files: PickedFile[] = [];
  for (const file of picked) {
    const path = file.webkitRelativePath || file.name;
    const parts = path.split("/");
    if (SKIP_FILES.has(parts[parts.length - 1])) continue;
    const dir = parts.slice(0, -1).find((p) => SKIP_DIRS.has(p));
    if (dir) {
      skipped.add(dir);
      continue;
    }
    files.push({ file, path });
  }
  const name = (picked[0]?.webkitRelativePath || "").split("/")[0] || "folder";
  return { name, files, skippedDirs: [...skipped] };
}

// Minimal typings for the drag-and-drop entries API (FileSystemEntry).
interface FsEntry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
}
interface FsFileEntry extends FsEntry {
  file(ok: (f: File) => void, fail: (e: unknown) => void): void;
}
interface FsDirEntry extends FsEntry {
  createReader(): { readEntries(ok: (e: FsEntry[]) => void, fail: (e: unknown) => void): void };
}

/**
 * Files of a folder dropped on the page. Dropping does not trigger the
 * browser's "Upload files to this site?" prompt that the folder picker shows.
 * Dependency/VCS folders are not walked at all. Returns null when the drop
 * is not exactly one folder.
 */
export async function readDroppedFolder(items: DataTransferItemList): Promise<PickedFolder | null> {
  // Entries must be taken synchronously, before the drop event's data expires.
  const roots: FsEntry[] = [];
  for (const item of Array.from(items)) {
    const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => FsEntry | null }).webkitGetAsEntry?.();
    if (entry) roots.push(entry);
  }
  if (roots.length !== 1 || !roots[0].isDirectory) return null;
  const root = roots[0] as FsDirEntry;

  const files: PickedFile[] = [];
  const skipped = new Set<string>();
  const readAll = (dir: FsDirEntry) =>
    new Promise<FsEntry[]>((resolve, reject) => {
      const reader = dir.createReader();
      const out: FsEntry[] = [];
      // readEntries returns batches (about 100 at a time) until an empty one.
      const next = () =>
        reader.readEntries((batch) => {
          if (batch.length === 0) resolve(out);
          else {
            out.push(...batch);
            next();
          }
        }, reject);
      next();
    });
  const walk = async (dir: FsDirEntry, prefix: string): Promise<void> => {
    for (const entry of await readAll(dir)) {
      const path = `${prefix}/${entry.name}`;
      if (entry.isDirectory) {
        if (SKIP_DIRS.has(entry.name)) skipped.add(entry.name);
        else await walk(entry as FsDirEntry, path);
      } else if (entry.isFile && !SKIP_FILES.has(entry.name)) {
        const file = await new Promise<File>((ok, fail) => (entry as FsFileEntry).file(ok, fail));
        files.push({ file, path });
      }
    }
  };
  await walk(root, root.name);
  return { name: root.name, files, skippedDirs: [...skipped] };
}

export function tooManyFilesMessage(count: number): string {
  return `This folder has ${count.toLocaleString()} files after skipping dependency folders; the limit is ${MAX_UPLOAD_FILES.toLocaleString()}. Choose the project folder itself, not a folder above it.`;
}
