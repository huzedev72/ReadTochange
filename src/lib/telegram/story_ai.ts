export interface StoryDraftInput {
  title: string;
  author: string;
  category?: string;
  summary?: string;
}

export interface StoryDraftResult {
  ok: boolean;
  content?: string;
  modelUsed?: string;
  error?: string;
}

const MAX_STORY_CHARS = 3600;

async function discoverFlashModel(apiKey: string): Promise<string | null> {
  try {
    const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models", {
      headers: { "x-goog-api-key": apiKey },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const models: any[] = Array.isArray(data?.models) ? data.models : [];
    const usable = models.filter(
      (m) =>
        typeof m?.name === "string" &&
        Array.isArray(m?.supportedGenerationMethods) &&
        m.supportedGenerationMethods.includes("generateContent")
    );
    const preferred =
      usable.find((m) => m.name.includes("flash") && !m.name.includes("thinking") && !m.name.includes("image") && !m.name.includes("audio")) ||
      usable.find((m) => m.name.includes("flash")) ||
      usable[0];
    return preferred ? String(preferred.name).replace(/^models\//, "") : null;
  } catch {
    return null;
  }
}

async function callGeminiModel(
  apiKey: string,
  model: string,
  prompt: string
): Promise<{ ok: boolean; status: number; text?: string; error?: string }> {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent`;

  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.75,
        maxOutputTokens: 1500,
      },
    }),
    signal: AbortSignal.timeout(25000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return {
      ok: false,
      status: res.status,
      error: `Gemini API returned ${res.status} (${model}): ${errText.slice(0, 140)}`,
    };
  }

  const data = await res.json();
  const rawText: string =
    data?.candidates?.[0]?.content?.parts
      ?.map((p: any) => (typeof p?.text === "string" ? p.text : ""))
      .join("")
      .trim() || "";

  if (!rawText || rawText.length < 100) {
    return { ok: false, status: 500, error: "AI returned an empty or too-short draft." };
  }

  return { ok: true, status: 200, text: rawText };
}

/**
 * Generates a warm, story-driven reading summary draft using Google Gemini API.
 * Requires GEMINI_API_KEY in environment variables.
 * Automatically falls back across current Flash models (and discovers one via ListModels on 404).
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

  const candidates = Array.from(
    new Set(
      [
        (process.env.GEMINI_MODEL || "").trim(),
        "gemini-flash-latest",
        "gemini-3.8-flash",
        "gemini-3.5-flash-lite",
        "gemini-2.5-flash",
      ].filter(Boolean)
    )
  );

  try {
    let lastError = "No compatible Gemini Flash model responded.";
    let allNotFound = true;
    let chosenModel = "";
    let rawText = "";

    for (const model of candidates) {
      const attempt = await callGeminiModel(apiKey, model, prompt);
      if (attempt.ok && attempt.text) {
        chosenModel = model;
        rawText = attempt.text;
        allNotFound = false;
        break;
      }
      lastError = attempt.error || lastError;
      if (attempt.status !== 404) {
        allNotFound = false;
        // Stop early on auth/quota/bad-key errors instead of retrying more models
        if (attempt.status === 401 || attempt.status === 403 || attempt.status === 429) {
          return { ok: false, error: lastError };
        }
      }
    }

    // Dynamic discovery fallback if every static candidate returned 404
    if (!rawText && allNotFound) {
      const discovered = await discoverFlashModel(apiKey);
      if (discovered && !candidates.includes(discovered)) {
        const attempt = await callGeminiModel(apiKey, discovered, prompt);
        if (attempt.ok && attempt.text) {
          chosenModel = discovered;
          rawText = attempt.text;
        } else {
          lastError = attempt.error || lastError;
        }
      }
    }

    if (!rawText) {
      return { ok: false, error: lastError };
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
        : cleaned.slice(
            0,
            cleaned.lastIndexOf("\n\n", MAX_STORY_CHARS) > 1000
              ? cleaned.lastIndexOf("\n\n", MAX_STORY_CHARS)
              : MAX_STORY_CHARS - 1
          ) + "…";

    return { ok: true, content: finalContent, modelUsed: chosenModel };
  } catch (err: any) {
    return {
      ok: false,
      error: `Failed to generate draft: ${err?.message || "network error"}`,
    };
  }
}
