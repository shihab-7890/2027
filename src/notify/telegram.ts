import type { HumanDecision, TradeDossier } from "@/core/types";

const TELEGRAM_TIMEOUT_MS = 8_000;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatDossierHtml(dossier: TradeDossier, footerLine: string): string {
  const arrow = dossier.direction === "LONG" ? "🟢 LONG" : "🔴 SHORT";
  return [
    `<b>${arrow} — ${escapeHtml(dossier.instrument)} (${escapeHtml(dossier.mode)})</b>`,
    `• <b>Magnet Swept:</b> ${escapeHtml(dossier.magnetSwept)}`,
    `• <b>HTF Bias:</b> ${escapeHtml(dossier.htfBias)}`,
    `• <b>Session:</b> ${escapeHtml(dossier.session)} | <b>ATR Ratio:</b> ${dossier.atrRatio}x`,
    `• <b>Entry:</b> <code>${dossier.intendedEntry.toFixed(2)}</code>`,
    `• <b>Stop-Loss:</b> <code>${dossier.stopLoss.toFixed(2)}</code>`,
    `• <b>Take-Profit:</b> <code>${dossier.takeProfit.toFixed(2)}</code> (${escapeHtml(dossier.targetLabel)})`,
    `• <b>Live Spread:</b> ${dossier.liveSpread} | <b>Net R:R:</b> <b>1 : ${dossier.netRR}</b>`,
    `• <b>Risk:</b> ${dossier.riskPct}%`,
    "",
    footerLine,
  ].join("\n");
}

export async function sendTelegramDossier(dossier: TradeDossier): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return false;

  const text = formatDossierHtml(dossier, "<i>Layer 4 Human Veto: Approve or Skip?</i>");

  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [
              { text: "✅ Approve (Track)", callback_data: `APPROVE:${dossier.id}` },
              { text: "🚫 Veto (Skip)", callback_data: `VETO:${dossier.id}` },
            ],
          ],
        },
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function answerTelegramCallback(callbackQueryId: string, text: string): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return;
  await fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
    body: JSON.stringify({ callback_query_id: callbackQueryId, text }),
  }).catch(() => undefined);
}

export async function editTelegramDossierResult(
  chatId: number | string,
  messageId: number,
  dossier: TradeDossier,
  decision: HumanDecision
): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return;
  const stamp =
    decision === "APPROVED"
      ? "✅ <b>APPROVED (Tracking in Desk)</b>"
      : "🚫 <b>VETOED (Skipped)</b>";

  await fetch(`https://api.telegram.org/bot${token}/editMessageText`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
    body: JSON.stringify({
      chat_id: chatId,
      message_id: messageId,
      text: formatDossierHtml(dossier, stamp),
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [] },
    }),
  }).catch(() => undefined);
}
