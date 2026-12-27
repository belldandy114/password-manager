export type CaseExecDoneStatus = 'passed' | 'failed' | 'blocked';
export type CaseExecStatus = CaseExecDoneStatus | 'untested';
export interface CaseExecRecord { status: CaseExecDoneStatus; at: string; }
export interface CaseProgress { total: number; passed: number; failed: number; blocked: number; untested: number; }
export interface CaseExecStore { version: 1; files: Record<string, Record<string, CaseExecRecord>>; }
export interface MinimalCase { id: string; }

export const DONE_STATUSES: CaseExecDoneStatus[];
export const ALL_STATUSES: CaseExecStatus[];
export function emptyExecStore(): CaseExecStore;
export function sanitizeExecStore(raw: unknown): CaseExecStore;
export function setCaseStatus(store: CaseExecStore, rel: string, caseId: string, status: CaseExecStatus | string, nowIso: string): CaseExecStore;
export function resetFile(store: CaseExecStore, rel: string): CaseExecStore;
export function remapExecPath(store: CaseExecStore, oldRel: string, newRel: string): CaseExecStore;
export function removeExecPath(store: CaseExecStore, rel: string): CaseExecStore;
export function hasExecPath(store: CaseExecStore, rel: string): boolean;
export function progressOf(cases: MinimalCase[], fileRecords: Record<string, CaseExecRecord> | undefined): CaseProgress;
