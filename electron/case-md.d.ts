export const CASE_MD_MAX_BYTES: number;
export const STATUS_MARKS: { passed: string; failed: string; blocked: string };

export interface ParsedCase {
  id: string;
  title: string;
  tags: string[];
  precondition: string[];
  steps: string[];
  expected: string[];
  /** 标题行行号（1 基），写回状态标记时用 */
  line: number;
}

export function parseCaseMarkdown(text: string): ParsedCase[];
export function applyStatusMarks(text: string, items: { line?: number; status?: string }[]): string;
export function stripStatusMark(s: string): string;
export function normalizeTitle(title: string): string;
export function makeCaseId(title: string, occurrence: number): string;
export function fnv1a32(str: string): string;
