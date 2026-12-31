import { Bot, InlineKeyboard, InputFile } from "grammy";
import { prisma } from "@/lib/db";
import { sendMascotSticker } from "./stickers";
import { evaluateUserStreak } from "@/lib/streak";
import { escapeHtml, isValidBookId, isValidReminderTime } from "@/lib/validation";
import {
  buildStoryReplyMarkup,
  dispatchAllGroupDigests,
  formatBookSparkHtml,
  formatStoryPostHtml,
  pickApprovedStoryForTarget,
  pickDigestBookForGroup,
  pickDigestBookForUser,
  sendBookSparkMessage,
  sendStoryStickerFirst,
} from "./digest";
import { draftStoryWithGemini } from "./story_ai";

const token = process.env.TELEGRAM_BOT_TOKEN;

// Create bot instance if token is provided
export const bot = token ? new Bot(token) : null;

// T1 Goal definitions matching ReadToChange UI Direction
export const T1_GOALS = [
  { id: "discipline", label: "Discipline" },
  { id: "productivity", label: "Productivity" },
  { id: "communication", label: "Communication" },
  { id: "business", label: "Business" },
  { id: "finance", label: "Finance" },
  { id: "psychology", label: "Psychology" },
  { id: "leadership", label: "Leadership" },
  { id: "learning", label: "Learning" },
];

export function getAppUrl(path = ""): string {
  let base = process.env.NEXT_PUBLIC_APP_URL || "";

  // In production / on Vercel, ignore any leftover local tunnel URLs or deployment-specific hash URLs
  if (
    !base ||
    base.includes("trycloudflare.com") ||
    base.includes("localtunnel.me") ||
    base.includes("-huze2.vercel.app") ||
    base.includes("-projects.vercel.app")
  ) {
    base = "https://readtochange.vercel.app";
  }

  base = base.replace(/\/+$/, "");
  if (!path) return base;
  return `${base}${path.startsWith("?") ? path : "/" + path}`;
}

export function getAdminTelegramId(): string {
  return process.env.ADMIN_TELEGRAM_ID?.trim() || "";
}

export { escapeHtml };

export function buildGoalKeyboard(selectedGoalIds: string[], appUrl: string): InlineKeyboard {
  const kb = new InlineKeyboard();

  for (let i = 0; i < T1_GOALS.length; i += 2) {
    const g1 = T1_GOALS[i];
    const g2 = T1_GOALS[i + 1];

    const label1 = selectedGoalIds.includes(g1.id) ? `✓ ${g1.label}` : g1.label;
    kb.text(label1, `toggle_goal:${g1.id}`);

    if (g2) {
      const label2 = selectedGoalIds.includes(g2.id) ? `✓ ${g2.label}` : g2.label;
      kb.text(label2, `toggle_goal:${g2.id}`);
    }
    kb.row();
  }

  // Row 5: Show me my books ->
  const deepUrl =
    selectedGoalIds.length > 0
      ? getAppUrl(`?goals=${selectedGoalIds.join(",")}`)
      : appUrl;

  // Telegram Bot API only allows webApp buttons on HTTPS domains that do NOT contain t.me
  // For t.me links or standard web URLs, use kb.url()
  if (deepUrl.startsWith("https://") && !deepUrl.includes("t.me")) {
    kb.webApp("Show me my books →", deepUrl);
  } else {
    kb.url("Show me my books →", deepUrl);
  }
  return kb;
}

async function isGroupAdminOrFounder(ctx: any): Promise<boolean> {
  const senderId = String(ctx.from?.id || "");
  const adminId = getAdminTelegramId();
  if (adminId && senderId === adminId) return true;
  if (!ctx.chat || ctx.chat.type === "private") return false;
  try {
    const member = await ctx.api.getChatMember(ctx.chat.id, ctx.from.id);
    return member.status === "creator" || member.status === "administrator";
  } catch {
    return false;
  }
}

if (bot) {
  // Auto-register Telegram groups when the bot is added, and deactivate when removed
  bot.on("my_chat_member", async (ctx) => {
    const chat = ctx.myChatMember.chat;
    if (chat.type !== "group" && chat.type !== "supergroup") return;

    const newStatus = ctx.myChatMember.new_chat_member.status;
    const oldStatus = ctx.myChatMember.old_chat_member.status;
    const chatId = String(chat.id);
    const title = (chat as any).title || "Community Group";
    const addedBy = ctx.from?.id ? String(ctx.from.id) : null;

    const isNowInGroup = newStatus === "member" || newStatus === "administrator";
    const wasInGroup = oldStatus === "member" || oldStatus === "administrator";

    try {
      if (isNowInGroup) {
        const defaultHourRaw = parseInt(process.env.DIGEST_UTC_HOUR || "14", 10);
        const defaultHour =
          Number.isFinite(defaultHourRaw) && defaultHourRaw >= 0 && defaultHourRaw <= 23
            ? defaultHourRaw
            : 14;

        await prisma.communityGroup.upsert({
          where: { chatId },
          update: { title, type: chat.type, isActive: true },
          create: {
            chatId,
            title,
            type: chat.type,
            isActive: true,
            digestFrequency: "3x_week",
            digestUtcHour: defaultHour,
            addedByTelegramId: addedBy,
          },
        });

        if (!wasInGroup) {
          const kb = new InlineKeyboard().url(
            "Open ReadToChange →",
            `https://t.me/${(process.env.TELEGRAM_BOT_USERNAME || "Read_To_changebot").replace(/^@/, "")}?start=discover`
          );
          await ctx.reply(
            `👋 <b>Thanks for adding ReadToChange!</b>\n\n` +
              `I'll share a thoughtful Book Story here every <b>Mon / Wed / Fri</b> (around ${defaultHour}:00 UTC) with a button to explore inside the ReadToChange Mini App.\n\n` +
              `<i>Group admins can control the schedule anytime:</i>\n` +
              `/group_schedule · /group_pause · /group_resume`,
            { parse_mode: "HTML", reply_markup: kb }
          );
        }
      } else if (newStatus === "left" || newStatus === "kicked") {
        await prisma.communityGroup.updateMany({
          where: { chatId },
          data: { isActive: false },
        });
      }
    } catch (e) {
      console.error("my_chat_member handler error:", e);
    }
  });

  // Group Admin Commands (for managing per-group Book Story schedule)
  bot.command("group_enable", async (ctx) => {
    if (!ctx.chat || (ctx.chat.type !== "group" && ctx.chat.type !== "supergroup")) {
      return ctx.reply("Run this command inside a Telegram group to enable Book Stories there.");
    }
    if (!(await isGroupAdminOrFounder(ctx))) {
      return ctx.reply("🔒 Only group admins can change Book Story settings.");
    }
    const defaultHourRaw = parseInt(process.env.DIGEST_UTC_HOUR || "14", 10);
    const defaultHour =
      Number.isFinite(defaultHourRaw) && defaultHourRaw >= 0 && defaultHourRaw <= 23
        ? defaultHourRaw
        : 14;
    const chatId = String(ctx.chat.id);
    const title = (ctx.chat as any).title || "Community Group";
    try {
      await prisma.communityGroup.upsert({
        where: { chatId },
        update: { title, type: ctx.chat.type, isActive: true, digestFrequency: "3x_week" },
        create: {
          chatId,
          title,
          type: ctx.chat.type,
          isActive: true,
          digestFrequency: "3x_week",
          digestUtcHour: defaultHour,
          addedByTelegramId: ctx.from?.id ? String(ctx.from.id) : null,
        },
      });
      await ctx.reply(
        `✅ <b>Book Stories enabled for ${escapeHtml(title)}!</b>\nSchedule: <b>Mon / Wed / Fri</b> around ${defaultHour}:00 UTC.`,
        { parse_mode: "HTML" }
      );
    } catch (e) {
      console.error("group_enable error:", e);
      await ctx.reply("Could not enable this group right now.");
    }
  });

  bot.command("group_pause", async (ctx) => {
    if (!ctx.chat || (ctx.chat.type !== "group" && ctx.chat.type !== "supergroup")) {
      return ctx.reply("Run this command inside a Telegram group.");
    }
    if (!(await isGroupAdminOrFounder(ctx))) {
      return ctx.reply("🔒 Only group admins can pause Book Stories.");
    }
    await prisma.communityGroup.updateMany({
      where: { chatId: String(ctx.chat.id) },
      data: { digestFrequency: "off" },
    });
    await ctx.reply("⏸ Book Stories paused for this group. Use /group_resume anytime to turn them back on.");
  });

  bot.command("group_resume", async (ctx) => {
    if (!ctx.chat || (ctx.chat.type !== "group" && ctx.chat.type !== "supergroup")) {
      return ctx.reply("Run this command inside a Telegram group.");
    }
    if (!(await isGroupAdminOrFounder(ctx))) {
      return ctx.reply("🔒 Only group admins can resume Book Stories.");
    }
    const chatId = String(ctx.chat.id);
    const title = (ctx.chat as any).title || "Community Group";
    await prisma.communityGroup.upsert({
      where: { chatId },
      update: { title, isActive: true, digestFrequency: "3x_week" },
      create: { chatId, title, type: ctx.chat.type, isActive: true, digestFrequency: "3x_week" },
    });
    await ctx.reply("▶️ Book Stories resumed! Default schedule: <b>Mon / Wed / Fri</b>.", {
      parse_mode: "HTML",
    });
  });

  bot.command("group_schedule", async (ctx) => {
    if (!ctx.chat || (ctx.chat.type !== "group" && ctx.chat.type !== "supergroup")) {
      return ctx.reply("Run this command inside a Telegram group.");
    }
    if (!(await isGroupAdminOrFounder(ctx))) {
      return ctx.reply("🔒 Only group admins can change the schedule.");
    }
    const kb = new InlineKeyboard()
      .text("3×/wk (Mon/Wed/Fri)", "grp_sched:3x_week")
      .row()
      .text("Weekly (Mon)", "grp_sched:weekly")
      .text("Daily", "grp_sched:daily")
      .row()
      .text("Pause (Off)", "grp_sched:off");
    await ctx.reply("🗓 <b>Choose how often ReadToChange posts a Book Story here:</b>", {
      parse_mode: "HTML",
      reply_markup: kb,
    });
  });

  bot.callbackQuery(/^grp_sched:(3x_week|weekly|daily|off)$/, async (ctx) => {
    if (!ctx.chat || (ctx.chat.type !== "group" && ctx.chat.type !== "supergroup")) {
      return ctx.answerCallbackQuery();
    }
    if (!(await isGroupAdminOrFounder(ctx))) {
      return ctx.answerCallbackQuery({ text: "Only group admins can change this.", show_alert: true });
    }
    const freq = ctx.match[1];
    const chatId = String(ctx.chat.id);
    const title = (ctx.chat as any).title || "Community Group";
    await prisma.communityGroup.upsert({
      where: { chatId },
      update: { title, isActive: true, digestFrequency: freq },
      create: { chatId, title, type: ctx.chat.type, isActive: true, digestFrequency: freq },
    });
    const labels: Record<string, string> = {
      "3x_week": "3× per week (Mon/Wed/Fri)",
      weekly: "Weekly (Monday)",
      daily: "Daily",
      off: "Paused",
    };
    await ctx.answerCallbackQuery({ text: `Saved: ${labels[freq]}` });
    await ctx.reply(`✅ Group Book Story schedule updated to: <b>${escapeHtml(labels[freq])}</b>`, {
      parse_mode: "HTML",
    });
  });

  // Screen T1 · Welcome (/start)
  bot.command("start", async (ctx) => {
    const telegramId = String(ctx.from?.id);
    const firstName = ctx.from?.first_name || "Reader";
    const username = ctx.from?.username;

    let user = null;
    try {
      user = await prisma.user.upsert({
        where: { telegramId },
        update: { firstName, username },
        create: {
          telegramId,
          firstName,
          username,
          dailyTarget: 15,
          reminderTime: "20:30",
          userGoals: {
            create: [
              { goalId: "discipline" },
              { goalId: "communication" },
            ],
          },
        },
        include: {
          userGoals: true,
          userBooks: {
            where: { status: "READING" },
            include: { book: true },
          },
        },
      });
    } catch (e) {
      console.error("Failed to upsert user on /start:", e);
    }

    const appUrl = getAppUrl();

    // Handle deep-link start payloads from community group posts (/start book_<id> or /start discover)
    const startPayload = typeof ctx.match === "string" ? ctx.match.trim() : "";
    if (startPayload.startsWith("book_")) {
      const bookId = startPayload.slice(5);
      if (isValidBookId(bookId)) {
        try {
          const book = await prisma.book.findUnique({ where: { id: bookId } });
          if (book && !book.isCustom) {
            await sendBookSparkMessage(bot, String(ctx.chat?.id || telegramId), book, {
              isGroup: false,
              sourceType: "discover",
              appUrl,
            });
            return;
          }
        } catch (e) {
          console.error("Failed to handle /start book_ deep link:", e);
        }
      }
    } else if (startPayload === "discover") {
      const discoverKb = new InlineKeyboard();
      const discoverUrl = `${appUrl}?tab=discover`;
      if (discoverUrl.startsWith("https://") && !discoverUrl.includes("t.me")) {
        discoverKb.webApp("Explore Books in ReadToChange →", discoverUrl);
      } else {
        discoverKb.url("Explore Books in ReadToChange →", discoverUrl);
      }
      return ctx.reply(
        `📚 <b>Discover your next growth book</b>\n\nPick a book that matches your goals and start building a 15-minute daily habit.`,
        {
          parse_mode: "HTML",
          reply_markup: discoverKb,
        }
      );
    }

    // Set persistent bottom-left chat menu button to 'Read' (if valid https webapp URL)
    if (ctx.chat?.id) {
      try {
        if (appUrl.startsWith("https://") && !appUrl.includes("t.me")) {
          await bot.api.setChatMenuButton({
            chat_id: ctx.chat.id,
            menu_button: {
              type: "web_app",
              text: "Open ReadToChange 📖",
              web_app: { url: appUrl },
            },
          });
        }
      } catch (e) {
        // Safe fallback if bot has restricted permissions
      }
    }

    // If user is returning and already has an active reading book, greet with their active progress!
    const readingBook =
      user?.userBooks?.find((ub) => ub.bookId === user.activeBookId)?.book ||
      user?.userBooks?.[0]?.book;

    if (readingBook) {
      const streak = user?.streakDays || 0;
      const returningHtml =
        `<b>Welcome back, ${escapeHtml(firstName)}! 🔥</b>\n\n` +
        `📖 <b>Current Book:</b> ${escapeHtml(readingBook.title)}\n` +
        `🎯 <b>Daily Target:</b> ${user?.dailyTarget || 15} min / day\n` +
        `⚡ <b>Streak:</b> ${streak} day${streak === 1 ? "" : "s"}\n\n` +
        `Ready for today's reading session?`;

      const kb = new InlineKeyboard()
        .webApp("Continue Reading 📖", appUrl)
        .row()
        .text("Change Goals 🎯", "show_goal_picker");

      await sendMascotSticker(bot, ctx.chat?.id || telegramId, "mascot_happy.webp", appUrl);

      return ctx.reply(returningHtml, {
        parse_mode: "HTML",
        reply_markup: kb,
      });
    }

    const currentGoals = user?.userGoals ? user.userGoals.map((ug) => ug.goalId) : ["discipline", "communication"];
    const keyboard = buildGoalKeyboard(currentGoals, appUrl);
    const welcomeHtml =
      `<b>Welcome to ReadToChange.</b>\n` +
      `Books are the input. Change is the outcome.\n\n` +
      `What do you want to improve? Pick up to 3.`;

    await sendMascotSticker(bot, ctx.chat?.id || telegramId, "mascot_happy.webp", appUrl);

    await ctx.reply(welcomeHtml, {
      parse_mode: "HTML",
      reply_markup: keyboard,
    });
  });

  bot.callbackQuery("show_goal_picker", async (ctx) => {
    const telegramId = String(ctx.from?.id);
    const appUrl = getAppUrl();
    try {
      const user = await prisma.user.findUnique({
        where: { telegramId },
        include: { userGoals: true },
      });
      const currentGoals = user?.userGoals ? user.userGoals.map((ug) => ug.goalId) : ["discipline", "communication"];
      const keyboard = buildGoalKeyboard(currentGoals, appUrl);
      await ctx.reply("Select your personal growth goals (up to 3):", {
        reply_markup: keyboard,
      });
    } catch (e) {
      console.error("show_goal_picker error:", e);
    }
  });

  // T1 Interactive Goal Toggle Callback
  bot.callbackQuery(/^toggle_goal:(.+)$/, async (ctx) => {
    const goalId = ctx.match[1];
    if (!T1_GOALS.some((g) => g.id === goalId)) {
      await ctx.answerCallbackQuery();
      return;
    }
    const telegramId = String(ctx.from?.id);
    const appUrl = getAppUrl();

    try {
      const user = await prisma.user.findUnique({
        where: { telegramId },
        include: { userGoals: true },
      });

      if (!user) {
        await ctx.answerCallbackQuery({ text: "Please send /start first." });
        return;
      }

      const currentGoalIds = user.userGoals.map((ug) => ug.goalId);
      const isAlreadySelected = currentGoalIds.includes(goalId);

      let updatedGoals: string[] = [];
      if (isAlreadySelected) {
        // Remove
        await prisma.userGoal.deleteMany({
          where: {
            userId: user.id,
            goalId,
          },
        });
        updatedGoals = currentGoalIds.filter((id) => id !== goalId);
        await ctx.answerCallbackQuery();
      } else {
        // Check cap of 3 goals
        if (currentGoalIds.length >= 3) {
          await ctx.answerCallbackQuery({
            text: "You can pick up to 3 goals. Uncheck one first to choose another.",
            show_alert: true,
          });
          return;
        }

        // Ensure goal exists in Goal table
        await prisma.goal.upsert({
          where: { id: goalId },
          update: {},
          create: {
            id: goalId,
            label: T1_GOALS.find((g) => g.id === goalId)?.label || goalId,
            description: "Personal Growth Goal",
          },
        });

        // Add to userGoals
        await prisma.userGoal.upsert({
          where: {
            userId_goalId: { userId: user.id, goalId },
          },
          update: {},
          create: {
            userId: user.id,
            goalId,
          },
        });
        updatedGoals = [...currentGoalIds, goalId];
        await ctx.answerCallbackQuery();
      }

      // Re-render keyboard in place
      const newKeyboard = buildGoalKeyboard(updatedGoals, appUrl);
      await ctx.editMessageReplyMarkup({
        reply_markup: newKeyboard,
      });
    } catch (e) {
      console.error("Error toggling goal in Telegram:", e);
      await ctx.answerCallbackQuery();
    }
  });

  // T2 Snooze Callback (Saves snoozedUntil in database unless user already read today)
  bot.callbackQuery("snooze:30", async (ctx) => {
    const telegramId = String(ctx.from?.id);
    const snoozedUntil = new Date(Date.now() + 30 * 60 * 1000);

    try {
      const user = await prisma.user.findUnique({ where: { telegramId } });
      if (user) {
        const evalResult = evaluateUserStreak(
          user.lastReadAt,
          user.streakDays,
          user.timezone || "UTC"
        );
        if (evalResult.hasReadToday) {
          await ctx.answerCallbackQuery({ text: "You already read today!" });
          return;
        }
      }
      await prisma.user.updateMany({
        where: { telegramId },
        data: { snoozedUntil },
      });
    } catch (e) {
      console.error("Error setting snooze in DB:", e);
    }

    await ctx.answerCallbackQuery({ text: "Snoozed for 30 min!" });
    await ctx.reply("⏰ *Snoozed for 30 minutes.* We’ll ping you then to keep your reading flame burning!", {
      parse_mode: "Markdown",
    });
  });

  // T2 & T3 Change Reminder Time
  bot.callbackQuery("change_time", async (ctx) => {
    await ctx.answerCallbackQuery();

    const timeKb = new InlineKeyboard()
      .text("07:30 Morning", "set_time:07:30")
      .text("13:00 Lunch", "set_time:13:00")
      .row()
      .text("20:30 Evening", "set_time:20:30")
      .text("22:00 Bedtime", "set_time:22:00");

    await ctx.reply("⏰ *Choose your ideal daily reading time:*", {
      parse_mode: "Markdown",
      reply_markup: timeKb,
    });
  });

  // Save selected reminder time
  bot.callbackQuery(/^set_time:(.+)$/, async (ctx) => {
    const chosenTime = ctx.match[1];
    if (!isValidReminderTime(chosenTime)) {
      await ctx.answerCallbackQuery({ text: "Invalid time." });
      return;
    }
    const telegramId = String(ctx.from?.id);

    try {
      await prisma.user.updateMany({
        where: { telegramId },
        data: { reminderTime: chosenTime, snoozedUntil: null },
      });
      await ctx.answerCallbackQuery({ text: `Reminder set to ${chosenTime}!` });
      await ctx.reply(`✅ Your daily reading reminder is now set to *${chosenTime}*.`, {
        parse_mode: "Markdown",
      });
    } catch (e) {
      console.error("Error setting reminder time:", e);
      await ctx.answerCallbackQuery();
    }
  });

  // /streak command
  bot.command("streak", async (ctx) => {
    const telegramId = String(ctx.from?.id);
    try {
      const user = await prisma.user.findUnique({
        where: { telegramId },
        include: {
          userBooks: {
            where: { status: "READING" },
            include: { book: true },
            orderBy: { updatedAt: "desc" },
          },
        },
      });

      if (!user) {
        return ctx.reply("Start your reading journey first! Use /start.");
      }

      const activeBook =
        (user.activeBookId && user.userBooks.find((ub) => ub.bookId === user.activeBookId)?.book) ||
        user.userBooks[0]?.book;
      const streakEval = evaluateUserStreak(
        user.lastReadAt,
        user.streakDays,
        user.timezone || "UTC"
      );
      const streak = streakEval.effectiveStreak;
      const appUrl = getAppUrl();

      const kb = new InlineKeyboard();
      if (appUrl.startsWith("https://") && !appUrl.includes("t.me")) {
        kb.webApp("🚀 Open ReadToChange", appUrl);
      } else {
        kb.url("🚀 Open ReadToChange", appUrl);
      }

      // Send Proud mascot sticker (Momentum & Streak)
      await sendMascotSticker(bot, ctx.chat?.id || telegramId, "mascot_proud.webp", appUrl);

      const statusLine =
        streakEval.flameState === "at_risk"
          ? "⚠️ <b>At risk today</b> — read today to keep your flame alive!\n\n"
          : streakEval.flameState === "lost"
          ? "💨 <b>Extinguished</b> — read today to reignite from Day 1!\n\n"
          : "";

      await ctx.reply(
        `🔥 <b>Reading Momentum: ${streak}-Day Flame</b>\n\n` +
          statusLine +
          (activeBook
            ? `📖 Currently Reading: <b>${escapeHtml(activeBook.title)}</b>\n🎯 Daily Target: <b>${user.dailyTarget} mins</b>\n\n`
            : "No active book yet. Open the app to pick your first book!\n\n") +
          `🛡 <b>The Atomic Rule:</b> Never miss twice.\nKeep your flame burning today!`,
        {
          parse_mode: "HTML",
          reply_markup: kb,
        }
      );
    } catch (e) {
      console.error("Error retrieving streak:", e);
      ctx.reply("Could not check streak right now. Please try again later.");
    }
  });

  // /help command
  bot.command("help", async (ctx) => {
    const appUrl = getAppUrl();
    const kb = new InlineKeyboard();
    if (appUrl.startsWith("https://") && !appUrl.includes("t.me")) {
      kb.webApp("Read", appUrl);
    } else {
      kb.url("Read", appUrl);
    }

    await ctx.reply(
      `*ReadToChange Bot Commands:*\n\n` +
        `/start - Launch your reading sanctuary & pick goals\n` +
        `/remind - Preview daily "Time to Read" notification (with mascot)\n` +
        `/digest - Preview a Book Spark summary right here\n` +
        `/poster - Preview visual "Book Poster" reminder\n` +
        `/missed - Preview "Missed Yesterday" gentle reminder\n` +
        `/action - Preview "Put Insight into Action" follow-up\n` +
        `/streak - Check your flame streak & consistency\n` +
        `/help - View this help menu`,
      {
        parse_mode: "Markdown",
        reply_markup: kb,
      }
    );
  });

  // /remind - Screen T2 Daily Reminder (Time to read) with Curious Mascot Sticker
  bot.command("remind", async (ctx) => {
    const telegramId = String(ctx.from?.id);
    const appUrl = getAppUrl();

    try {
      const user = await prisma.user.findUnique({
        where: { telegramId },
        include: {
          userBooks: {
            where: { status: "READING" },
            include: { book: true },
            orderBy: { updatedAt: "desc" },
          },
        },
      });

      const activeBook =
        (user?.activeBookId && user.userBooks.find((ub) => ub.bookId === user.activeBookId)?.book) ||
        user?.userBooks[0]?.book;

      const bookTitle = activeBook?.title || "your focus book";
      const dailyTarget = user?.dailyTarget || 15;

      // 1. Send Curious Mascot Sticker
      await sendMascotSticker(bot, ctx.chat?.id || telegramId, "mascot_curious.webp", appUrl);

      // 2. Build Interactive Keyboard
      const kb = new InlineKeyboard();
      const timerUrl = `${appUrl}?action=timer`;
      const libraryUrl = `${appUrl}?tab=library`;

      if (timerUrl.startsWith("https://") && !timerUrl.includes("t.me")) {
        kb.webApp("I’m reading now ⏱️", timerUrl);
      } else {
        kb.url("I’m reading now ⏱️", timerUrl);
      }
      kb.row();
      kb.text("Snooze 30 min ⏰", "snooze:30");
      kb.text("Change time ⚙️", "change_time");
      kb.row();
      if (libraryUrl.startsWith("https://") && !libraryUrl.includes("t.me")) {
        kb.webApp("Open Library ↗", libraryUrl);
      } else {
        kb.url("Open Library ↗", libraryUrl);
      }

      // 3. Send Notification Body
      await ctx.reply(
        `<b>Time to read.</b>\n` +
          `<b>${dailyTarget} minutes</b> with <i>${escapeHtml(bookTitle)}</i>. That’s all.`,
        {
          parse_mode: "HTML",
          reply_markup: kb,
        }
      );
    } catch (e) {
      console.error("Error in /remind command:", e);
      await ctx.reply("Could not generate reminder right now. Try again soon!");
    }
  });

  // /poster - Visual Book Sticker Reminder (Transparent sticker with ONLY the book cover)
  bot.command("poster", async (ctx) => {
    const telegramId = String(ctx.from?.id);
    const appUrl = getAppUrl();

    try {
      const user = await prisma.user.findUnique({
        where: { telegramId },
        include: {
          userBooks: {
            where: { status: "READING" },
            include: { book: true },
            orderBy: { updatedAt: "desc" },
          },
        },
      });

      const activeBook =
        (user?.activeBookId && user.userBooks.find((ub) => ub.bookId === user.activeBookId)?.book) ||
        user?.userBooks[0]?.book;

      const dailyTarget = user?.dailyTarget || 15;
      const title = activeBook?.title || "Emotional Intelligence Basics";
      const author = activeBook?.author ? `by ${activeBook.author}` : "";
      const coverUrl = activeBook?.coverUrl;
      const bookId = activeBook?.id || "default_focus_book";

      // 1. Generate & send transparent Book Cover Sticker (no background except the cover itself)
      try {
        const { generateBookCoverSticker } = await import("./book_sticker");
        const stickerBuffer = await generateBookCoverSticker({
          bookId,
          title,
          author,
          coverUrl,
        });
        await ctx.replyWithSticker(new InputFile(stickerBuffer, `${bookId}_sticker.webp`));
      } catch (stickerErr) {
        console.error("Failed to generate book sticker:", stickerErr);
      }

      // 2. Send the accompanying poster reminder card with CTA
      const kb = new InlineKeyboard();
      const timerUrl = `${appUrl}?action=timer`;
      if (timerUrl.startsWith("https://") && !timerUrl.includes("t.me")) {
        kb.webApp("Start Session Now 🚀", timerUrl);
      } else {
        kb.url("Start Session Now 🚀", timerUrl);
      }

      await ctx.reply(
        `📖 <b>${escapeHtml(title)}</b> ${escapeHtml(author)}\n\n` +
          `<i>"Books are the input. Change is the outcome."</i>\n\n` +
          `⏱ <b>Daily Target:</b> ${dailyTarget} minutes\n` +
          `⚡ Keep your habit alive today — even small sessions compound!`,
        {
          parse_mode: "HTML",
          reply_markup: kb,
        }
      );
    } catch (e) {
      console.error("Error in /poster command:", e);
      await ctx.reply("Could not generate poster reminder right now.");
    }
  });

  // /missed - Gentle recovery notification (Screen T3) with Sleepy Mascot Sticker
  bot.command("missed", async (ctx) => {
    const appUrl = getAppUrl();
    const telegramId = String(ctx.from?.id);

    await sendMascotSticker(bot, ctx.chat?.id || telegramId, "mascot_sleepy.webp", appUrl);

    const kb = new InlineKeyboard();
    const fiveMinUrl = `${appUrl}?action=timer&target=5`;
    const logUrl = `${appUrl}?action=log`;

    if (fiveMinUrl.startsWith("https://") && !fiveMinUrl.includes("t.me")) {
      kb.webApp("Read 5 minutes ⏱️", fiveMinUrl);
    } else {
      kb.url("Read 5 minutes ⏱️", fiveMinUrl);
    }

    if (logUrl.startsWith("https://") && !logUrl.includes("t.me")) {
      kb.webApp("Log a session 📝", logUrl);
    } else {
      kb.url("Log a session 📝", logUrl);
    }

    kb.row().text("Change my reminder ⚙️", "change_time");

    await ctx.reply(
      `<b>Missed yesterday?</b>\n` +
        `That’s okay. Even 5 minutes counts.\n\n` +
        `Never miss twice — show up for just 5 minutes today.`,
      {
        parse_mode: "HTML",
        reply_markup: kb,
      }
    );
  });

  // /action - Action Item Reminder with Thinking Mascot Sticker
  bot.command("action", async (ctx) => {
    const appUrl = getAppUrl();
    const telegramId = String(ctx.from?.id);

    await sendMascotSticker(bot, ctx.chat?.id || telegramId, "mascot_thinking.webp", appUrl);

    const kb = new InlineKeyboard();
    const progressUrl = `${appUrl}?tab=progress`;

    if (progressUrl.startsWith("https://") && !progressUrl.includes("t.me")) {
      kb.webApp("Open Progress & Actions 🎯", progressUrl);
    } else {
      kb.url("Open Progress & Actions 🎯", progressUrl);
    }

    await ctx.reply(
      `⚡ <b>Turn Insight Into Action</b>\n\n` +
        `<i>"Reading without action is just entertainment."</i>\n\n` +
        `Did you complete your daily action step today?\n` +
        `Check off your completed action item or review your saved notes in the app.`,
      {
        parse_mode: "HTML",
        reply_markup: kb,
      }
    );
  });

  // /stats - Founder Pulse & Cumulative Impact (Admin only or displays current ID)
  bot.command("stats", async (ctx) => {
    try {
      const senderId = String(ctx.from?.id || "");
      const adminId = getAdminTelegramId();

      // Only allow the configured ADMIN_TELEGRAM_ID (fail closed if unset)
      if (!adminId || senderId !== adminId) {
        await ctx.reply("🔒 This command is reserved for the founder/admin.");
        return;
      }

      const { getAdminCumulativeStats, formatAdminStatsTelegram } = await import("@/lib/admin/stats");
      const stats = await getAdminCumulativeStats();
      const text = formatAdminStatsTelegram(stats);

      await ctx.reply(text, { parse_mode: "Markdown" });
    } catch (e) {
      console.error("Error in /stats command:", e);
      await ctx.reply("❌ Could not compute stats right now.");
    }
  });

  // /digest - Preview a Book Spark summary (active book or new goal-matched book) in DM
  bot.command("digest", async (ctx) => {
    const telegramId = String(ctx.from?.id);
    const appUrl = getAppUrl();

    try {
      const user = await prisma.user.findUnique({
        where: { telegramId },
        include: {
          userGoals: { select: { goalId: true } },
          userBooks: { include: { book: true } },
        },
      });

      if (!user) {
        const fallbackBook = await pickDigestBookForGroup();
        if (!fallbackBook) {
          return ctx.reply("No book summaries available right now. Send /start to begin!");
        }
        await sendBookSparkMessage(bot, String(ctx.chat?.id || telegramId), fallbackBook, {
          isGroup: false,
          sourceType: "discover",
          appUrl,
        });
        return;
      }

      const picked = await pickDigestBookForUser(user);
      if (!picked) {
        return ctx.reply("No book summaries available right now. Open the app to pick a book!");
      }

      await sendBookSparkMessage(bot, String(ctx.chat?.id || telegramId), picked.book, {
        isGroup: false,
        sourceType: picked.sourceType,
        appUrl,
      });
    } catch (e) {
      console.error("Error in /digest command:", e);
      await ctx.reply("Could not generate a Book Spark right now. Please try again soon!");
    }
  });

  // /digest_preview - Admin preview of the next Story Post / Book Spark for groups
  bot.command("digest_preview", async (ctx) => {
    const senderId = String(ctx.from?.id || "");
    const adminId = getAdminTelegramId();
    if (!adminId || senderId !== adminId) {
      await ctx.reply("🔒 This command is reserved for the founder/admin.");
      return;
    }

    try {
      const appUrl = getAppUrl();
      const story = await pickApprovedStoryForTarget("group", "preview");
      if (story) {
        await ctx.reply(`👀 <b>Next Approved Story Preview (not posted):</b>`, { parse_mode: "HTML" });
        await sendStoryStickerFirst(bot, String(ctx.chat?.id || senderId), story);
        await ctx.reply(formatStoryPostHtml(story, { isGroup: true }), {
          parse_mode: "HTML",
          reply_markup: buildStoryReplyMarkup(story.bookId, true, appUrl),
          link_preview_options: { is_disabled: true },
        });
        return;
      }

      const book = await pickDigestBookForGroup();
      if (!book) {
        await ctx.reply("No approved stories or high-quality catalog books found yet.");
        return;
      }
      const previewHtml =
        `👀 <b>Group Preview — Book Spark Fallback (not posted):</b>\n\n` +
        formatBookSparkHtml(book, { isGroup: true, sourceType: "discover" });
      await ctx.reply(previewHtml, { parse_mode: "HTML" });
      await ctx.reply(
        `<i>Tip: Use /add_story or /draft_story to queue a long-form storytelling post!</i>`,
        { parse_mode: "HTML" }
      );
    } catch (e) {
      console.error("Error in /digest_preview:", e);
      await ctx.reply("Could not generate group preview.");
    }
  });

  // /digest_post - Admin command to post now to ALL active groups (or current group)
  bot.command("digest_post", async (ctx) => {
    const senderId = String(ctx.from?.id || "");
    const adminId = getAdminTelegramId();
    const isInGroup = ctx.chat?.type === "group" || ctx.chat?.type === "supergroup";
    if (!adminId || senderId !== adminId) {
      await ctx.reply("🔒 This command is reserved for the founder/admin.");
      return;
    }

    try {
      const appUrl = getAppUrl();
      const targetChatId = isInGroup ? String(ctx.chat.id) : undefined;
      const res = await dispatchAllGroupDigests(bot, new Date(), appUrl, true, targetChatId);
      if (res.sentCount > 0) {
        const first = res.results.find((r) => r.sent);
        await ctx.reply(
          `✅ Posted <b>${escapeHtml(first?.type === "story" ? "Book Story" : "Book Spark")}</b> (<b>${escapeHtml(
            first?.title || "digest"
          )}</b>) to <b>${res.sentCount}</b> group(s).` +
            (res.errorCount > 0 ? ` (${res.errorCount} failed)` : ""),
          { parse_mode: "HTML" }
        );
      } else {
        const reason = res.results[0]?.reason || "no_active_groups";
        await ctx.reply(`⚠️ Could not post digest: <code>${escapeHtml(reason)}</code>`, {
          parse_mode: "HTML",
        });
      }
    } catch (e: any) {
      console.error("Error in /digest_post:", e);
      await ctx.reply(`❌ Failed to post digest: <code>${escapeHtml(e?.message || "error")}</code>`, {
        parse_mode: "HTML",
      });
    }
  });

  // /add_story - Admin command to queue a curated storytelling post directly as APPROVED
  // Format:
  // /add_story Book Title | Author | optional_book_id
  // Full story body here...
  bot.command("add_story", async (ctx) => {
    const senderId = String(ctx.from?.id || "");
    const adminId = getAdminTelegramId();
    if (!adminId || senderId !== adminId) {
      await ctx.reply("🔒 This command is reserved for the founder/admin.");
      return;
    }

    const fullText = ctx.message?.text || "";
    const withoutCmd = fullText.replace(/^\/add_story(@\w+)?\s*/i, "");
    const newlineIdx = withoutCmd.indexOf("\n");

    if (newlineIdx === -1) {
      return ctx.reply(
        `✍️ <b>Add a Book Story</b>\n\n` +
          `Send it in this format:\n` +
          `<code>/add_story Book Title | Author\nYour story text here...</code>\n\n` +
          `<i>Optional 3rd header field: catalog book ID for direct detail sheet linking:</i>\n` +
          `<code>/add_story Atomic Habits | James Clear | atomic-habits\nYour story...</code>`,
        { parse_mode: "HTML" }
      );
    }

    const headerLine = withoutCmd.slice(0, newlineIdx).trim();
    const content = withoutCmd.slice(newlineIdx + 1).trim();
    const [rawTitle, rawAuthor, rawBookId] = headerLine.split("|").map((s) => s.trim());

    if (!rawTitle || !rawAuthor) {
      return ctx.reply("Please include both Title and Author separated by `|` on the first line.");
    }
    if (content.length < 80 || content.length > 3800) {
      return ctx.reply(
        `Story length must be between 80 and 3,800 characters (got ${content.length}).`
      );
    }

    let linkedBookId: string | null = null;
    if (rawBookId && isValidBookId(rawBookId)) {
      const exists = await prisma.book.findUnique({ where: { id: rawBookId }, select: { id: true, isCustom: true } });
      if (exists && !exists.isCustom) linkedBookId = exists.id;
    } else {
      const match = await prisma.book.findFirst({
        where: { isCustom: false, title: { contains: rawTitle, mode: "insensitive" } },
        select: { id: true },
      });
      if (match) linkedBookId = match.id;
    }

    const created = await prisma.storyPost.create({
      data: {
        title: rawTitle.slice(0, 200),
        author: rawAuthor.slice(0, 150),
        bookId: linkedBookId,
        content,
        status: "APPROVED",
        source: "manual",
        createdByTelegramId: senderId,
      },
    });

    await ctx.reply(
      `✅ <b>Story queued & approved!</b>\n` +
        `Title: <b>${escapeHtml(created.title)}</b> — ${escapeHtml(created.author)}\n` +
        `Linked book ID: <code>${escapeHtml(linkedBookId || "none (opens Discover)")}</code>\n` +
        `Length: ${content.length} chars\n\n` +
        `Run /digest_preview to inspect or /digest_post to send now.`,
      { parse_mode: "HTML" }
    );
  });

  // /draft_story - Admin command: generate a storytelling DRAFT with Gemini for review before posting
  bot.command("draft_story", async (ctx) => {
    const senderId = String(ctx.from?.id || "");
    const adminId = getAdminTelegramId();
    if (!adminId || senderId !== adminId) {
      await ctx.reply("🔒 This command is reserved for the founder/admin.");
      return;
    }

    const query = (ctx.message?.text || "").replace(/^\/draft_story(@\w+)?/i, "").trim();
    if (!query) {
      return ctx.reply(
        `Usage: <code>/draft_story Atomic Habits</code> (or a catalog book ID).\n` +
          `Requires <code>GEMINI_API_KEY</code> in Vercel env vars.`,
        { parse_mode: "HTML" }
      );
    }

    await ctx.reply(`✨ Drafting a Book Story for <b>${escapeHtml(query)}</b>…`, { parse_mode: "HTML" });

    try {
      let book = isValidBookId(query)
        ? await prisma.book.findUnique({ where: { id: query } })
        : null;
      if (!book) {
        book = await prisma.book.findFirst({
          where: { isCustom: false, title: { contains: query, mode: "insensitive" } },
        });
      }

      const draftInput = book
        ? {
            title: book.title,
            author: book.author,
            category: book.growthCategory,
            summary: book.summary,
          }
        : { title: query, author: "Recommended Reading" };

      const aiRes = await draftStoryWithGemini(draftInput);
      if (!aiRes.ok || !aiRes.content) {
        return ctx.reply(`⚠️ ${escapeHtml(aiRes.error || "Could not generate draft.")}`, {
          parse_mode: "HTML",
        });
      }

      const draft = await prisma.storyPost.create({
        data: {
          title: draftInput.title.slice(0, 200),
          author: draftInput.author.slice(0, 150),
          bookId: book && !book.isCustom ? book.id : null,
          content: aiRes.content,
          status: "DRAFT",
          source: "ai_draft",
          createdByTelegramId: senderId,
        },
      });

      const kb = new InlineKeyboard()
        .text("Approve & Queue ✅", `story_approve:${draft.id}`)
        .text("Discard 🗑", `story_discard:${draft.id}`);

      // Show the auto-fetched Google Books / doodle tilted transparent sticker FIRST
      await sendStoryStickerFirst(bot, String(ctx.chat?.id || senderId), draft);

      await ctx.reply(formatStoryPostHtml(draft, { isGroup: true }), {
        parse_mode: "HTML",
        reply_markup: kb,
        link_preview_options: { is_disabled: true },
      });

      await ctx.reply(
        `<i>Want a different cover? Send a photo with caption:</i>\n<code>/set_cover ${escapeHtml(
          draft.id
        )}</code>`,
        { parse_mode: "HTML" }
      );
    } catch (e: any) {
      console.error("draft_story error:", e);
      await ctx.reply(`❌ Error drafting story: <code>${escapeHtml(e?.message || "error")}</code>`, {
        parse_mode: "HTML",
      });
    }
  });

  bot.callbackQuery(/^story_approve:([a-zA-Z0-9-]+)$/, async (ctx) => {
    const senderId = String(ctx.from?.id || "");
    const adminId = getAdminTelegramId();
    if (!adminId || senderId !== adminId) {
      return ctx.answerCallbackQuery({ text: "Admin only.", show_alert: true });
    }
    const id = ctx.match[1];
    try {
      await prisma.storyPost.update({
        where: { id },
        data: { status: "APPROVED" },
      });
      await ctx.answerCallbackQuery({ text: "Approved & queued!" });
      await ctx.editMessageReplyMarkup({ reply_markup: undefined });
      await ctx.reply("✅ Story approved and added to the group & DM rotation!");
    } catch {
      await ctx.answerCallbackQuery({ text: "Story not found." });
    }
  });

  bot.callbackQuery(/^story_discard:([a-zA-Z0-9-]+)$/, async (ctx) => {
    const senderId = String(ctx.from?.id || "");
    const adminId = getAdminTelegramId();
    if (!adminId || senderId !== adminId) {
      return ctx.answerCallbackQuery({ text: "Admin only.", show_alert: true });
    }
    const id = ctx.match[1];
    try {
      await prisma.storyPost.update({
        where: { id },
        data: { status: "ARCHIVED" },
      });
      await ctx.answerCallbackQuery({ text: "Discarded." });
      await ctx.editMessageReplyMarkup({ reply_markup: undefined });
    } catch {
      await ctx.answerCallbackQuery({ text: "Story not found." });
    }
  });

  // /stories - Admin list of approved & draft stories
  bot.command("stories", async (ctx) => {
    const senderId = String(ctx.from?.id || "");
    const adminId = getAdminTelegramId();
    if (!adminId || senderId !== adminId) {
      await ctx.reply("🔒 This command is reserved for the founder/admin.");
      return;
    }

    const stories = await prisma.storyPost.findMany({
      where: { status: { in: ["APPROVED", "DRAFT"] } },
      orderBy: { createdAt: "desc" },
      take: 15,
    });
    if (stories.length === 0) {
      return ctx.reply("No stories queued yet. Use /add_story or /draft_story to add one!");
    }
    const lines = stories.map(
      (s, i) =>
        `${i + 1}. ${s.coverStickerFileId ? "🖼️" : "📘"} [${escapeHtml(s.status)}] <b>${escapeHtml(
          s.title
        )}</b> — ${escapeHtml(s.author)} (posted ${s.timesPosted}×)\n    ID: <code>${escapeHtml(
          s.id
        )}</code>`
    );
    await ctx.reply(
      `📚 <b>Story Queue (${stories.length})</b>\n\n` +
        lines.join("\n\n") +
        `\n\n<i>Send a photo with caption</i> <code>/set_cover ID</code> <i>to upload a custom tilted cover sticker.</i>`,
      { parse_mode: "HTML" }
    );
  });

  // /set_cover - Usage hint when sent without attaching a photo
  bot.command("set_cover", async (ctx) => {
    const senderId = String(ctx.from?.id || "");
    const adminId = getAdminTelegramId();
    if (!adminId || senderId !== adminId) {
      await ctx.reply("🔒 This command is reserved for the founder/admin.");
      return;
    }
    await ctx.reply(
      `🖼 <b>Upload a Custom Cover Sticker</b>\n\n` +
        `Send a <b>photo</b> of the book cover with the caption:\n` +
        `<code>/set_cover</code> <i>(updates your latest story)</i>\n` +
        `or:\n` +
        `<code>/set_cover STORY_ID</code> <i>(copy ID from /stories)</i>\n\n` +
        `I'll turn it into your tilted transparent ReadToChange sticker and cache it permanently!`,
      { parse_mode: "HTML" }
    );
  });

  // Custom cover photo uploader (triggered when admin sends a photo with caption starting with /set_cover)
  bot.on("message:photo", async (ctx) => {
    const caption = (ctx.message?.caption || "").trim();
    if (!/^\/set_cover(@\w+)?(\s|$)/i.test(caption)) return;

    const senderId = String(ctx.from?.id || "");
    const adminId = getAdminTelegramId();
    if (!adminId || senderId !== adminId) {
      await ctx.reply("🔒 This command is reserved for the founder/admin.");
      return;
    }

    const argId = caption.replace(/^\/set_cover(@\w+)?/i, "").trim();

    try {
      const story = argId
        ? await prisma.storyPost.findUnique({ where: { id: argId } })
        : await prisma.storyPost.findFirst({
            where: { status: { in: ["DRAFT", "APPROVED"] } },
            orderBy: { createdAt: "desc" },
          });

      if (!story) {
        return ctx.reply(
          argId
            ? `⚠️ Story <code>${escapeHtml(argId)}</code> not found. Check /stories for the ID.`
            : "⚠️ No draft or approved stories found yet. Use /draft_story or /add_story first.",
          { parse_mode: "HTML" }
        );
      }

      const photos = ctx.message.photo;
      const largest = photos[photos.length - 1];
      if (!largest?.file_id) {
        return ctx.reply("⚠️ Could not read that photo.");
      }

      const tgToken = process.env.TELEGRAM_BOT_TOKEN;
      if (!tgToken) {
        return ctx.reply("⚠️ Bot token not configured.");
      }

      const fileInfo = await ctx.api.getFile(largest.file_id);
      if (!fileInfo.file_path || (fileInfo.file_size && fileInfo.file_size > 3 * 1024 * 1024)) {
        return ctx.reply("⚠️ Please send an image under 3 MB.");
      }

      const downloadRes = await fetch(
        `https://api.telegram.org/file/bot${tgToken}/${fileInfo.file_path}`,
        { signal: AbortSignal.timeout(8000) }
      );
      if (!downloadRes.ok) {
        return ctx.reply("⚠️ Failed to download photo from Telegram.");
      }
      const coverBuffer = Buffer.from(await downloadRes.arrayBuffer());
      if (coverBuffer.length < 500 || coverBuffer.length > 3 * 1024 * 1024) {
        return ctx.reply("⚠️ Image size must be between 500 bytes and 3 MB.");
      }

      const { generateBookCoverSticker } = await import("./book_sticker");
      const stickerBuf = await generateBookCoverSticker({
        bookId: story.bookId || story.id,
        title: story.title,
        author: story.author,
        coverBuffer,
        bypassCache: true,
      });

      const safeName = (story.bookId || story.id).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40) || "story";
      const sent = await ctx.replyWithSticker(new InputFile(stickerBuf, `${safeName}.webp`));
      const stickerFileId = sent?.sticker?.file_id;
      if (!stickerFileId) {
        return ctx.reply("⚠️ Sticker was created, but Telegram did not return a file_id.");
      }

      await prisma.storyPost.update({
        where: { id: story.id },
        data: { coverStickerFileId: stickerFileId },
      });

      await ctx.reply(
        `✅ <b>Custom tilted cover sticker saved!</b>\n` +
          `Story: <b>${escapeHtml(story.title)}</b> — ${escapeHtml(story.author)}\n` +
          `<i>This sticker will now be sent FIRST whenever this story goes out.</i>`,
        { parse_mode: "HTML" }
      );
    } catch (e: any) {
      console.error("set_cover photo handler error:", e);
      await ctx.reply(`❌ Could not process cover photo: <code>${escapeHtml(e?.message || "error")}</code>`, {
        parse_mode: "HTML",
      });
    }
  });

  // /groups - Admin list of all registered Telegram groups
  bot.command("groups", async (ctx) => {
    const senderId = String(ctx.from?.id || "");
    const adminId = getAdminTelegramId();
    if (!adminId || senderId !== adminId) {
      await ctx.reply("🔒 This command is reserved for the founder/admin.");
      return;
    }

    const groups = await prisma.communityGroup.findMany({
      orderBy: { updatedAt: "desc" },
      take: 30,
    });
    if (groups.length === 0) {
      return ctx.reply(
        "No community groups registered yet. Add @Read_To_changebot to any group (or run /group_enable inside an existing group)."
      );
    }
    const lines = groups.map(
      (g, i) =>
        `${i + 1}. ${g.isActive && g.digestFrequency !== "off" ? "🟢" : "⏸"} <b>${escapeHtml(
          g.title
        )}</b> — <code>${escapeHtml(g.digestFrequency)}</code> (${g.digestUtcHour}:00 UTC)`
    );
    await ctx.reply(`👥 <b>Registered Groups (${groups.length})</b>\n\n` + lines.join("\n"), {
      parse_mode: "HTML",
    });
  });

  // /feedback - Direct User Feedback (Stores in DB & alerts founder)
  bot.command("feedback", async (ctx) => {
    try {
      const fullText = ctx.message?.text || "";
      const feedbackContent = fullText.replace(/^\/feedback(@\w+)?/i, "").trim();

      if (!feedbackContent) {
        await ctx.reply(
          `💬 <b>Tell the Maker</b>\n\n` +
            `Have a feature idea, book request, or feedback on V1?\n\n` +
            `Simply reply with:\n` +
            `<code>/feedback Your thoughts here...</code>\n\n` +
            `<i>Example:</i>\n` +
            `<code>/feedback Loving the streak flame! Could you add more psychology books?</code>`,
          { parse_mode: "HTML" }
        );
        return;
      }

      const senderId = String(ctx.from?.id || "");
      const username = ctx.from?.username || null;
      const firstName = ctx.from?.first_name || null;

      // 1. Store in database (capped length)
      await prisma.feedback.create({
        data: {
          telegramId: senderId,
          username: username ? username.slice(0, 64) : null,
          firstName: firstName ? firstName.slice(0, 64) : null,
          message: feedbackContent.slice(0, 500),
          source: "telegram",
        },
      });

      // 2. Alert founder directly
      const adminId = getAdminTelegramId();
      if (adminId && bot) {
        try {
          const userTag = username ? `@${escapeHtml(username)}` : escapeHtml(firstName || senderId);
          const htmlMsg =
            `📬 <b>New User Feedback!</b>\n\n` +
            `<b>From:</b> ${userTag} (<code>${escapeHtml(senderId)}</code>)\n` +
            `<b>Source:</b> <code>telegram</code>\n\n` +
            `"${escapeHtml(feedbackContent)}"`;

          try {
            await bot.api.sendMessage(adminId, htmlMsg, { parse_mode: "HTML" });
          } catch (htmlErr) {
            // Fallback to plain text
            await bot.api.sendMessage(
              adminId,
              `📬 New User Feedback!\n\nFrom: ${username ? "@" + username : firstName || senderId}\nSource: telegram\n\nNote:\n"${feedbackContent}"`
            );
          }
        } catch (alertErr) {
          console.warn("Could not alert admin:", alertErr);
        }
      }

      await ctx.reply(
        `✨ <b>Note received!</b>\n\n` +
          `Thank you for helping shape ReadToChange. Your feedback went straight to the creator.\n\n` +
          `Keep your flame burning! 🔥`,
        { parse_mode: "HTML" }
      );
    } catch (e) {
      console.error("Error in /feedback command:", e);
      await ctx.reply("Could not save feedback right now. Please try again.");
    }
  });
}
