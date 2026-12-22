// Frappe-style list footer: page size (20 / 100 / 500), "N of total" and
// "Load more", which adds another page below the rows already shown.
export const PAGE_SIZES = [20, 100, 500] as const;

export function ListPager({
  shown,
  total,
  pageSize,
  onPageSize,
  onLoadMore,
}: {
  shown: number;
  total: number;
  pageSize: number;
  onPageSize: (n: number) => void;
  onLoadMore: () => void;
}) {
  if (total === 0) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-1 py-3 text-sm">
      <div className="flex items-center gap-3">
        <div role="group" aria-label="Page size" className="inline-flex rounded border border-brand-300 dark:border-brand-600 overflow-hidden">
          {PAGE_SIZES.map((n) => (
            <button
              key={n}
              type="button"
              aria-pressed={pageSize === n}
              onClick={() => onPageSize(n)}
              className={`px-3 py-1 text-xs font-medium tabular-nums transition-colors ${
                pageSize === n
                  ? "bg-brand-800 text-white dark:bg-brand-200 dark:text-brand-900"
                  : "bg-white dark:bg-brand-900 text-brand-700 dark:text-brand-200 hover:bg-brand-100 dark:hover:bg-brand-800"
              }`}
            >
              {n}
            </button>
          ))}
        </div>
        {shown < total && (
          <button
            type="button"
            onClick={onLoadMore}
            className="px-3 py-1 rounded border border-brand-300 dark:border-brand-600 text-xs font-medium text-brand-700 dark:text-brand-200 hover:bg-brand-100 dark:hover:bg-brand-800 transition-colors"
          >
            Load more
          </button>
        )}
      </div>
      <span className="text-xs text-brand-600 dark:text-brand-300 tabular-nums">
        {Math.min(shown, total)} of {total}
      </span>
    </div>
  );
}
