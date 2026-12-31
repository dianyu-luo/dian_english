const STORAGE_KEY = "ne-activity-detail-file";

let currentFileName: string | null | undefined;
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((listener) => listener());
}

function readStored(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return sessionStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

/** 通过客户端导航状态指定详细数据页要查看的文件（不写入 URL） */
export function requestActivityDetailFile(fileName: string) {
  const next = fileName.trim();
  if (!next) return;
  currentFileName = next;
  try {
    sessionStorage.setItem(STORAGE_KEY, next);
  } catch {
    // ignore
  }
  emit();
}

export function getActivityDetailFile(): string | null {
  if (currentFileName === undefined) currentFileName = readStored();
  return currentFileName;
}

export function subscribeActivityDetailFile(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
