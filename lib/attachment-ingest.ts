/**
 * 對話附件解析產品入口（F9／P-08）。
 * 集中大小上限；超限在呼叫解析器前拒絕（對齊 4xx／413 語意）。
 */

import {
  extractOfficeAttachmentText,
  isOfficeAttachment,
  MAX_OFFICE_FILE_BYTES,
  type OfficeExtractDeps,
} from "./office-attachments";
import {
  extractZipAttachmentText,
  isZipAttachment,
  MAX_ZIP_FILE_BYTES,
  type ZipExtractDeps,
  type ZipExtractResult,
} from "./zip-attachments";

/**
 * 文字檔上傳位元組上限（來源：既有 app/page.tsx MAX_FILE_BYTES＝2MiB）。
 * 選值依據：瀏覽器端讀入＋拆段；過大易卡 UI／記憶體。相容：原 page 契約不變。
 */
export const MAX_TEXT_ATTACHMENT_BYTES = 2 * 1024 * 1024;

export { MAX_OFFICE_FILE_BYTES };

export const TEXT_ATTACHMENT_FILE_RE =
  /\.(txt|csv|md|json|jsonl|js|ts|tsx|jsx|py|html|htm|xml|log|css|sql|yaml|yml)$/i;

export type AttachmentIngestOk = {
  ok: true;
  status: 200;
  text: string;
  parserCalls: number;
  zip?: ZipExtractResult;
};

export type AttachmentIngestErr = {
  ok: false;
  /** 對齊 HTTP 4xx：413 超限、400 非法／無法解析 */
  status: 400 | 413;
  code: "ATTACHMENT_TOO_LARGE" | "ATTACHMENT_REJECTED" | "ATTACHMENT_EMPTY";
  error: string;
  parserCalls: number;
};

export type AttachmentIngestResult = AttachmentIngestOk | AttachmentIngestErr;

function tooLarge(name: string, limit: number, parserCalls: number): AttachmentIngestErr {
  return {
    ok: false,
    status: 413,
    code: "ATTACHMENT_TOO_LARGE",
    error: `「${name}」超過 ${Math.round(limit / (1024 * 1024))}MB 上限`,
    parserCalls,
  };
}

function rejected(error: string, parserCalls: number, status: 400 | 413 = 400): AttachmentIngestErr {
  const code =
    status === 413 || /超過|上限/.test(error) ? "ATTACHMENT_TOO_LARGE" : "ATTACHMENT_REJECTED";
  return {
    ok: false,
    status: code === "ATTACHMENT_TOO_LARGE" ? 413 : status,
    code,
    error,
    parserCalls,
  };
}

export type IngestTextDeps = {
  maxBytes?: number;
  readText?: (file: File) => Promise<string>;
  onParserCall?: () => void;
};

/** 文字附件入口：超限不呼叫 readText／parser */
export async function ingestTextAttachment(
  file: File,
  deps: IngestTextDeps = {},
): Promise<AttachmentIngestResult> {
  const maxBytes = deps.maxBytes ?? MAX_TEXT_ATTACHMENT_BYTES;
  let parserCalls = 0;
  if (file.size > maxBytes) {
    return tooLarge(file.name, maxBytes, 0);
  }
  try {
    const read = deps.readText ?? ((f: File) => f.text());
    deps.onParserCall?.();
    parserCalls += 1;
    const text = await read(file);
    if (!String(text).trim()) {
      return {
        ok: false,
        status: 400,
        code: "ATTACHMENT_EMPTY",
        error: `「${file.name}」是空白檔`,
        parserCalls,
      };
    }
    return { ok: true, status: 200, text: String(text), parserCalls };
  } catch (e) {
    return rejected(e instanceof Error ? e.message : String(e), parserCalls);
  }
}

export type IngestOfficeDeps = OfficeExtractDeps & {
  maxBytes?: number;
};

/** Office 入口：超限 parserCalls=0 */
export async function ingestOfficeAttachment(
  file: File,
  maxChars: number,
  deps: IngestOfficeDeps = {},
): Promise<AttachmentIngestResult> {
  const maxBytes = deps.maxBytes ?? deps.maxFileBytes ?? MAX_OFFICE_FILE_BYTES;
  let parserCalls = 0;
  if (file.size > maxBytes) {
    return tooLarge(file.name, maxBytes, 0);
  }
  try {
    const text = await extractOfficeAttachmentText(file, maxChars, {
      ...deps,
      maxFileBytes: maxBytes,
      onParserCall: () => {
        parserCalls += 1;
        deps.onParserCall?.();
      },
    });
    return { ok: true, status: 200, text, parserCalls };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/超過/.test(msg)) return rejected(msg, parserCalls, 413);
    return rejected(msg, parserCalls);
  }
}

export type IngestZipDeps = ZipExtractDeps & {
  maxFileBytes?: number;
};

/** ZIP 入口：非法路徑／超限拒絕；記憶體解壓 outsideRootWrites=0 */
export async function ingestZipAttachment(
  file: File,
  maxChars: number,
  deps: IngestZipDeps = {},
): Promise<AttachmentIngestResult> {
  const maxFileBytes = deps.maxFileBytes ?? deps.limits?.maxFileBytes ?? MAX_ZIP_FILE_BYTES;
  if (file.size > maxFileBytes) {
    return tooLarge(file.name, maxFileBytes, 0);
  }
  try {
    const zip = await extractZipAttachmentText(file, maxChars, {
      ...deps,
      limits: {
        ...deps.limits,
        maxFileBytes,
      },
    });
    return { ok: true, status: 200, text: zip.text, parserCalls: 1, zip };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/超過/.test(msg)) return rejected(msg, 0, 413);
    return rejected(msg, 0);
  }
}

export function classifyAttachmentKind(
  file: File,
): "zip" | "office" | "text" | "other" {
  if (isZipAttachment(file)) return "zip";
  if (isOfficeAttachment(file)) return "office";
  if (TEXT_ATTACHMENT_FILE_RE.test(file.name)) return "text";
  return "other";
}
