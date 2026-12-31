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

export interface DigestStory {
  id: string;
  bookId: string | null;
  title: string;
  author: string;
  content: string;
  status: string;
  source: string;
  coverStickerFileId: string | null;
  timesPosted: number;
  lastPostedAt: Date | null;
}

const TELEGRAM_TEXT_SAFE_LIMIT = 3950;

/**
 * Splits overly dense plain-text blocks (> 420 chars with multiple sentences)
 * into airy, mobile-friendly 2-sentence paragraphs.
 */
function splitLongParagraph(para: string): string[] {
  const trimmed = para.trim();
  if (trimmed.length <= 360) return [trimmed];
  // Don't split numbered lesson lines
  if (/^\d+[.)]\s+/.test(trimmed)) return [trimmed];

  const sentences = trimmed.match(/[^.!?]+[.!?]+(?:\s+|$)/g);
  if (!sentences || sentences.length <= 2) return [trimmed];

  const chunks: string[] = [];
  let buf = "";
  let count = 0;
  for (const s of sentences) {
    buf += s;
    count++;
    if (count >= 2 || buf.trim().length >= 240) {
      chunks.push(buf.trim());
      buf = "";
      count = 0;
    }
  }
  if (buf.trim()) chunks.push(buf.trim());
  return chunks;
}

/**
 * Converts clean plain-text story content into safe, scannable Telegram HTML:
 * - Escapes all HTML FIRST (zero injection risk)
 * - Supports safe **bold** markers
 * - Auto-styles numbered lessons (1. Title — body / 1. Title. body) with bold lead-ins
 * - Adds breathing room between every paragraph and breaks up giant walls of text
 */
function formatStoryBodyHtml(rawContent: string): string {
  const normalized = rawContent
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  // First separate any tightly packed single-newline numbered items into distinct blocks
  const spacedLines = normalized.replace(/\n(?=\d+[.)]\s+)/g, "\n\n");
  const rawParagraphs = spacedLines
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const paragraphs: string[] = [];
  for (const rp of rawParagraphs) {
    // Also split internal single newlines if someone pasted lines separated by 1 enter
    const subLines = rp.includes("\n") && rp.length > 280 ? rp.split("\n") : [rp];
    for (const sl of subLines) {
      paragraphs.push(...splitLongParagraph(sl));
    }
  }

  return paragraphs
    .map((p) => {
      // 1. Escape HTML first so user/AI text can never inject raw tags
      let safe = escapeHtml(p);

      // 2. Convert safe **bold** spans to <b>...</b>
      safe = safe.replace(/\*\*([^*\n]{2,120})\*\*/g, "<b>$1</b>");

      // 3. Numbered lesson formatting: "1. Heading — body", "1. Heading - body", "1. Heading: body", or "1. Heading. body"
      const numberedMatch = safe.match(
        /^(\d+)[.)]\s+(?:<b>)?([^.\n—–:]{3,85}?)(?:<\/b>)?\s*(?:[—–:]|\s-\s|\.)\s+([\s\S]+)$/
      );
      if (numberedMatch) {
        const [, num, heading, rest] = numberedMatch;
        return `<b>${num}. ${heading.trim()}</b>\n${rest.trim()}`;
      }

      // 4. Short standalone section heading (e.g. "Five lessons worth keeping:")
      if (safe.length <= 70 && /:$/.test(safe)) {
        return `<b>${safe}</b>`;
      }

      // 5. Bullet lines ("- item" or "• item")
      if (/^[-•]\s+/.test(safe)) {
        return `• ${safe.replace(/^[-•]\s+/, "")}`;
      }

      return safe;
    })
    .join("\n\n");
}

function truncateSafeHtml(html: string, maxLen: number): string {
  if (html.length <= maxLen) return html;
  const cut = html.slice(0, maxLen - 1);
  // Prefer ending cleanly at a paragraph break
  const lastPara = cut.lastIndexOf("\n\n");
  const base = lastPara > maxLen * 0.5 ? cut.slice(0, lastPara) : cut.trimEnd();
  // Ensure we never leave an unclosed <b> or <i> tag
  const openB = (base.match(/<b>/g) || []).length - (base.match(/<\/b>/g) || []).length;
  const openI = (base.match(/<i>/g) || []).length - (base.match(/<\/i>/g) || []).length;
  return base + "…" + "</i>".repeat(Math.max(0, openI)) + "</b>".repeat(Math.max(0, openB));
}

export function formatStoryPostHtml(
  story: { title: string; author: string; content: string },
  opts: { isGroup: boolean }
): string {
  const divider = "━━━━━━━━━━━━";
  const header = opts.isGroup
    ? `📚 <b>ReadToChange · Book Story</b>\n<b>${escapeHtml(story.title)}</b> — <i>${escapeHtml(story.author)}</i>\n${divider}`
    : `📖 <b>Book Story</b>\n<b>${escapeHtml(story.title)}</b> — <i>${escapeHtml(story.author)}</i>\n${divider}`;
  const footer = opts.isGroup
    ? `\n\n${divider}\n💬 <i>Have you read this? Share one takeaway below.</i>`
    : `\n\n${divider}\n⚡ <i>Tap below to explore this book inside ReadToChange.</i>`;

  const overhead = header.length + footer.length + 4;
  const maxBody = Math.max(200, TELEGRAM_TEXT_SAFE_LIMIT - overhead);
  const formattedBody = formatStoryBodyHtml(story.content);
  const body = truncateSafeHtml(formattedBody, maxBody);

  return `${header}\n\n${body}${footer}`;
}

export function buildStoryReplyMarkup(bookId: string | null, isGroup: boolean, appUrl: string) {
  if (isGroup) {
    if (bookId) {
      return {
        inline_keyboard: [
          [{ text: "Open in ReadToChange 📖", url: getGroupBookDeepLink(bookId) }],
          [{ text: "Discover more books →", url: getGroupDiscoverDeepLink() }],
        ],
      };
    }
    return {
      inline_keyboard: [
        [{ text: "Open ReadToChange →", url: getGroupDiscoverDeepLink() }],
      ],
    };
  }

  const makeBtn = (text: string, url: string) =>
    url.startsWith("https://") && !url.includes("t.me")
      ? { text, web_app: { url } }
      : { text, url };

  if (bookId) {
    return {
      inline_keyboard: [
        [makeBtn("Open in ReadToChange 📖", `${appUrl}?book=${encodeURIComponent(bookId)}`)],
        [makeBtn("Discover more →", `${appUrl}?tab=discover`)],
      ],
    };
  }
  return {
    inline_keyboard: [[makeBtn("Open ReadToChange →", `${appUrl}?tab=discover`)]],
  };
}

/**
 * Picks an APPROVED StoryPost not yet sent to this target (or oldest sent if all cycled).
 */
export async function pickApprovedStoryForTarget(
  channel: "group" | "dm",
  targetId: string
): Promise<DigestStory | null> {
  const approved = await prisma.storyPost.findMany({
    where: { status: "APPROVED" },
    orderBy: [{ lastPostedAt: "asc" }, { createdAt: "desc" }],
    take: 50,
    select: {
      id: true,
      bookId: true,
      title: true,
      author: true,
      content: true,
      status: true,
      source: true,
      coverStickerFileId: true,
      timesPosted: true,
      lastPostedAt: true,
    },
  });
  if (approved.length === 0) return null;

  const recentLogs = await prisma.digestLog.findMany({
    where: { channel, targetId, storyPostId: { not: null } },
    orderBy: { createdAt: "desc" },
    take: 30,
    select: { storyPostId: true },
  });
  const recentIds = new Set(
    recentLogs.map((l) => l.storyPostId).filter((id): id is string => Boolean(id))
  );

  const unseen = approved.filter((s) => !recentIds.has(s.id));
  return unseen.length > 0 ? unseen[0] : approved[0];
}

export async function sendStoryStickerFirst(
  bot: Bot,
  chatId: string,
  story: Pick<DigestStory, "id" | "bookId" | "title" | "author" | "coverStickerFileId">
): Promise<void> {
  // 1. Fast path: reuse cached Telegram sticker file_id (instant, zero CPU, zero storage)
  if (story.coverStickerFileId) {
    try {
      await bot.api.sendSticker(chatId, story.coverStickerFileId);
      return;
    } catch {
      // Fall through to regenerate if the cached file_id ever expired/failed
    }
  }

  // 2. Auto-fetch Google Books / Open Library cover (or stylized doodle cover fallback)
  let coverUrl: string | null = null;
  if (story.bookId) {
    try {
      const linkedBook = await prisma.book.findUnique({
        where: { id: story.bookId },
        select: { coverUrl: true },
      });
      coverUrl = linkedBook?.coverUrl || null;
    } catch {
      coverUrl = null;
    }
  }

  try {
    const { generateBookCoverSticker } = await import("./book_sticker");
    const stickerBuf = await generateBookCoverSticker({
      bookId: story.bookId || story.id,
      title: story.title,
      author: story.author,
      coverUrl,
    });
    const safeName = (story.bookId || story.id).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40) || "story";
    const sent = await bot.api.sendSticker(chatId, new InputFile(stickerBuf, `${safeName}.webp`));
    const fileId = sent?.sticker?.file_id;
    if (fileId) {
      await prisma.storyPost
        .update({
          where: { id: story.id },
          data: { coverStickerFileId: fileId },
        })
        .catch(() => {});
    }
  } catch (stickerErr) {
    console.warn("Story cover sticker skipped:", stickerErr);
  }
}

export async function sendStoryMessage(
  bot: Bot,
  chatId: string,
  story: DigestStory,
  opts: { isGroup: boolean; appUrl: string }
) {
  // 1. Tilted Transparent Book Cover Sticker FIRST
  await sendStoryStickerFirst(bot, chatId, story);

  // 2. Full Story text + ReadToChange Mini App button directly underneath
  const html = formatStoryPostHtml(story, { isGroup: opts.isGroup });
  const reply_markup = buildStoryReplyMarkup(story.bookId, opts.isGroup, opts.appUrl);

  await bot.api.sendMessage(chatId, html, {
    parse_mode: "HTML",
    reply_markup,
    link_preview_options: { is_disabled: true },
  });
}

export async function sendBookSparkMessage(
  bot: Bot,
  chatId: string,
  book: DigestBook,
  opts: { isGroup: boolean; sourceType: DigestSourceType; appUrl: string }
) {
  // 1. Tilted Transparent Book Cover Sticker FIRST (lazy-loaded to avoid native module bundling at build time)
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

  // 2. Book Spark summary + ReadToChange Mini App button directly underneath
  const html = formatBookSparkHtml(book, {
    isGroup: opts.isGroup,
    sourceType: opts.sourceType,
  });
  const reply_markup = buildDigestReplyMarkup(book.id, opts.isGroup, opts.appUrl);

  await bot.api.sendMessage(chatId, html, {
    parse_mode: "HTML",
    reply_markup,
  });
}

export interface GroupPostResult {
  chatId: string;
  sent: boolean;
  reason?: string;
  title?: string;
  type?: "story" | "spark";
}

async function postDigestToSingleGroup(
  bot: Bot,
  group: { id?: string; chatId: string; digestFrequency: string; digestUtcHour: number },
  now: Date,
  appUrl: string,
  force: boolean
): Promise<GroupPostResult> {
  const { dateStr, timeStr } = getLocalDateAndTime(now, "UTC");
  const targetHour =
    Number.isFinite(group.digestUtcHour) && group.digestUtcHour >= 0 && group.digestUtcHour <= 23
      ? group.digestUtcHour
      : 14;

  if (!force) {
    if (!isDigestDay(dateStr, group.digestFrequency)) {
      return { chatId: group.chatId, sent: false, reason: "not_digest_day" };
    }
    const [curH, curM] = timeStr.split(":").map(Number);
    const curMin = (curH || 0) * 60 + (curM || 0);
    const targetMin = targetHour * 60;
    const diff = Math.min(Math.abs(curMin - targetMin), 1440 - Math.abs(curMin - targetMin));
    if (diff > 20) {
      return { chatId: group.chatId, sent: false, reason: "outside_window" };
    }
  }

  // Prefer approved storytelling post; fall back to Book Spark catalog summary
  const story = await pickApprovedStoryForTarget("group", group.chatId);
  const book = story ? null : await pickDigestBookForGroup();
  if (!story && !book) {
    return { chatId: group.chatId, sent: false, reason: "no_content_available" };
  }

  const logBookId = story ? story.bookId || `story:${story.id}` : book!.id;
  const logSourceType = story ? "story" : "discover";

  // Atomic dedup via DigestLog unique constraint (channel, targetId, digestDate)
  if (!force) {
    try {
      await prisma.digestLog.create({
        data: {
          channel: "group",
          targetId: group.chatId,
          bookId: logBookId,
          storyPostId: story ? story.id : null,
          sourceType: logSourceType,
          digestDate: dateStr,
        },
      });
    } catch (err: any) {
      if (err?.code === "P2002") {
        return { chatId: group.chatId, sent: false, reason: "already_posted_today" };
      }
      throw err;
    }
  }

  try {
    if (story) {
      await sendStoryMessage(bot, group.chatId, story, { isGroup: true, appUrl });
      await prisma.storyPost
        .update({
          where: { id: story.id },
          data: {
            timesPosted: { increment: 1 },
            lastPostedAt: now,
          },
        })
        .catch(() => {});
    } else if (book) {
      await sendBookSparkMessage(bot, group.chatId, book, {
        isGroup: true,
        sourceType: "discover",
        appUrl,
      });
    }
  } catch (sendErr: any) {
    const errCode = sendErr?.error_code;
    const migrateTo = sendErr?.parameters?.migrate_to_chat_id;
    const desc = String(sendErr?.description || sendErr?.message || "");

    if (group.id && migrateTo) {
      await prisma.communityGroup
        .update({
          where: { id: group.id },
          data: { chatId: String(migrateTo) },
        })
        .catch(() => {});
    } else if (
      group.id &&
      (errCode === 403 || desc.toLowerCase().includes("chat not found") || desc.toLowerCase().includes("kicked"))
    ) {
      await prisma.communityGroup
        .update({
          where: { id: group.id },
          data: { isActive: false },
        })
        .catch(() => {});
    }
    return { chatId: group.chatId, sent: false, reason: desc || "send_failed" };
  }

  if (group.id) {
    await prisma.communityGroup
      .update({
        where: { id: group.id },
        data: { lastDigestDate: dateStr },
      })
      .catch(() => {});
  }

  if (force) {
    await prisma.digestLog
      .upsert({
        where: {
          channel_targetId_digestDate: {
            channel: "group",
            targetId: group.chatId,
            digestDate: dateStr,
          },
        },
        update: {
          bookId: logBookId,
          storyPostId: story ? story.id : null,
          sourceType: logSourceType,
        },
        create: {
          channel: "group",
          targetId: group.chatId,
          bookId: logBookId,
          storyPostId: story ? story.id : null,
          sourceType: logSourceType,
          digestDate: dateStr,
        },
      })
      .catch(() => {});
  }

  return {
    chatId: group.chatId,
    sent: true,
    title: story ? story.title : book!.title,
    type: story ? "story" : "spark",
  };
}

/**
 * Dispatches storytelling posts (or Book Spark fallback) to ALL active registered CommunityGroups.
 */
export async function dispatchAllGroupDigests(
  bot: Bot,
  now: Date,
  appUrl: string,
  force = false,
  targetChatId?: string
): Promise<{
  sentCount: number;
  skippedCount: number;
  errorCount: number;
  results: GroupPostResult[];
}> {
  const defaultHourRaw = parseInt(process.env.DIGEST_UTC_HOUR || "14", 10);
  const defaultHour =
    Number.isFinite(defaultHourRaw) && defaultHourRaw >= 0 && defaultHourRaw <= 23
      ? defaultHourRaw
      : 14;

  const groups = await prisma.communityGroup.findMany({
    where: {
      ...(targetChatId ? { chatId: targetChatId } : { isActive: true, digestFrequency: { not: "off" } }),
    },
  });

  const targets: Array<{ id?: string; chatId: string; digestFrequency: string; digestUtcHour: number }> =
    groups.map((g) => ({
      id: g.id,
      chatId: g.chatId,
      digestFrequency: g.digestFrequency,
      digestUtcHour: g.digestUtcHour,
    }));

  // Backward-compatible fallback if COMMUNITY_GROUP_ID env var is set and not yet in CommunityGroup table
  const envGroupId = getCommunityGroupId();
  if (!targetChatId && envGroupId && !targets.some((t) => t.chatId === envGroupId)) {
    targets.push({
      chatId: envGroupId,
      digestFrequency: "3x_week",
      digestUtcHour: defaultHour,
    });
  }

  let sentCount = 0;
  let skippedCount = 0;
  let errorCount = 0;
  const results: GroupPostResult[] = [];

  for (let i = 0; i < targets.length; i++) {
    const res = await postDigestToSingleGroup(bot, targets[i], now, appUrl, force);
    results.push(res);
    if (res.sent) sentCount++;
    else if (
      res.reason === "not_digest_day" ||
      res.reason === "outside_window" ||
      res.reason === "already_posted_today"
    ) {
      skippedCount++;
    } else {
      errorCount++;
    }

    // Gentle pacing between groups for Telegram rate limits
    if (i < targets.length - 1) {
      await new Promise((r) => setTimeout(r, 120));
    }
  }

  return { sentCount, skippedCount, errorCount, results };
}

export async function dispatchGroupDigest(
  bot: Bot,
  now: Date,
  appUrl: string,
  force = false
): Promise<{ sent: boolean; reason?: string; bookTitle?: string; sentCount?: number }> {
  const res = await dispatchAllGroupDigests(bot, now, appUrl, force);
  const firstSent = res.results.find((r) => r.sent);
  const firstFail = res.results.find((r) => !r.sent);
  return {
    sent: res.sentCount > 0,
    sentCount: res.sentCount,
    bookTitle: firstSent?.title,
    reason: res.sentCount > 0 ? undefined : firstFail?.reason || "no_active_groups",
  };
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
  // If user is on a "discover" turn (or has no active book), prefer an approved storytelling post!
  const story =
    !picked || picked.sourceType === "discover"
      ? await pickApprovedStoryForTarget("dm", user.id)
      : null;

  if (!story && !picked) return false;

  const chosenSourceType: DigestSourceType = story ? "discover" : picked!.sourceType;
  const chosenBookId = story ? story.bookId || `story:${story.id}` : picked!.book.id;

  // Atomic claim BEFORE sending to Telegram
  const claim = await prisma.user.updateMany({
    where: {
      id: user.id,
      OR: [{ lastDigestDate: null }, { lastDigestDate: { not: dateStr } }],
    },
    data: {
      lastDigestDate: dateStr,
      lastDigestSource: chosenSourceType,
    },
  });
  if (claim.count === 0) return false;

  if (story) {
    await sendStoryMessage(bot, user.telegramId, story, {
      isGroup: false,
      appUrl,
    });
  } else {
    await sendBookSparkMessage(bot, user.telegramId, picked!.book, {
      isGroup: false,
      sourceType: picked!.sourceType,
      appUrl,
    });
  }

  // Record in DigestLog for rotation (ignore unique conflict if already logged)
  await prisma.digestLog
    .create({
      data: {
        channel: "dm",
        targetId: user.id,
        bookId: chosenBookId,
        storyPostId: story ? story.id : null,
        sourceType: story ? "story" : chosenSourceType,
        digestDate: dateStr,
      },
    })
    .catch(() => {});

  return true;
}
