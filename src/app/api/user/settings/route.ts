import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { validateTelegramInitData } from "@/lib/telegram/auth";
import {
  ALLOWED_DIGEST_FREQUENCIES,
  ALLOWED_DIGEST_MODES,
  ALLOWED_GOAL_IDS,
  isValidReminderTime,
  isValidTimeZone,
  parseBoundedInt,
} from "@/lib/validation";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  try {
    const authHeader = req.headers.get("x-telegram-init-data");
    const { user: tgUser, isValid } = validateTelegramInitData(authHeader);

    if (!isValid) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const telegramId = String(tgUser.id);
    const body = await req.json();
    const {
      dailyTarget,
      reminderTime,
      selectedGoalIds,
      timezone,
      timezoneOffset,
      digestFrequency,
      digestMode,
    } = body;

    const user = await prisma.user.findUnique({
      where: { telegramId },
    });

    if (!user) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    // 1. Update user fields (strictly validated)
    const safeDailyTarget =
      dailyTarget !== undefined ? parseBoundedInt(dailyTarget, 1, 240) : null;
    const safeReminderTime = isValidReminderTime(reminderTime)
      ? reminderTime
      : undefined;
    const safeTimezone = isValidTimeZone(timezone) ? timezone.trim() : undefined;
    const safeOffset =
      timezoneOffset !== undefined ? parseBoundedInt(timezoneOffset, -840, 840) : null;
    const safeDigestFrequency =
      typeof digestFrequency === "string" && ALLOWED_DIGEST_FREQUENCIES.has(digestFrequency)
        ? digestFrequency
        : undefined;
    const safeDigestMode =
      typeof digestMode === "string" && ALLOWED_DIGEST_MODES.has(digestMode)
        ? digestMode
        : undefined;

    await prisma.user.update({
      where: { id: user.id },
      data: {
        dailyTarget: safeDailyTarget ?? undefined,
        reminderTime: safeReminderTime,
        timezone: safeTimezone,
        timezoneOffset: safeOffset ?? undefined,
        digestFrequency: safeDigestFrequency,
        digestMode: safeDigestMode,
        ...(safeReminderTime ? { snoozedUntil: null } : {}),
      },
    });

    // 2. Update selected goals if provided (allowlisted, deduplicated, capped at 3)
    if (Array.isArray(selectedGoalIds)) {
      const uniqueValidGoals = Array.from(
        new Set(
          selectedGoalIds
            .filter((g): g is string => typeof g === "string")
            .map((g) => g.trim().toLowerCase())
            .filter((g) => ALLOWED_GOAL_IDS.has(g))
        )
      ).slice(0, 3);

      await prisma.userGoal.deleteMany({
        where: { userId: user.id },
      });

      if (uniqueValidGoals.length > 0) {
        await prisma.userGoal.createMany({
          data: uniqueValidGoals.map((goalId) => ({
            userId: user.id,
            goalId,
          })),
        });
      }
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error in /api/user/settings:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
