import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ZIP_FILENAME = "FINAGE_PHASE10B_COMPLETE_RESEARCH.zip";
const ZIP_RELATIVE_PATH = path.join(
  "data",
  "audit",
  "phase10b",
  ZIP_FILENAME
);

function getVerifiedZipStat(): { filePath: string; size: number } | null {
  const filePath = path.resolve(process.cwd(), ZIP_RELATIVE_PATH);
  if (!fs.existsSync(filePath)) return null;
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size <= 0) return null;
  return { filePath, size: stat.size };
}

function buildHeaders(size: number): HeadersInit {
  return {
    "Content-Type": "application/zip",
    "Content-Disposition": `attachment; filename="${ZIP_FILENAME}"; filename*=UTF-8''${ZIP_FILENAME}`,
    "Content-Length": String(size),
    "Cache-Control": "private, no-store, max-age=0",
    "X-Robots-Tag": "noindex, nofollow, noarchive",
    "X-Content-Type-Options": "nosniff",
  };
}

export async function HEAD() {
  const info = getVerifiedZipStat();
  if (!info) {
    return NextResponse.json(
      { error: "Phase 10B research ZIP not found." },
      { status: 404, headers: { "Cache-Control": "private, no-store" } }
    );
  }
  return new NextResponse(null, {
    status: 200,
    headers: buildHeaders(info.size),
  });
}

export async function GET() {
  const info = getVerifiedZipStat();
  if (!info) {
    return NextResponse.json(
      { error: "Phase 10B research ZIP not found." },
      { status: 404, headers: { "Cache-Control": "private, no-store" } }
    );
  }

  const nodeStream = fs.createReadStream(/*turbopackIgnore: true*/ info.filePath);
  const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;

  return new NextResponse(webStream, {
    status: 200,
    headers: buildHeaders(info.size),
  });
}
