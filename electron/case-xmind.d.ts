export const CASE_XMIND_MAX_BYTES: number;
export const MAX_XMIND_ENTRY_CHARS: number;

export interface XmindParsedCase {
  id: string;
  title: string;
  tags: string[];
  precondition: string[];
  steps: string[];
  expected: string[];
}

export function parseCaseXmindJson(data: unknown): XmindParsedCase[];
export function parseCaseXmindXml(xml: string): XmindParsedCase[];
export function parseCaseXmindBuffer(buf: Buffer): Promise<XmindParsedCase[]>;
