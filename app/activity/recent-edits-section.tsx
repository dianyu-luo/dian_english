"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Pagination } from "@/components/pagination";
import { formatRelativeTime } from "@/lib/activity/format-relative-time";
import {
  recentEditColor,
  type RecentEditColor,
  type RecentEditKind,
} from "@/lib/activity/recent-edit";
import { requestPdfJump, type PdfJumpTarget } from "@/lib/pdf/jump-state";
import {
  PIN_KINDS,
  pinKindLabel,
  pinRecentBadge,
} from "@/lib/pdf/note";

/** 可序列化传入客户端的最近编辑项 */
export type RecentEditListItem = {
  key: string;
  kind: RecentEditKind;
  kindLabel: string;
  type: string;
  typeLabel: string;
  title: string;
  fileName: string;
  pageNumber: number;
  updatedAt: string;
  /** 客户端跳转定位信息 */
  jump: PdfJumpTarget;
};

const RECENT_EDIT_BADGE: Record<RecentEditColor, string> = {
  word: "border-[#facc15] bg-[#fef9c3] text-[#854d0e]",
  annotation: "border-[#fca5a5] bg-[#fef2f2] text-[#b91c1c]",
  ...Object.fromEntries(PIN_KINDS.map((k) => [k, pinRecentBadge(k)])),
} as Record<RecentEditColor, string>;

type EditFilter = "all" | RecentEditColor;

const FILTERS: { id: EditFilter; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "word", label: "划词" },
  ...PIN_KINDS.map((k) => ({ id: k as EditFilter, label: pinKindLabel(k) })),
  { id: "annotation", label: "批注" },
];

type Props = {
  items: RecentEditListItem[];
  /** 热力图选中的页；有值时只显示该页 */
  selectedPage?: number | null;
  onClearPage?: () => void;
  /** 列表是否显示文件名（总览页需要，单文件详情不需要） */
  showFileName?: boolean;
  /** 未选页时最多显示条数；不传则显示全部匹配项 */
  defaultLimit?: number;
  /** 每页条数；传入后开启分页（优先于 defaultLimit） */
  pageSize?: number;
  /** 时间范围（毫秒，左闭右开）；不传则不按时间筛选 */
  rangeStartMs?: number;
  rangeEndMs?: number;
  /** 当前时间范围文案，用于标题下方提示 */
  rangeLabel?: string;
  /** 清除时间范围与页码筛选，恢复显示全部最近编辑 */
  onClearRange?: () => void;
  /** 空状态文案：应用总览 / 单文件 */
  emptyContext?: "app" | "file";
};

export function RecentEditsSection({
  items,
  selectedPage = null,
  onClearPage,
  showFileName = true,
  defaultLimit,
  pageSize,
  rangeStartMs,
  rangeEndMs,
  rangeLabel,
  onClearRange,
  emptyContext = "app",
}: Props) {
  const router = useRouter();
  const [filter, setFilter] = useState<EditFilter>("all");
  const hasRangeFilter = rangeStartMs != null && rangeEndMs != null;
  // 切换类型筛选、热力图选中页或时间范围时自动回到第一页（不依赖 effect）
  const listKey = `${filter}:${selectedPage ?? "all"}:${rangeStartMs ?? ""}:${rangeEndMs ?? ""}`;
  const [pageState, setPageState] = useState({ key: listKey, page: 1 });
  const page = pageState.key === listKey ? pageState.page : 1;
  const setPage = (next: number) => setPageState({ key: listKey, page: next });

  const rangedItems = useMemo(() => {
    if (rangeStartMs == null || rangeEndMs == null) return items;
    return items.filter((item) => {
      const t = new Date(item.updatedAt).getTime();
      return Number.isFinite(t) && t >= rangeStartMs && t < rangeEndMs;
    });
  }, [items, rangeStartMs, rangeEndMs]);

  const pageItems = useMemo(() => {
    if (selectedPage == null) return rangedItems;
    return rangedItems.filter((item) => item.pageNumber === selectedPage);
  }, [rangedItems, selectedPage]);

  const counts = useMemo(() => {
    const map = {
      word: 0,
      annotation: 0,
      ...Object.fromEntries(PIN_KINDS.map((k) => [k, 0])),
    } as Record<RecentEditColor, number>;
    for (const item of pageItems) {
      map[recentEditColor(item)] += 1;
    }
    return map;
  }, [pageItems]);

  const filtered = useMemo(() => {
    const list =
      filter === "all"
        ? pageItems
        : pageItems.filter((item) => recentEditColor(item) === filter);
    if (pageSize != null) return list;
    if (selectedPage == null && defaultLimit != null) {
      return list.slice(0, defaultLimit);
    }
    return list;
  }, [pageItems, filter, selectedPage, defaultLimit, pageSize]);

  const pageCount =
    pageSize != null && pageSize > 0
      ? Math.max(1, Math.ceil(filtered.length / pageSize))
      : 1;
  const safePage = Math.min(page, pageCount);
  const visible = useMemo(() => {
    if (pageSize == null || pageSize <= 0) return filtered;
    return filtered.slice((safePage - 1) * pageSize, safePage * pageSize);
  }, [filtered, pageSize, safePage]);

  const title =
    selectedPage != null ? `第 ${selectedPage} 页编辑内容` : "最近编辑内容";

  if (items.length === 0) {
    return (
      <section className="mt-12 space-y-3 border-t border-[#d6d3d1] pt-8">
        <h2 className="text-lg font-medium">最近编辑内容</h2>
        <p className="text-sm leading-6 text-[#78716c]">
          {emptyContext === "file"
            ? "本文件暂无笔记、标记或批注。"
            : "暂无数据。接入后这里会显示笔记、标记和批注的变更。"}
        </p>
      </section>
    );
  }

  return (
    <section className="mt-12 space-y-3 border-t border-[#d6d3d1] pt-8">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-medium">{title}</h2>
          {hasRangeFilter && rangeLabel ? (
            <p className="mt-1 text-sm text-[#78716c]">
              时间范围：{rangeLabel}
            </p>
          ) : null}
          {selectedPage != null ? (
            <p className="mt-1 text-sm text-[#78716c]">
              来自上方热力图选中的页
            </p>
          ) : null}
        </div>
        {(selectedPage != null || hasRangeFilter) &&
        (onClearPage || onClearRange) ? (
          <button
            type="button"
            onClick={() => {
              onClearPage?.();
              onClearRange?.();
            }}
            className="rounded-lg border border-[#e4e4e7] bg-[#fafafa] px-3 py-1.5 text-sm text-[#3f3f46] hover:bg-[#f4f4f5]"
          >
            显示全部最近编辑
          </button>
        ) : null}
      </div>

      <div className="flex flex-wrap gap-3 text-sm">
        {FILTERS.map((item) => {
          const count = item.id === "all" ? pageItems.length : counts[item.id];
          const on = filter === item.id;
          const disabled = item.id !== "all" && count === 0;
          return (
            <button
              key={item.id}
              type="button"
              disabled={disabled}
              onClick={() => setFilter(item.id)}
              className={`relative pb-1 transition-colors disabled:cursor-not-allowed disabled:opacity-35 ${
                on
                  ? "font-medium text-[#1c1917]"
                  : "text-[#78716c] hover:text-[#1c1917]"
              }`}
            >
              <span className="inline-flex items-center gap-1.5">
                {item.label}
                <span className="tabular-nums text-[#a8a29e]">{count}</span>
              </span>
              {on ? (
                <span className="absolute inset-x-0 -bottom-px h-0.5 bg-[#1c1917]" />
              ) : null}
            </button>
          );
        })}
      </div>

      {pageItems.length === 0 ? (
        <p className="text-sm leading-6 text-[#78716c]">
          {hasRangeFilter && rangedItems.length === 0
            ? emptyContext === "file"
              ? "该时间范围内暂无笔记、标记或批注。"
              : "该时间范围内暂无最近编辑。"
            : selectedPage != null
              ? hasRangeFilter
                ? "本页在该时间范围内暂无笔记、标记或批注。"
                : "本页暂无笔记、标记或批注。"
              : emptyContext === "file"
                ? "本文件暂无笔记、标记或批注。"
                : "暂无最近编辑。"}
        </p>
      ) : filtered.length === 0 ? (
        <p className="text-sm leading-6 text-[#78716c]">该类型暂无最近编辑。</p>
      ) : (
        <>
          <div className="border-y border-[#e7e2d9]">
            <div className="hidden grid-cols-[minmax(0,1fr)_7.5rem_10.5rem] gap-4 border-b border-[#e7e2d9] py-2 text-xs text-[#78716c] sm:grid">
              <span>内容</span>
              <span className="text-right">类型</span>
              <span className="text-right">最近更新</span>
            </div>
            <ul className="divide-y divide-[#e7e2d9]">
              {visible.map((item) => {
              const time = formatRelativeTime(item.updatedAt);
              return (
                <li key={item.key}>
                  <button
                    type="button"
                    onClick={() => {
                      requestPdfJump(item.jump);
                      router.push("/pdf");
                    }}
                    className="grid w-full cursor-pointer grid-cols-1 gap-1 py-3 text-left hover:bg-[#f0ebe3]/70 sm:grid-cols-[minmax(0,1fr)_7.5rem_10.5rem] sm:items-center sm:gap-4"
                  >
                    <span className="min-w-0">
                      <span className="block overflow-hidden text-ellipsis whitespace-nowrap text-sm font-medium text-[#1c1917]">
                        {item.title}
                      </span>
                      {showFileName ? (
                        <span className="mt-0.5 block overflow-hidden text-ellipsis whitespace-nowrap text-xs text-[#a8a29e]">
                          {item.fileName}
                        </span>
                      ) : null}
                    </span>
                    <span className="sm:flex sm:justify-end">
                      <span
                        className={`inline-flex whitespace-nowrap border px-1.5 py-0.5 text-xs ${RECENT_EDIT_BADGE[recentEditColor(item)]}`}
                      >
                        {item.kindLabel} · {item.typeLabel}
                      </span>
                    </span>
                    <span className="whitespace-nowrap text-xs text-[#a8a29e] sm:text-right">
                      第 {item.pageNumber} 页
                      {time ? ` · ${time}` : ""}
                    </span>
                  </button>
                </li>
              );
              })}
            </ul>
          </div>
          {pageSize != null ? (
            <Pagination
              page={safePage}
              pageCount={pageCount}
              total={filtered.length}
              pageSize={pageSize}
              onPageChange={setPage}
            />
          ) : null}
        </>
      )}
    </section>
  );
}
