export const taskColorMarks = {
  coral: { label: "珊瑚红", color: "#d85d46" },
  sky: { label: "天空蓝", color: "#2587b9" },
  amber: { label: "琥珀橙", color: "#b87510" },
  forest: { label: "森林绿", color: "#60833b" },
  violet: { label: "藤紫", color: "#8068bd" },
  slate: { label: "石板灰", color: "#657786" },
} as const;

export type TaskColorMark = keyof typeof taskColorMarks;

export function isTaskColorMark(value: unknown): value is TaskColorMark {
  return typeof value === "string" && Object.hasOwn(taskColorMarks, value);
}
