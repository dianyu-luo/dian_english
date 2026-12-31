type PaginationProps = {
  /** 当前页，从 1 开始 */
  page: number;
  pageCount: number;
  total: number;
  pageSize: number;
  onPageChange: (page: number) => void;
  className?: string;
};

/** 列表底部的简易分页条；只有一页时不渲染 */
export function Pagination({
  page,
  pageCount,
  total,
  pageSize,
  onPageChange,
  className = "",
}: PaginationProps) {
  if (pageCount <= 1) return null;

  const safePage = Math.min(Math.max(1, page), pageCount);
  const from = (safePage - 1) * pageSize + 1;
  const to = Math.min(total, safePage * pageSize);
  const btn =
    "border border-[#d6d3d1] bg-white px-2.5 py-1 text-sm text-[#57534e] hover:bg-[#f0ebe3] disabled:cursor-default disabled:opacity-40 disabled:hover:bg-white";

  return (
    <nav
      aria-label="分页"
      className={`flex flex-wrap items-center justify-between gap-2 pt-3 ${className}`}
    >
      <p className="text-xs tabular-nums text-[#78716c]">
        第 {from}–{to} 条，共 {total} 条
      </p>
      <div className="flex items-center gap-1">
        <button
          type="button"
          disabled={safePage <= 1}
          onClick={() => onPageChange(safePage - 1)}
          className={btn}
        >
          上一页
        </button>
        <span className="min-w-14 text-center text-xs tabular-nums text-[#57534e]">
          {safePage} / {pageCount}
        </span>
        <button
          type="button"
          disabled={safePage >= pageCount}
          onClick={() => onPageChange(safePage + 1)}
          className={btn}
        >
          下一页
        </button>
      </div>
    </nav>
  );
}
