import type { ManagedFile } from "./types";

export const imageExtensions = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"];

export function isImageName(name: string) {
  const dot = name.lastIndexOf(".");
  return dot > 0 && imageExtensions.includes(name.slice(dot + 1).toLowerCase());
}

export async function importBrowserFile(file: File): Promise<ManagedFile> {
  if (file.size > 100 * 1024 * 1024) throw new Error(`${file.name} 超过 100 MB，无法添加`);
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`无法读取 ${file.name}，请重新选择`));
    reader.onabort = () => reject(new Error("读取文件已取消"));
    reader.onload = () => resolve(String(reader.result));
    reader.readAsDataURL(file);
  });
  return {
    id: crypto.randomUUID(),
    originalName: file.name,
    mediaType: file.type || "application/octet-stream",
    size: file.size,
    storageKey: data,
    addedAt: new Date().toISOString(),
  };
}
