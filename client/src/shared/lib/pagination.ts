export type PageItem = number | "…";

/**
 * A compact page list for large collections: first few pages, the current
 * page with one neighbour either side, and the last page. Ellipses fill the
 * gaps. Rendering every page number for 50,000 rows is what caused the
 * horizontal overflow.
 */
export function pageList(page: number, totalPages: number): PageItem[] {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }

  const wanted = new Set(
    [1, 2, 3, page - 1, page, page + 1, totalPages].filter(
      (p) => p >= 1 && p <= totalPages,
    ),
  );
  const sorted = [...wanted].sort((a, b) => a - b);
  const out: PageItem[] = [];
  let prev = 0;

  for (const p of sorted) {
    if (p - prev > 1) {
      out.push("…");
    }
    out.push(p);
    prev = p;
  }

  return out;
}
