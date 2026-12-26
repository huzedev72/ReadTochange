import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { validateTelegramInitData } from "@/lib/telegram/auth";
import { ALLOWED_FEEDBACK_SOURCES, cleanString, escapeHtml } from "@/lib/validation";

export const dynamic = "force-dynamic";

const MAX_FEEDBACK_PER_HOUR = 5;

function getAdminTelegramId(): string {
  return process.env.ADMIN_TELEGRAM_ID?.trim() || "";
}

export async function POST(req: Request) {
  try {
    const authHeader = req.headers.get("x-telegram-init-data");
    const { user: tgUser, isValid } = validateTelegramInitData(authHeader);

    if (!isValid) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const telegramId = String(tgUser.id);
    const username = tgUser.username ? String(tgUser.username).slice(0, 64) : null;
    const firstName = tgUser.first_name ? String(tgUser.first_name).slice(0, 64) : null;

    const body = await req.json();
    const cleanMessage = cleanString(body?.message, 500);
    if (!cleanMessage) {
      return NextResponse.json({ error: "Message is required (max 500 characters)" }, { status: 400 });
    }

    const rawSource = typeof body?.source === "string" ? body.source : "webapp";
    const source = ALLOWED_FEEDBACK_SOURCES.has(rawSource) ? rawSource : "webapp";

    // Basic per-user rate limiting: max 5 feedback notes per hour
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const recentCount = await prisma.feedback.count({
      where: {
        telegramId,
        createdAt: { gte: oneHourAgo },
      },
    });
    if (recentCount >= MAX_FEEDBACK_PER_HOUR) {
      return NextResponse.json(
        { error: "Too many feedback notes. Please wait a bit before sending another." },
        { status: 429 }
      );
    }

    // 1. Persist feedback to database using verified Telegram identity
    const feedback = await prisma.feedback.create({
      data: {
        message: cleanMessage,
        source,
        telegramId,
        username,
        firstName,
      },
    });

    // 2. Alert founder via Telegram bot
    const adminId = getAdminTelegramId();
    if (adminId) {
      try {
        const { bot } = await import("@/lib/telegram/bot");
        if (bot) {
          const userIdentifier = username
            ? `@${escapeHtml(username)} (${escapeHtml(firstName || "Reader")})`
            : escapeHtml(firstName || `User ${telegramId}`);

          const htmlMessage =
            `📬 <b>New User Feedback!</b>\n\n` +
            `<b>From:</b> ${userIdentifier}\n` +
            `<b>Source:</b> <code>${escapeHtml(source)}</code>\n\n` +
            `"${escapeHtml(cleanMessage)}"`;

          try {
            await bot.api.sendMessage(adminId, htmlMessage, { parse_mode: "HTML" });
          } catch {
            const plainMessage =
              `📬 New User Feedback!\n\n` +
              `From: ${username ? "@" + username : firstName || "Anonymous"}\n` +
              `Source: ${source}\n\n` +
              `Note:\n"${cleanMessage}"`;
            await bot.api.sendMessage(adminId, plainMessage);
          }
        }
      } catch (notifyErr) {
        console.warn("Could not forward feedback to admin Telegram chat:", notifyErr);
      }
    }

    return NextResponse.json({
      success: true,
      message: "Thank you! Your feedback has been delivered to the creator.",
      id: feedback.id,
    });
  } catch (err: any) {
    console.error("Feedback error:", err);
    return NextResponse.json({ error: "Failed to submit feedback" }, { status: 500 });
  }
}
