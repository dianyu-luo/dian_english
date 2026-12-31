"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { requestActivityDetailFile } from "@/lib/activity/detail-state";
import { requestPdfJump } from "@/lib/pdf/jump-state";

type LinkProps = {
  fileName: string;
  pageNumber?: number;
  className?: string;
  children: ReactNode;
};

/** 打开 PDF 的客户端导航链接：文件信息走导航状态，不拼 URL 查询参数 */
export function PdfFileLink({
  fileName,
  pageNumber = 1,
  className,
  children,
}: LinkProps) {
  return (
    <Link
      href="/pdf"
      className={className}
      onClick={() => {
        requestPdfJump({ fileName, pageNumber });
      }}
    >
      {children}
    </Link>
  );
}

/** 打开某文件详细数据的客户端导航链接 */
export function ActivityDetailLink({
  fileName,
  className,
  children,
}: Omit<LinkProps, "pageNumber">) {
  return (
    <Link
      href="/activity/detail"
      className={className}
      onClick={() => {
        requestActivityDetailFile(fileName);
      }}
    >
      {children}
    </Link>
  );
}
