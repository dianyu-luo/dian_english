"use client";

import { useMemo, useState } from "react";
import {
  ActivityDetailLink,
  PdfFileLink,
} from "@/components/file-nav-links";
import { Pagination } from "@/components/pagination";
import { formatDurationMs } from "@/lib/activity/format-duration";
import { formatRelativeTime } from "@/lib/activity/format-relative-time";

export type RecentFileListItem = {
  id: number;
  fileName: string;
  pageNumber: number;
  updatedAt: string;
  todayDwellMs: number;
  dwellMs: number;
};

const PAGE_SIZE = 10;

export function RecentFilesSection({ items }: { items: RecentFileListItem[] }) {
  const [page, setPage] = useState(1);
  const pageCount = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount);
  const visible = useMemo(
    () => items.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE),
    [items, safePage],
  );

  return (
    <section className="mt-12 space-y-3 border-t border-[#d6d3d1] pt-8">
      <h2 className="text-lg font-medium">最近访问文件</h2>
      {items.length === 0 ? (
        <p className="text-sm leading-6 text-[#78716c]">暂无最近打开的 PDF。</p>
      ) : (
        <>
          <div className="border-y border-[#e7e2d9]">
            <div className="hidden grid-cols-[minmax(0,1fr)_7.5rem_7.5rem_10.5rem_5.5rem] gap-4 border-b border-[#e7e2d9] py-2 text-xs text-[#78716c] sm:grid">
              <span>文件</span>
              <span className="text-right">今日浏览</span>
              <span className="text-right">浏览时长</span>
              <span className="text-right">最近进度</span>
              <span className="text-right">详细数据</span>
            </div>
            <ul className="divide-y divide-[#e7e2d9]">
              {visible.map((item) => {
                const time = formatRelativeTime(item.updatedAt);
                return (
                  <li key={item.id}>
                    <div className="grid grid-cols-1 gap-1 py-3 hover:bg-[#f0ebe3]/70 sm:grid-cols-[minmax(0,1fr)_7.5rem_7.5rem_10.5rem_5.5rem] sm:items-center sm:gap-4">
                      <PdfFileLink
                        fileName={item.fileName}
                        pageNumber={item.pageNumber}
                        className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-sm font-medium text-[#1c1917]"
                      >
                        {item.fileName}
                      </PdfFileLink>
                      <PdfFileLink
                        fileName={item.fileName}
                        pageNumber={item.pageNumber}
                        className="whitespace-nowrap text-xs tabular-nums text-[#57534e] sm:text-right"
                      >
                        {formatDurationMs(item.todayDwellMs)}
                      </PdfFileLink>
                      <PdfFileLink
                        fileName={item.fileName}
                        pageNumber={item.pageNumber}
                        className="whitespace-nowrap text-xs tabular-nums text-[#57534e] sm:text-right"
                      >
                        {formatDurationMs(item.dwellMs)}
                      </PdfFileLink>
                      <PdfFileLink
                        fileName={item.fileName}
                        pageNumber={item.pageNumber}
                        className="whitespace-nowrap text-xs text-[#a8a29e] sm:text-right"
                      >
                        第 {item.pageNumber} 页
                        {time ? ` · ${time}` : ""}
                      </PdfFileLink>
                      <ActivityDetailLink
                        fileName={item.fileName}
                        className="whitespace-nowrap text-xs text-[#57534e] underline-offset-2 hover:underline sm:text-right"
                      >
                        查看
                      </ActivityDetailLink>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
          <Pagination
            page={safePage}
            pageCount={pageCount}
            total={items.length}
            pageSize={PAGE_SIZE}
            onPageChange={setPage}
          />
        </>
      )}
    </section>
  );
}
