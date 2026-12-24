import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { getDeskStore } from "@/db/store";
import { answerTelegramCallback, editTelegramDossierResult } from "@/notify/telegram";
import { getDeskRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function timingSafeMatch(expected: string, provided: string | null): boolean {
  if (!provided) return false;
  const a = Buffer.from(expected, "utf-8");
  const b = Buffer.from(provided, "utf-8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export async function POST(request: Request) {
  const secret = (process.env.TELEGRAM_WEBHOOK_SECRET || "").trim();
  if (secret) {
    const header = request.headers.get("x-telegram-bot-api-secret-token");
    if (!timingSafeMatch(secret, header)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
  }

  let update: {
    callback_query?: {
      id: string;
      data?: string;
      message?: {
        message_id: number;
        chat?: { id: number };
      };
    };
  };
  try {
    update = (await request.json()) as typeof update;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!update || typeof update !== "object" || Array.isArray(update)) {
    return NextResponse.json({ error: "JSON body must be an object" }, { status: 400 });
  }

  const cb = update.callback_query;
  if (!cb?.data) {
    return NextResponse.json({ ok: true });
  }

  const sepIdx = cb.data.indexOf(":");
  const action = sepIdx > 0 ? cb.data.slice(0, sepIdx) : "";
  const dossierId = sepIdx > 0 ? cb.data.slice(sepIdx + 1) : "";

  if ((action === "APPROVE" || action === "VETO") && dossierId) {
    const decision = action === "APPROVE" ? "APPROVED" : "VETOED";
    const updated = getDeskStore().updateDecision(dossierId, decision, "Decided via Telegram");
    if (updated) {
      getDeskRuntime().patchCachedSignal(updated);
      await answerTelegramCallback(cb.id, `Logged: ${decision}`);
      if (cb.message?.chat?.id && cb.message?.message_id) {
        await editTelegramDossierResult(
          cb.message.chat.id,
          cb.message.message_id,
          updated,
          decision
        );
      }
    } else {
      await answerTelegramCallback(cb.id, "Dossier not found");
    }
  }

  return NextResponse.json({ ok: true });
}
