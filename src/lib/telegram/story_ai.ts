export interface StoryDraftInput {
  title: string;
  author: string;
  category?: string;
  summary?: string;
}

export interface StoryDraftResult {
  ok: boolean;
  content?: string;
  error?: string;
}

const MAX_STORY_CHARS = 3600;

/**
 * Generates a warm, story-driven reading summary draft using Google Gemini API.
 * Requires GEMINI_API_KEY in environment variables.
 * Never fabricates fake quotes from the book and never includes external links or promos.
 */
export async function draftStoryWithGemini(input: StoryDraftInput): Promise<StoryDraftResult> {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey) {
    return {
      ok: false,
      error: "GEMINI_API_KEY is not configured yet. Add it in Vercel env vars or use /add_story to paste your own.",
    };
  }

  const prompt = [
    `Write a vivid, warm, human storytelling post for a Telegram reading community inspired by the book "${input.title}" by ${input.author}.`,
    input.category ? `Theme/category: ${input.category}.` : "",
    input.summary ? `Context from book description: ${input.summary.slice(0, 600)}` : "",
    ``,
    `Style & structure:`,
    `1. Open with a memorable, grounded opening anecdote (historical, sports, science, or everyday life) that illustrates the core idea.`,
    `2. Transition to 3-4 short, relatable everyday people facing realistic frustrations connected to the theme.`,
    `3. Introduce the book title and author naturally (say "lessons its theme brings to mind" rather than fabricating quotes).`,
    `4. Share 4-5 concise, practical lessons with concrete everyday examples (short paragraphs, no markdown headers or bullet symbols like ** or ##).`,
    `5. End with a warm closing paragraph that callbacks to the opening or one of the everyday characters.`,
    ``,
    `Hard rules:`,
    `- Plain text only (paragraphs separated by a single blank line). NO markdown, NO HTML, NO asterisks, NO hashtags.`,
    `- Do NOT include any URLs, Amazon links, Audible promos, or calls to buy anything.`,
    `- Target length: 450-580 words (STRICTLY under ${MAX_STORY_CHARS} characters).`,
  ]
    .filter(Boolean)
    .join("\n");

  const model = process.env.GEMINI_MODEL || "gemini-2.0-flash";
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.75,
          maxOutputTokens: 1200,
        },
      }),
      signal: AbortSignal.timeout(25000),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      return {
        ok: false,
        error: `Gemini API returned ${res.status}: ${errText.slice(0, 120)}`,
      };
    }

    const data = await res.json();
    const rawText: string =
      data?.candidates?.[0]?.content?.parts
        ?.map((p: any) => (typeof p?.text === "string" ? p.text : ""))
        .join("")
        .trim() || "";

    if (!rawText || rawText.length < 100) {
      return { ok: false, error: "AI returned an empty or too-short draft." };
    }

    // Strip stray markdown formatting and enforce Telegram-safe length
    const cleaned = rawText
      .replace(/\*\*/g, "")
      .replace(/^#+\s*/gm, "")
      .replace(/https?:\/\/\S+/gi, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    const finalContent =
      cleaned.length <= MAX_STORY_CHARS
        ? cleaned
        : cleaned.slice(0, cleaned.lastIndexOf("\n\n", MAX_STORY_CHARS) > 1000
            ? cleaned.lastIndexOf("\n\n", MAX_STORY_CHARS)
            : MAX_STORY_CHARS - 1) + "…";

    return { ok: true, content: finalContent };
  } catch (err: any) {
    return {
      ok: false,
      error: `Failed to generate draft: ${err?.message || "network error"}`,
    };
  }
}
