export type PdfJumpRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

/** 跳转到 PDF 某一页并定位高亮的目标（客户端导航状态） */
export type PdfJumpTarget = {
  fileName: string;
  pageNumber: number;
  word?: string;
  rects?: PdfJumpRect[];
};

export type PdfJumpRequest = PdfJumpTarget & {
  nonce: number;
};

let currentRequest: PdfJumpRequest | null = null;
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((listener) => listener());
}

/** 发起一次 PDF 跳转；由阅读器消费，不走 URL 查询参数 */
export function requestPdfJump(target: PdfJumpTarget) {
  currentRequest = { ...target, nonce: Date.now() + Math.random() };
  emit();
}

export function clearPdfJump(nonce?: number) {
  if (nonce != null && currentRequest?.nonce !== nonce) return;
  if (currentRequest == null) return;
  currentRequest = null;
  emit();
}

export function getPdfJumpRequest(): PdfJumpRequest | null {
  return currentRequest;
}

export function subscribePdfJump(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
