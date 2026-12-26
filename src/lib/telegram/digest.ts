import { Bot, InputFile } from "grammy";
import { prisma } from "@/lib/db";
import { GOAL_SEARCH_KEYWORDS } from "@/lib/books/search";
import { escapeHtml } from "@/lib/validation";

export type DigestFrequency = "off" | "3x_week" | "weekly" | "daily";
export type DigestMode = "both" | "active" | "discover";
export type DigestSourceType = "active" | "discover";

export interface DigestBook {
  id: string;
  title: string;
  author: string;
  growthCategory: string;
  aiHook: string;
  whyThisBook: string;
  summary: string;
  keyIdeasJson: string;
  coverUrl: string | null;
  isCustom: boolean;
}

export function getBotUsername(): string {
  return (process.env.TELEGRAM_BOT_USERNAME || "Read_To_changebot").replace(/^@/, "").trim();
}

export function getCommunityGroupId(): string {
  return (process.env.COMMUNITY_GROUP_ID || "").trim();
}

export function getLocalDateAndTime(now: Date, timeZone: string): { dateStr: string; timeStr: string } {
  try {
    const timeStr = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(now);
    const dateStr = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
    return { dateStr, timeStr };
  } catch {
    const h = String(now.getUTCHours()).padStart(2, "0");
    const m = String(now.getUTCMinutes()).padStart(2, "0");
    return { dateStr: now.toISOString().split("T")[0], timeStr: `${h}:${m}` };
  }
}

/**
 * Returns true when `dateStr` (YYYY-MM-DD) is a scheduled digest day.
 * - "3x_week": Mon (1), Wed (3), Fri (5)
 * - "weekly": Mon (1)
 * - "daily": every day
 * - "off": never
 */
export function isDigestDay(dateStr: string, frequency: string = "3x_week"): boolean {
  if (frequency === "off") return false;
  if (frequency === "daily") return true;
  const [y, m, d] = dateStr.split("-").map(Number);
  if (!y || !m || !d) return false;
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun..6=Sat
  if (frequency === "weekly") return dow === 1;
  // Default: 3x_week (Mon / Wed / Fri)
  return dow === 1 || dow === 3 || dow === 5;
}

/**
 * Filters out thin or generic placeholder summaries so digests stay genuinely valuable.
 */
export function isHighQualityCatalogBook(b: {
  isCustom: boolean;
  summary: string;
  aiHook?: string | null;
}): boolean {
  if (b.isCustom) return false;
  const summary = (b.summary || "").trim();
  if (summary.length < 50) return false;
  if (summary.startsWith("Tracking ") || summary.startsWith("Read ")) return false;
  if (summary.includes("explores core strategies for")) return false;
  return true;
}

function truncateCleanly(text: string, maxLen: number): string {
  const cleaned = text.trim().replace(/\s+/g, " ");
  if (cleaned.length <= maxLen) return cleaned;
  const slice = cleaned.slice(0, maxLen);
  const lastPeriod = slice.lastIndexOf(". ");
  if (lastPeriod > maxLen * 0.5) return slice.slice(0, lastPeriod + 1);
  const lastSpace = slice.lastIndexOf(" ");
  return (lastSpace > maxLen * 0.5 ? slice.slice(0, lastSpace) : slice) + "…";
}

function parseKeyIdeas(keyIdeasJson: string): string[] {
  try {
    const parsed = JSON.parse(keyIdeasJson || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is string => typeof x === "string" && x.trim().length > 10)
      .slice(0, 2);
  } catch {
    return [];
  }
}

/**
 * Group-safe Telegram Mini App deep link (Telegram forbids `web_app` buttons in groups).
 * Uses `t.me/<bot>/<shortName>?startapp=...` if TELEGRAM_MINIAPP_SHORT_NAME is configured,
 * otherwise falls back to `t.me/<bot>?start=book_<id>` which works with zero extra BotFather setup.
 */
export function getGroupBookDeepLink(bookId: string): string {
  const botUsername = getBotUsername();
  const shortName = (process.env.TELEGRAM_MINIAPP_SHORT_NAME || "").trim();
  const safeId = /^[a-zA-Z0-9_-]+$/.test(bookId) && bookId.length <= 58 ? bookId : "";
  const payload = safeId ? `book_${safeId}` : "discover";
  if (shortName) {
    return `https://t.me/${botUsername}/${shortName}?startapp=${payload}`;
  }
  return `https://t.me/${botUsername}?start=${payload}`;
}

export function getGroupDiscoverDeepLink(): string {
  const botUsername = getBotUsername();
  const shortName = (process.env.TELEGRAM_MINIAPP_SHORT_NAME || "").trim();
  if (shortName) {
    return `https://t.me/${botUsername}/${shortName}?startapp=discover`;
  }
  return `https://t.me/${botUsername}?start=discover`;
}

export function formatBookSparkHtml(
  book: DigestBook,
  opts: { isGroup: boolean; sourceType: DigestSourceType }
): string {
  const header = opts.isGroup
    ? `📚 <b>Community Book Spark</b> · <i>${escapeHtml(book.growthCategory || "Growth")}</i>`
    : opts.sourceType === "active"
    ? `📖 <b>From Your Current Book</b>`
    : `✨ <b>Book Spark</b> · <i>${escapeHtml(book.growthCategory || "Personal Growth")}</i>`;

  const titleLine = `<b>${escapeHtml(book.title)}</b> — ${escapeHtml(book.author)}`;
  const hook =
    book.aiHook && book.aiHook.trim().length > 10
      ? `\n\n<i>“${escapeHtml(truncateCleanly(book.aiHook, 140))}”</i>`
      : "";
  const summaryText =
    book.summary && book.summary.trim().length >= 40
      ? `\n\n${escapeHtml(truncateCleanly(book.summary, 280))}`
      : book.whyThisBook
      ? `\n\n${escapeHtml(truncateCleanly(book.whyThisBook, 280))}`
      : "";

  const ideas = parseKeyIdeas(book.keyIdeasJson);
  const ideasBlock =
    ideas.length > 0
      ? `\n\n<b>Key takeaways:</b>\n` +
        ideas.map((i) => `• ${escapeHtml(truncateCleanly(i, 150))}`).join("\n")
      : "";

  const footer = opts.isGroup
    ? `\n\n💬 <i>Have you read this? Share one takeaway below!</i>`
    : opts.sourceType === "active"
    ? `\n\n⚡ <i>Ready to turn today’s reading into one small action?</i>`
    : `\n\n<i>Want to read more like this? Tap below to explore.</i>`;

  return `${header}\n\n${titleLine}${hook}${summaryText}${ideasBlock}${footer}`;
}

export function buildDigestReplyMarkup(bookId: string, isGroup: boolean, appUrl: string) {
  if (isGroup) {
    return {
      inline_keyboard: [
        [
          {
            text: "Open book details 📖",
            url: getGroupBookDeepLink(bookId),
          },
        ],
        [
          {
            text: "Discover more books →",
            url: getGroupDiscoverDeepLink(),
          },
        ],
      ],
    };
  }

  const encodedId = encodeURIComponent(bookId);
  const bookUrl = `${appUrl}?book=${encodedId}`;
  const discoverUrl = `${appUrl}?tab=discover`;
  const makeBtn = (text: string, url: string) =>
    url.startsWith("https://") && !url.includes("t.me")
      ? { text, web_app: { url } }
      : { text, url };

  return {
    inline_keyboard: [
      [makeBtn("Open book details 📖", bookUrl)],
      [makeBtn("Discover more →", discoverUrl)],
    ],
  };
}

/**
 * Picks a curated shared catalog book for the community group, avoiding recently posted books.
 */
export async function pickDigestBookForGroup(): Promise<DigestBook | null> {
  const recentLogs = await prisma.digestLog.findMany({
    where: { channel: "group" },
    orderBy: { createdAt: "desc" },
    take: 30,
    select: { bookId: true },
  });
  const recentIds = new Set(recentLogs.map((l) => l.bookId));

  const catalog = await prisma.book.findMany({
    where: { isCustom: false },
    take: 80,
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      title: true,
      author: true,
      growthCategory: true,
      aiHook: true,
      whyThisBook: true,
      summary: true,
      keyIdeasJson: true,
      coverUrl: true,
      isCustom: true,
    },
  });

  const quality = catalog.filter(isHighQualityCatalogBook);
  const fresh = quality.filter((b) => !recentIds.has(b.id));
  const pool = fresh.length > 0 ? fresh : quality.length > 0 ? quality : catalog;
  if (pool.length === 0) return null;

  return pool[Math.floor(Math.random() * pool.length)];
}

/**
 * Picks a Book Spark for an individual user (alternates active book vs goal-matched new book when mode="both").
 */
export async function pickDigestBookForUser(user: {
  id: string;
  activeBookId: string | null;
  digestMode: string;
  lastDigestSource: string | null;
  userGoals: Array<{ goalId: string }>;
  userBooks: Array<{ bookId: string; status: string; book: DigestBook }>;
}): Promise<{ book: DigestBook; sourceType: DigestSourceType } | null> {
  const mode: DigestMode =
    user.digestMode === "active" || user.digestMode === "discover"
      ? user.digestMode
      : "both";

  const activeUb =
    (user.activeBookId && user.userBooks.find((ub) => ub.bookId === user.activeBookId)) ||
    user.userBooks.find((ub) => ub.status === "READING");
  const activeBook = activeUb?.book || null;
  const activeBookHasContent = Boolean(
    activeBook &&
      ((activeBook.summary && activeBook.summary.trim().length >= 40 && !activeBook.summary.startsWith("Tracking ")) ||
        (activeBook.aiHook && activeBook.aiHook.trim().length >= 15 && !activeBook.aiHook.startsWith("Read ")))
  );

  // Determine preferred source
  let preferActive = false;
  if (mode === "active") preferActive = true;
  else if (mode === "both") preferActive = user.lastDigestSource !== "active";

  if (preferActive && activeBook && activeBookHasContent) {
    return { book: activeBook, sourceType: "active" };
  }

  // Otherwise pick a goal-matched discovery book not already reading/finished/recently sent
  const ownedIds = new Set(user.userBooks.map((ub) => ub.bookId));
  const recentLogs = await prisma.digestLog.findMany({
    where: { channel: "dm", targetId: user.id },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: { bookId: true },
  });
  const recentIds = new Set(recentLogs.map((l) => l.bookId));

  const categoryLabels = user.userGoals
    .map((ug) => GOAL_SEARCH_KEYWORDS[ug.goalId.toLowerCase()]?.categoryLabel)
    .filter((c): c is string => Boolean(c));

  const catalog = await prisma.book.findMany({
    where: { isCustom: false },
    take: 80,
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      title: true,
      author: true,
      growthCategory: true,
      aiHook: true,
      whyThisBook: true,
      summary: true,
      keyIdeasJson: true,
      coverUrl: true,
      isCustom: true,
    },
  });

  const quality = catalog.filter(isHighQualityCatalogBook);
  const unreadFresh = quality.filter((b) => !ownedIds.has(b.id) && !recentIds.has(b.id));
  const goalMatched =
    categoryLabels.length > 0
      ? unreadFresh.filter((b) =>
          categoryLabels.some((lbl) =>
            (b.growthCategory || "").toLowerCase().includes(lbl.toLowerCase())
          )
        )
      : [];

  const pool =
    goalMatched.length > 0
      ? goalMatched
      : unreadFresh.length > 0
      ? unreadFresh
      : quality.length > 0
      ? quality
      : [];

  if (pool.length > 0) {
    return {
      book: pool[Math.floor(Math.random() * pool.length)],
      sourceType: "discover",
    };
  }

  // Final fallback: active book if available
  if (activeBook) {
    return { book: activeBook, sourceType: "active" };
  }
  return null;
}

async function sendBookSparkMessage(
  bot: Bot,
  chatId: string,
  book: DigestBook,
  opts: { isGroup: boolean; sourceType: DigestSourceType; appUrl: string }
) {
  const html = formatBookSparkHtml(book, {
    isGroup: opts.isGroup,
    sourceType: opts.sourceType,
  });
  const reply_markup = buildDigestReplyMarkup(book.id, opts.isGroup, opts.appUrl);

  await bot.api.sendMessage(chatId, html, {
    parse_mode: "HTML",
    reply_markup,
  });

  // Optionally send the transparent book cover sticker inside the same flow (lazy-loaded to avoid native module bundling at build time)
  try {
    const { generateBookCoverSticker } = await import("./book_sticker");
    const stickerBuf = await generateBookCoverSticker({
      bookId: book.id,
      title: book.title,
      author: book.author,
      coverUrl: book.coverUrl,
    });
    const safeName = book.id.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40) || "book";
    await bot.api.sendSticker(chatId, new InputFile(stickerBuf, `${safeName}.webp`));
  } catch (stickerErr) {
    console.warn("Digest sticker skipped:", stickerErr);
  }
}

export async function dispatchGroupDigest(
  bot: Bot,
  now: Date,
  appUrl: string,
  force = false
): Promise<{ sent: boolean; reason?: string; bookTitle?: string }> {
  const groupId = getCommunityGroupId();
  if (!groupId) {
    return { sent: false, reason: "COMMUNITY_GROUP_ID not configured" };
  }

  const { dateStr, timeStr } = getLocalDateAndTime(now, "UTC");
  const targetHour = parseInt(process.env.DIGEST_UTC_HOUR || "14", 10);
  const safeTargetHour = Number.isFinite(targetHour) && targetHour >= 0 && targetHour <= 23 ? targetHour : 14;

  if (!force) {
    if (!isDigestDay(dateStr, "3x_week")) {
      return { sent: false, reason: "not_digest_day" };
    }
    const [curH, curM] = timeStr.split(":").map(Number);
    const curMin = (curH || 0) * 60 + (curM || 0);
    const targetMin = safeTargetHour * 60;
    const diff = Math.min(Math.abs(curMin - targetMin), 1440 - Math.abs(curMin - targetMin));
    if (diff > 20) {
      return { sent: false, reason: "outside_window" };
    }
  }

  const book = await pickDigestBookForGroup();
  if (!book) {
    return { sent: false, reason: "no_books_available" };
  }

  // Atomic dedup via DigestLog unique constraint (channel, targetId, digestDate)
  if (!force) {
    try {
      await prisma.digestLog.create({
        data: {
          channel: "group",
          targetId: groupId,
          bookId: book.id,
          sourceType: "discover",
          digestDate: dateStr,
        },
      });
    } catch (err: any) {
      if (err?.code === "P2002") {
        return { sent: false, reason: "already_posted_today" };
      }
      throw err;
    }
  }

  await sendBookSparkMessage(bot, groupId, book, {
    isGroup: true,
    sourceType: "discover",
    appUrl,
  });

  if (force) {
    await prisma.digestLog
      .upsert({
        where: {
          channel_targetId_digestDate: {
            channel: "group",
            targetId: groupId,
            digestDate: dateStr,
          },
        },
        update: { bookId: book.id },
        create: {
          channel: "group",
          targetId: groupId,
          bookId: book.id,
          sourceType: "discover",
          digestDate: dateStr,
        },
      })
      .catch(() => {});
  }

  return { sent: true, bookTitle: book.title };
}

export async function dispatchUserDigestIfDue(
  bot: Bot,
  user: {
    id: string;
    telegramId: string;
    timezone: string;
    reminderTime: string;
    activeBookId: string | null;
    digestFrequency: string;
    digestMode: string;
    lastDigestDate: string | null;
    lastDigestSource: string | null;
    userGoals: Array<{ goalId: string }>;
    userBooks: Array<{ bookId: string; status: string; book: DigestBook }>;
  },
  now: Date,
  appUrl: string
): Promise<boolean> {
  if (!user.digestFrequency || user.digestFrequency === "off") return false;

  const userTz = user.timezone && user.timezone.trim() ? user.timezone : "UTC";
  const { dateStr, timeStr } = getLocalDateAndTime(now, userTz);

  if (!isDigestDay(dateStr, user.digestFrequency)) return false;
  if (user.lastDigestDate === dateStr) return false;

  // Send at 10:00 AM local — or 15:00 local if user's reading reminder is near morning (08:30–11:30)
  const [remH] = (user.reminderTime || "20:30").split(":").map(Number);
  const preferredDigestHour = remH >= 8 && remH <= 11 ? 15 : 10;

  const [curH, curM] = timeStr.split(":").map(Number);
  const curMin = (curH || 0) * 60 + (curM || 0);
  const targetMin = preferredDigestHour * 60;
  const diff = Math.min(Math.abs(curMin - targetMin), 1440 - Math.abs(curMin - targetMin));
  if (diff > 20) return false;

  const picked = await pickDigestBookForUser(user);
  if (!picked) return false;

  // Atomic claim BEFORE sending to Telegram
  const claim = await prisma.user.updateMany({
    where: {
      id: user.id,
      OR: [{ lastDigestDate: null }, { lastDigestDate: { not: dateStr } }],
    },
    data: {
      lastDigestDate: dateStr,
      lastDigestSource: picked.sourceType,
    },
  });
  if (claim.count === 0) return false;

  await sendBookSparkMessage(bot, user.telegramId, picked.book, {
    isGroup: false,
    sourceType: picked.sourceType,
    appUrl,
  });

  // Record in DigestLog for rotation (ignore unique conflict if already logged)
  await prisma.digestLog
    .create({
      data: {
        channel: "dm",
        targetId: user.id,
        bookId: picked.book.id,
        sourceType: picked.sourceType,
        digestDate: dateStr,
      },
    })
    .catch(() => {});

  return true;
}

export { sendBookSparkMessage };
