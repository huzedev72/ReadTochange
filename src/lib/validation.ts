import crypto from "crypto";

export const ALLOWED_GOAL_IDS = new Set([
  "discipline",
  "productivity",
  "communication",
  "business",
  "finance",
  "psychology",
  "leadership",
  "learning",
  "focus",
  "mindset",
]);

export const ALLOWED_BOOK_STATUSES = new Set([
  "READING",
  "WANT_TO_READ",
  "FINISHED",
  "UNSAVED",
  "REMOVED",
  "SET_FOCUS",
  "PAUSED",
  "PAUSE",
]);

export const ALLOWED_FEEDBACK_SOURCES = new Set([
  "webapp",
  "webapp_settings",
  "telegram",
]);

export const ALLOWED_DIGEST_FREQUENCIES = new Set([
  "off",
  "3x_week",
  "weekly",
  "daily",
]);

export const ALLOWED_DIGEST_MODES = new Set([
  "both",
  "active",
  "discover",
]);

const ALLOWED_STICKER_COVER_HOSTS = new Set([
  "books.google.com",
  "books.googleusercontent.com",
  "covers.openlibrary.org",
  "lh3.googleusercontent.com",
  "readtochange.vercel.app",
]);

/**
 * Constant-time string comparison to avoid timing side-channels.
 */
export function safeEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Escapes HTML special characters for Telegram HTML parse_mode and HTML responses.
 */
export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Escapes Telegram legacy Markdown special characters.
 */
export function escapeTelegramMarkdown(str: string): string {
  return str.replace(/([_*`[\]])/g, "\\$1");
}

/**
 * Trims and enforces a max length on a string input. Returns null if empty/invalid.
 */
export function cleanString(val: unknown, maxLen: number): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLen);
}

/**
 * Parses an integer and verifies it falls within [min, max].
 */
export function parseBoundedInt(val: unknown, min: number, max: number): number | null {
  if (val === null || val === undefined || val === "") return null;
  const parsed = typeof val === "number" ? Math.trunc(val) : parseInt(String(val), 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

/**
 * Allows only valid http(s) URLs (blocks javascript:, data:, file:, etc.).
 */
export function sanitizeHttpUrl(val: unknown, maxLen = 1000): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Restricts server-side cover image fetching (for /poster sticker generation)
 * to HTTPS URLs from trusted book cover hosts.
 */
export function isSafeStickerCoverUrl(val: string): boolean {
  try {
    const parsed = new URL(val);
    if (parsed.protocol !== "https:") return false;
    return ALLOWED_STICKER_COVER_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Validates HH:mm in 24-hour format (00:00 through 23:59).
 */
export function isValidReminderTime(val: unknown): val is string {
  return (
    typeof val === "string" &&
    /^([01]\d|2[0-3]):[0-5]\d$/.test(val)
  );
}

/**
 * Validates an IANA timezone string using Intl.DateTimeFormat.
 */
export function isValidTimeZone(val: unknown): val is string {
  if (typeof val !== "string") return false;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates a book ID format (slugs, Google Books IDs, Open Library IDs, custom IDs).
 */
export function isValidBookId(val: unknown): val is string {
  return (
    typeof val === "string" &&
    val.length >= 1 &&
    val.length <= 128 &&
    /^[a-zA-Z0-9._-]+$/.test(val)
  );
}
