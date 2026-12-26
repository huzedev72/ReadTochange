import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { validateTelegramInitData } from "@/lib/telegram/auth";
import { isValidBookId } from "@/lib/validation";

export const dynamic = "force-dynamic";

export async function GET(
  req: Request,
  { params }: { params: { id: string } }
) {
  try {
    const { id } = params;
    if (!isValidBookId(id)) {
      return NextResponse.json({ error: "Invalid book id" }, { status: 400 });
    }

    const book = await prisma.book.findUnique({
      where: { id },
    });

    if (!book) {
      return NextResponse.json({ error: "Book not found" }, { status: 404 });
    }

    // Never leak another user's private custom book
    if (book.isCustom) {
      const authHeader = req.headers.get("x-telegram-init-data");
      const { user: tgUser, isValid } = validateTelegramInitData(authHeader);
      if (!isValid) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      }
      const user = await prisma.user.findUnique({
        where: { telegramId: String(tgUser.id) },
        select: { id: true },
      });
      if (!user || book.createdByUserId !== user.id) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }
    }

    let keyIdeas: string[] = [];
    try {
      const parsed = JSON.parse(book.keyIdeasJson || "[]");
      keyIdeas = Array.isArray(parsed) ? parsed : [];
    } catch {
      keyIdeas = [];
    }

    return NextResponse.json({
      book: {
        id: book.id,
        title: book.title,
        author: book.author,
        totalPages: book.totalPages,
        coverUrl: book.coverUrl || undefined,
        growthCategory: book.growthCategory,
        aiHook: book.aiHook,
        whyThisBook: book.whyThisBook,
        mascotTake: book.mascotTake,
        summary: book.summary,
        keyIdeas,
        previewUrl: book.previewUrl || undefined,
        isPublicDomain: book.isPublicDomain,
        isCustom: book.isCustom,
      },
    });
  } catch (error) {
    console.error("Error in GET /api/books/[id]:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
