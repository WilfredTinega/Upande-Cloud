import { DragEvent, useRef, useState } from "react";
import {
  filterUploadFiles,
  MAX_UPLOAD_FILES,
  readDroppedFolder,
  tooManyFilesMessage,
  type PickedFolder,
} from "../lib/uploadFilter";

// Where a code folder is chosen for upload. Dropping a folder here skips the
// browser's own "Upload files to this site?" prompt; "Choose folder" opens the
// system picker, which the browser may still confirm with that prompt.
export function FolderDropzone({
  value,
  onChange,
  disabled = false,
}: {
  value: PickedFolder | null;
  onChange: (folder: PickedFolder | null) => void;
  disabled?: boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setOver(false);
    if (disabled) return;
    setError(null);
    setReading(true);
    try {
      const folder = await readDroppedFolder(e.dataTransfer.items);
      if (!folder) {
        setError("Drop one folder.");
        return;
      }
      onChange(folder);
    } catch {
      setError("That folder could not be read.");
    } finally {
      setReading(false);
    }
  }

  const tooMany = value !== null && value.files.length > MAX_UPLOAD_FILES;

  return (
    <div className="flex flex-col gap-1.5">
      <div
        onDragOver={(e) => {
          e.preventDefault();
          if (!disabled) setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={handleDrop}
        className={`flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed px-4 py-6 text-center transition-colors ${
          over
            ? "border-lime-500 bg-lime-50 dark:bg-lime-900/20"
            : "border-brand-300 dark:border-brand-600 bg-brand-50/50 dark:bg-brand-800/40"
        }`}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="h-8 w-8 text-brand-400">
          <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
          <path d="M12 11v6M9 14l3-3 3 3" />
        </svg>
        {reading ? (
          <p className="text-sm text-brand-600 dark:text-brand-300">Reading folder…</p>
        ) : value ? (
          <p className="text-sm font-medium text-brand-800 dark:text-brand-100">
            {value.name} · {value.files.length.toLocaleString()} file{value.files.length === 1 ? "" : "s"}
          </p>
        ) : (
          <p className="text-sm text-brand-600 dark:text-brand-300">Drop the code folder here</p>
        )}
        <button
          type="button"
          disabled={disabled || reading}
          onClick={() => inputRef.current?.click()}
          className="px-3 py-1.5 rounded border border-brand-300 dark:border-brand-600 text-brand-700 dark:text-brand-200 text-sm font-medium hover:bg-white dark:hover:bg-brand-800 disabled:opacity-50 transition-colors"
        >
          {value ? "Choose another folder" : "Choose folder"}
        </button>
        <input
          ref={inputRef}
          type="file"
          className="hidden"
          {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
          multiple
          onChange={(e) => {
            const picked = Array.from(e.target.files ?? []);
            e.target.value = "";
            if (!picked.length) return;
            setError(null);
            onChange(filterUploadFiles(picked));
          }}
        />
      </div>
      {value && value.skippedDirs.length > 0 && !tooMany && (
        <p className="text-xs text-brand-600 dark:text-brand-400">Skipped: {value.skippedDirs.join(", ")}</p>
      )}
      {tooMany && <p className="text-xs text-red-600 dark:text-red-400">{tooManyFilesMessage(value.files.length)}</p>}
      {error && <p className="text-xs text-red-600 dark:text-red-400">{error}</p>}
    </div>
  );
}
