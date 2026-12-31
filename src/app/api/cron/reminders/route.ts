import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { bot, getAppUrl } from "@/lib/telegram/bot";
import { sendMascotSticker } from "@/lib/telegram/stickers";
import { dispatchAllGroupDigests, dispatchUserDigestIfDue } from "@/lib/telegram/digest";
import { escapeHtml, safeEqual } from "@/lib/validation";

export const dynamic = "force-dynamic";

function makeBtn(text: string, url: string) {
  if (url.startsWith("https://") && !url.includes("t.me")) {
    return { text, web_app: { url } };
  }
  return { text, url };
}

export async function GET(req: Request) {
  try {
    const cronSecret = process.env.CRON_SECRET;
    if (!cronSecret) {
      return NextResponse.json(
        { error: "Server misconfigured: CRON_SECRET missing" },
        { status: 500 }
      );
    }

    const authHeader = req.headers.get("authorization") || "";
    const bearerToken = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : "";
    const headerSecret = req.headers.get("x-cron-secret") || "";

    const isAuthorized =
      safeEqual(bearerToken, cronSecret) || safeEqual(headerSecret, cronSecret);

    if (!isAuthorized) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (!bot) {
      return NextResponse.json(
        { message: "Bot not initialized (TELEGRAM_BOT_TOKEN missing)" },
        { status: 200 }
      );
    }

    const url = new URL(req.url);
    const isForce = url.searchParams.get("force") === "true";
    const targetTelegramId = url.searchParams.get("target")?.trim() || "";

    // Only allow forced sends when explicitly targeting a single Telegram ID
    if (isForce && !/^\d+$/.test(targetTelegramId)) {
      return NextResponse.json(
        { error: "force=true requires a valid numeric target parameter" },
        { status: 400 }
      );
    }

    const now = new Date();
    const appUrl = getAppUrl();

    // Find users (include reading/finished books & goals for Book Spark digests)
    const users = await prisma.user.findMany({
      where: {
        ...(targetTelegramId ? { telegramId: targetTelegramId } : {}),
      },
      include: {
        userGoals: {
          select: { goalId: true },
        },
        userBooks: {
          include: { book: true },
        },
      },
    });

    let sentCount = 0;
    let skippedCount = 0;
    let errorCount = 0;
    let userDigestsSent = 0;

    for (const u of users) {
      // 0. Check if Book Spark DM Digest is due (Mon/Wed/Fri around 10:00 AM local by default)
      if (!isForce && u.digestFrequency && u.digestFrequency !== "off") {
        try {
          const digestSent = await dispatchUserDigestIfDue(bot, u, now, appUrl);
          if (digestSent) userDigestsSent++;
        } catch (digestErr: any) {
          errorCount++;
          console.error(`Failed to send digest to user ${u.id}:`, digestErr?.message || digestErr);
        }
      }

      if (!u.reminderTime || u.reminderTime.trim() === "") {
        skippedCount++;
        continue;
      }

      const userTz = u.timezone && u.timezone.trim() ? u.timezone : "UTC";
      let userTimeStr: string;
      let userDateStr: string;

      try {
        userTimeStr = new Intl.DateTimeFormat("en-GB", {
          timeZone: userTz,
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        }).format(now);
        userDateStr = new Intl.DateTimeFormat("en-CA", {
          timeZone: userTz,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(now);
      } catch {
        const currentHours = String(now.getUTCHours()).padStart(2, "0");
        const currentMinutes = String(now.getUTCMinutes()).padStart(2, "0");
        userTimeStr = `${currentHours}:${currentMinutes}`;
        userDateStr = now.toISOString().split("T")[0];
      }

      // Check if snoozed reminder is due
      const isSnoozedDue = Boolean(u.snoozedUntil && new Date(u.snoozedUntil) <= now);

      // Check if user has read today in their local timezone date
      let hasReadToday = false;
      if (u.lastReadAt) {
        try {
          const lastReadDateStr = new Intl.DateTimeFormat("en-CA", {
            timeZone: userTz,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
          }).format(new Date(u.lastReadAt));
          if (lastReadDateStr === userDateStr) {
            hasReadToday = true;
          }
        } catch {
          hasReadToday = false;
        }
      }

      // If user already read today, skip reminder and clear any leftover snooze
      if (hasReadToday && !isForce) {
        if (isSnoozedDue) {
          await prisma.user.update({
            where: { id: u.id },
            data: { snoozedUntil: null },
          });
        }
        skippedCount++;
        continue;
      }

      // If not snoozed and not forced: evaluate daily reminder window
      if (!isSnoozedDue && !isForce) {
        if (u.lastReminderDate === userDateStr) {
          skippedCount++;
          continue;
        }

        const [curH, curM] = userTimeStr.split(":").map(Number);
        const curMinutes = (isNaN(curH) ? 0 : curH) * 60 + (isNaN(curM) ? 0 : curM);

        const [remH, remM] = (u.reminderTime || "20:30").split(":").map(Number);
        const remMinutes = (isNaN(remH) ? 20 : remH) * 60 + (isNaN(remM) ? 30 : remM);

        const diff = Math.abs(curMinutes - remMinutes);
        const minDiff = Math.min(diff, 1440 - diff);

        // Window match: within 20 minutes of selected reminder time
        if (minDiff > 20) {
          skippedCount++;
          continue;
        }
      }

      // Atomically claim the send slot BEFORE contacting Telegram to prevent duplicate sends
      // from overlapping cron runs or retries.
      if (!isForce) {
        if (isSnoozedDue) {
          const claim = await prisma.user.updateMany({
            where: {
              id: u.id,
              snoozedUntil: { lte: now },
            },
            data: {
              snoozedUntil: null,
              lastReminderDate: userDateStr,
            },
          });
          if (claim.count === 0) {
            skippedCount++;
            continue;
          }
        } else {
          const claim = await prisma.user.updateMany({
            where: {
              id: u.id,
              OR: [
                { lastReminderDate: null },
                { lastReminderDate: { not: userDateStr } },
              ],
            },
            data: {
              lastReminderDate: userDateStr,
              snoozedUntil: null,
            },
          });
          if (claim.count === 0) {
            skippedCount++;
            continue;
          }
        }
      }

      // Check focus book (prefer activeBookId among READING books)
      const readingUserBooks = u.userBooks.filter((ub) => ub.status === "READING");
      const activeUserBook =
        (u.activeBookId && readingUserBooks.find((ub) => ub.bookId === u.activeBookId)) ||
        readingUserBooks[0];
      const activeBook = activeUserBook?.book;
      const bookTitle = escapeHtml(activeBook ? activeBook.title : "your focus book");
      const dailyTarget = u.dailyTarget || 15;

      // Evaluate if missed yesterday (over 34 hours since last read) -> Screen T3 Missed Day
      const isMissedDay = u.lastReadAt
        ? now.getTime() - new Date(u.lastReadAt).getTime() > 34 * 60 * 60 * 1000
        : false;

      try {
        // Send message and mascot sticker inside the same try/catch so failed sends don't orphan stickers
        if (isMissedDay && !isSnoozedDue) {
          await bot.api.sendMessage(
            u.telegramId,
            `<b>Missed yesterday?</b>\n` +
              `That’s okay. Even 5 minutes counts.\n\n` +
              `Never miss twice — show up for just 5 minutes today.`,
            {
              parse_mode: "HTML",
              reply_markup: {
                inline_keyboard: [
                  [
                    makeBtn("Read 5 minutes ⏱️", `${appUrl}?action=timer&target=5`),
                    makeBtn("Log a session 📝", `${appUrl}?action=log`),
                  ],
                  [
                    { text: "Change my reminder ⚙️", callback_data: "change_time" },
                  ],
                ],
              },
            }
          );
          await sendMascotSticker(bot, u.telegramId, "mascot_sleepy.webp", appUrl);
        } else {
          const headline = isSnoozedDue
            ? `<b>⏰ Snooze Complete — Time to read!</b>\n`
            : `<b>Time to read.</b>\n`;

          await bot.api.sendMessage(
            u.telegramId,
            `${headline}${dailyTarget} minutes with <i>${bookTitle}</i>. That’s all.`,
            {
              parse_mode: "HTML",
              reply_markup: {
                inline_keyboard: [
                  [
                    makeBtn("I’m reading now ⏱️", `${appUrl}?action=timer`),
                  ],
                  [
                    { text: "Snooze 30 min ⏰", callback_data: "snooze:30" },
                    { text: "Change time ⚙️", callback_data: "change_time" },
                  ],
                  [
                    makeBtn("Open Library ↗", `${appUrl}?tab=library`),
                  ],
                ],
              },
            }
          );
          await sendMascotSticker(bot, u.telegramId, "mascot_curious.webp", appUrl);
        }

        sentCount++;
      } catch (sendErr: any) {
        errorCount++;
        console.error(
          `Failed to send reminder to user ${u.id}:`,
          sendErr?.message || sendErr
        );
      }
    }

    // Dispatch storytelling / Book Spark digest to ALL active registered Telegram groups (atomic dedup per group)
    let groupsPosted = 0;
    let groupsSkipped = 0;
    let groupErrors = 0;
    if (!targetTelegramId) {
      try {
        const groupRes = await dispatchAllGroupDigests(bot, now, appUrl, false);
        groupsPosted = groupRes.sentCount;
        groupsSkipped = groupRes.skippedCount;
        groupErrors = groupRes.errorCount;
        errorCount += groupRes.errorCount;
      } catch (groupErr: any) {
        errorCount++;
        groupErrors++;
        console.error("Failed to dispatch group digests:", groupErr);
      }
    }

    return NextResponse.json({
      success: true,
      remindersSent: sentCount,
      userDigestsSent,
      groupsPosted,
      groupsSkipped,
      groupErrors,
      skippedCount,
      errorCount,
      nowUtc: now.toISOString(),
    });
  } catch (error) {
    console.error("Error in GET /api/cron/reminders:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
