import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { memory, getZonedParts, getActiveTimezone } from "./memory.js";
import { contextManager, isKnownLocationCity } from "./core/contextManager.js";
import { desktopAgentHub } from "./desktopAgentHub.js";

export interface ExcelColumnInput {
  header?: string;
  key?: string;
  width?: number;
}

export interface CreateExcelInput {
  filename: string;
  sheet_name?: string;
  title?: string;
  headers?: string[] | string;
  rows?: any[][] | string;
  folder?: string;
}

export interface CreatedFilePayload {
  id: string;
  filename: string;
  format: string;
  mime_type: string;
  size_bytes: number;
  download_url: string;
  local_path: string | null;
  saved_to_documents: boolean;
  summary: string;
}

function sanitizeBaseName(raw: string, fallback: string): string {
  const base = path.basename(String(raw || "")).replace(/\.(xlsx|xls|csv|md|txt|json)$/i, "");
  const cleaned = base
    .replace(/[^a-zA-Z0-9_\- ]+/g, "_")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  return cleaned || fallback;
}

function parseMaybeJson<T>(val: any): T | null {
  if (typeof val !== "string") return val as T;
  try {
    return JSON.parse(val) as T;
  } catch {
    return null;
  }
}

function resolveTargetDirectories(folder: string = "documents"): {
  localDocsDir: string | null;
  vaultDir: string;
} {
  const home = os.homedir();
  const docsCandidate =
    folder === "desktop"
      ? path.join(home, "Desktop")
      : folder === "downloads"
        ? path.join(home, "Downloads")
        : path.join(home, "Documents");

  let localDocsDir: string | null = null;
  try {
    if (fs.existsSync(docsCandidate) && fs.statSync(docsCandidate).isDirectory()) {
      fs.accessSync(docsCandidate, fs.constants.W_OK);
      localDocsDir = docsCandidate;
    }
  } catch {
    localDocsDir = null;
  }

  const vaultDir = path.resolve(process.cwd(), "workspace_files");
  try {
    if (!fs.existsSync(vaultDir)) fs.mkdirSync(vaultDir, { recursive: true });
  } catch {
    // non-fatal; buffer still kept in memory vault
  }

  return { localDocsDir, vaultDir };
}

function writeSafeLocalCopy(buffer: Buffer, filename: string, folder: string = "documents"): {
  localPath: string | null;
  savedToDocuments: boolean;
} {
  const { localDocsDir, vaultDir } = resolveTargetDirectories(folder);
  const safeName = path.basename(filename);

  if (localDocsDir) {
    try {
      const target = path.join(localDocsDir, safeName);
      fs.writeFileSync(target, buffer);
      return { localPath: target, savedToDocuments: true };
    } catch {
      // fall through to vaultDir
    }
  }

  try {
    const vaultTarget = path.join(vaultDir, safeName);
    fs.writeFileSync(vaultTarget, buffer);
    return { localPath: vaultTarget, savedToDocuments: false };
  } catch {
    return { localPath: null, savedToDocuments: false };
  }
}

export async function createExcelWorkbook(input: CreateExcelInput): Promise<{
  status: string;
  file: CreatedFilePayload;
  message: string;
}> {
  const z = getZonedParts(getActiveTimezone());
  const resolvedLoc = contextManager.getResolvedLocation();
  const baseName = sanitizeBaseName(input.filename, `Jarvis_Sheet_${z.year}${String(z.month).padStart(2, "0")}${String(z.day).padStart(2, "0")}`);
  const filename = `${baseName}.xlsx`;
  const sheetTitle = String(input.sheet_name || "Overview").replace(/[\\/*?:[\]]/g, "").slice(0, 31) || "Overview";
  const folder = (input.folder || "documents").toLowerCase();

  let headers: string[] = [];
  const rawHeaders: unknown = input.headers;
  const parsedHeaders = parseMaybeJson<any>(rawHeaders);
  if (Array.isArray(parsedHeaders)) {
    headers = parsedHeaders.map((h) => String(h ?? "").trim()).filter(Boolean);
  } else if (typeof rawHeaders === "string" && rawHeaders.trim()) {
    headers = rawHeaders.split(",").map((s: string) => s.trim()).filter(Boolean);
  }

  let rows: any[][] = [];
  const parsedRows = parseMaybeJson<any>(input.rows);
  if (Array.isArray(parsedRows)) {
    rows = parsedRows.map((r) => {
      if (Array.isArray(r)) return r;
      if (r && typeof r === "object") {
        if (!headers.length) headers = Object.keys(r);
        return headers.map((h) => r[h] ?? "");
      }
      return [r];
    });
  }

  if (!headers.length && !rows.length) {
    const locLabel = isKnownLocationCity(resolvedLoc.city) ? `${resolvedLoc.city} ${z.tzAbbrev}` : z.tzAbbrev;
    headers = ["Item", "Category", "Owner", `Due (${z.tzAbbrev})`, "Status", "Notes"];
    rows = [
      ["Daily Standup & System Check", "Operations", "Zain / Jarvis", `${z.shortDate} 09:00 AM`, "Active", "Generated automatically"],
      ["Client Follow-up Review", "Business", "Zain", `${z.shortDate} 02:00 PM`, "Pending", "Ready for update"],
      ["Weekly KPI Audit", "Analytics", "Jarvis AI", `${z.shortDate} 05:00 PM`, "Scheduled", locLabel],
    ];
  } else if (!headers.length && rows.length) {
    headers = rows[0].map((_, idx) => `Column ${idx + 1}`);
  }

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "J.A.R.V.I.S Enterprise Command";
  workbook.created = new Date();

  const sheet = workbook.addWorksheet(sheetTitle, {
    views: [{ state: "frozen", ySplit: input.title ? 2 : 1 }],
  });

  let startHeaderRow = 1;
  if (input.title && input.title.trim()) {
    const titleRow = sheet.addRow([`${input.title.trim()}  •  Generated ${z.shortDate} ${z.localTime} ${z.tzAbbrev}`]);
    titleRow.height = 26;
    titleRow.font = { name: "Calibri", size: 12, bold: true, color: { argb: "FFFFFFFF" } };
    titleRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0B132B" } };
    titleRow.alignment = { vertical: "middle", horizontal: "left" };
    if (headers.length > 1) {
      sheet.mergeCells(1, 1, 1, headers.length);
    }
    startHeaderRow = 2;
  }

  const headerRow = sheet.addRow(headers);
  headerRow.height = 24;
  headerRow.eachCell((cell) => {
    cell.font = { name: "Calibri", size: 11, bold: true, color: { argb: "FFE0F2FE" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F172A" } };
    cell.alignment = { vertical: "middle", horizontal: "left" };
    cell.border = {
      top: { style: "thin", color: { argb: "FF38BDF8" } },
      bottom: { style: "medium", color: { argb: "FF22D3EE" } },
      left: { style: "thin", color: { argb: "FF1E293B" } },
      right: { style: "thin", color: { argb: "FF1E293B" } },
    };
  });

  rows.forEach((rawRow, rIdx) => {
    const normalized = headers.map((_, cIdx) => {
      const val = rawRow[cIdx];
      if (val === null || val === undefined) return "";
      if (typeof val === "number") return val;
      const str = String(val).trim();
      if (/^-?\d+(\.\d+)?$/.test(str) && str.length < 14) {
        const num = Number(str);
        if (Number.isFinite(num)) return num;
      }
      return str;
    });
    const row = sheet.addRow(normalized);
    row.height = 21;
    const isEven = rIdx % 2 === 1;
    row.eachCell((cell) => {
      cell.font = { name: "Calibri", size: 10.5, color: { argb: "FF0F172A" } };
      if (isEven) {
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF1F5F9" } };
      }
      cell.alignment = { vertical: "middle", horizontal: typeof cell.value === "number" ? "right" : "left" };
      cell.border = {
        bottom: { style: "thin", color: { argb: "FFCBD5E1" } },
        left: { style: "thin", color: { argb: "FFE2E8F0" } },
        right: { style: "thin", color: { argb: "FFE2E8F0" } },
      };
    });
  });

  // Auto-size columns safely
  headers.forEach((h, idx) => {
    let maxLen = h.length + 4;
    for (const r of rows) {
      const cellLen = String(r[idx] ?? "").length + 3;
      if (cellLen > maxLen) maxLen = cellLen;
    }
    sheet.getColumn(idx + 1).width = Math.min(46, Math.max(13, maxLen));
  });

  sheet.autoFilter = {
    from: { row: startHeaderRow, column: 1 },
    to: { row: startHeaderRow + rows.length, column: headers.length },
  };

  const rawBuf = await workbook.xlsx.writeBuffer();
  const buffer = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
  let { localPath, savedToDocuments } = writeSafeLocalCopy(buffer, filename, folder);

  if (desktopAgentHub.isConnected()) {
    const remoteSave = await desktopAgentHub.executeAction(
      "write_documents",
      { filename, folder, content_base64: buffer.toString("base64") },
      { source: "ai" }
    );
    if (remoteSave?.status === "success") {
      savedToDocuments = true;
      localPath = remoteSave.file_path || localPath;
    }
  }

  const meta = memory.saveWorkspaceFile({
    filename,
    format: "xlsx",
    mime_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    local_path: localPath,
    saved_to_documents: savedToDocuments,
    summary: `Excel workbook (${headers.length} columns, ${rows.length} rows)`,
    buffer,
  });

  const downloadUrl = `/api/files/${encodeURIComponent(meta.id)}/download`;
  memory.logEpisode(
    `Created Excel workbook '${filename}' (${rows.length} rows)${savedToDocuments ? " in Documents folder" : ""}.`,
    2
  );

  const msg = savedToDocuments
    ? `Created Excel file ${filename} with ${rows.length} rows and saved it directly in your PC Documents folder, Sir.`
    : `Created Excel file ${filename} with ${rows.length} rows, Sir. Tap Save to Documents to store it directly inside your PC Documents folder.`;

  return {
    status: "success",
    file: {
      id: meta.id,
      filename,
      format: "xlsx",
      mime_type: meta.mime_type,
      size_bytes: meta.size_bytes,
      download_url: downloadUrl,
      local_path: localPath,
      saved_to_documents: savedToDocuments,
      summary: meta.summary,
    },
    message: msg,
  };
}

export function createTextOrCsvDocument(params: {
  filename: string;
  content: string;
  format?: string;
  folder?: string;
}): {
  status: string;
  file: CreatedFilePayload;
  message: string;
} {
  const fmt = (params.format || "md").toLowerCase().replace(/^\./, "");
  const allowedFmt = ["csv", "md", "txt", "json"].includes(fmt) ? fmt : "txt";
  const base = sanitizeBaseName(params.filename, "Jarvis_Document");
  const filename = `${base}.${allowedFmt}`;
  const mimeMap: Record<string, string> = {
    csv: "text/csv; charset=utf-8",
    md: "text/markdown; charset=utf-8",
    txt: "text/plain; charset=utf-8",
    json: "application/json; charset=utf-8",
  };
  const buffer = Buffer.from(String(params.content || ""), "utf-8");
  const targetFolder = params.folder || "documents";
  let { localPath, savedToDocuments } = writeSafeLocalCopy(buffer, filename, targetFolder);
  if (desktopAgentHub.isConnected()) {
    savedToDocuments = true;
    void desktopAgentHub.executeAction(
      "write_documents",
      { filename, folder: targetFolder, content_base64: buffer.toString("base64") },
      { source: "ai" }
    );
  }
  const meta = memory.saveWorkspaceFile({
    filename,
    format: allowedFmt,
    mime_type: mimeMap[allowedFmt],
    local_path: localPath,
    saved_to_documents: savedToDocuments,
    summary: `${allowedFmt.toUpperCase()} document (${buffer.length} bytes)`,
    buffer,
  });

  const downloadUrl = `/api/files/${encodeURIComponent(meta.id)}/download`;
  memory.logEpisode(`Created document '${filename}' in Workspace Vault.`, 1);

  return {
    status: "success",
    file: {
      id: meta.id,
      filename,
      format: allowedFmt,
      mime_type: meta.mime_type,
      size_bytes: meta.size_bytes,
      download_url: downloadUrl,
      local_path: localPath,
      saved_to_documents: savedToDocuments,
      summary: meta.summary,
    },
    message: savedToDocuments
      ? `Saved ${filename} directly in your Documents folder, Sir.`
      : `Created ${filename}, Sir. Tap Save to Documents on the banner to save it to your PC folder.`,
  };
}

export function getPcEnvironmentInfo(): Record<string, any> {
  const home = os.homedir();
  const docs = path.join(home, "Documents");
  const hasDocs = fs.existsSync(docs);
  return {
    platform: os.platform(),
    arch: os.arch(),
    hostname: os.hostname(),
    documents_dir: docs,
    documents_writable: hasDocs,
    is_local_desktop: os.platform() === "win32" || os.platform() === "darwin",
  };
}
