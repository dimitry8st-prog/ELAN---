/** Cloudflare Worker entry point for the vinext-starter template. */
import { handleImageOptimization, DEFAULT_DEVICE_SIZES, DEFAULT_IMAGE_SIZES } from "vinext/server/image-optimization";
import handler from "vinext/server/app-router-entry";

interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  IMAGES: {
    input(stream: ReadableStream): {
      transform(options: Record<string, unknown>): {
        output(options: { format: string; quality: number }): Promise<{ response(): Response }>;
      };
    };
  };
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

// Image security config. SVG sources with .svg extension auto-skip the
// optimization endpoint on the client side (served directly, no proxy).
// To route SVGs through the optimizer (with security headers), set
// dangerouslyAllowSVG: true in next.config.js and uncomment below:
// const imageConfig: ImageConfig = { dangerouslyAllowSVG: true };

const worker = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/requests") {
      if (request.method !== "POST") {
        return Response.json({ message: "Метод не поддерживается." }, { status: 405 });
      }

      if (request.headers.get("origin") !== url.origin) {
        return Response.json({ message: "Недопустимый источник." }, { status: 403 });
      }
      if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
        return Response.json({ message: "Ожидается JSON." }, { status: 415 });
      }
      const payload = await request.json().catch(() => null) as Record<string, unknown> | null;
      if (!payload || typeof payload !== "object" || Array.isArray(payload) || payload.consent !== true) {
        return Response.json({ message: "Проверьте данные и согласие." }, { status: 400 });
      }
      try {
        const clean = (value: unknown, maxLength: number) =>
          typeof value === "string" ? value.trim().slice(0, maxLength) : "";

        if (clean(payload.website, 200)) {
          return Response.json({ ok: true });
        }

        const name = typeof payload.name === "string" ? payload.name.trim() : "";
        const contact = typeof payload.contact === "string" ? payload.contact.trim() : "";
        const question = typeof payload.question === "string" ? payload.question.trim() : "";

        if (name.length < 2 || name.length > 80 || contact.length < 5 || contact.length > 120 ||
            question.length > 1000 || (payload.question != null && typeof payload.question !== "string")) {
          return Response.json(
            { message: "Проверьте имя, контакт и длину вопроса." },
            { status: 400 },
          );
        }

        // Keep the duplicate check and write in the same SQLite statement.
        // Use the same timestamp for the write and the refusal classification.
        const now = Math.floor(Date.now() / 1000);
        const result = await env.DB.prepare(
          `INSERT INTO consultation_requests (name, contact, question)
           SELECT ?, ?, ? WHERE NOT EXISTS (
             SELECT 1 FROM consultation_requests
             WHERE created_at > datetime(?, 'unixepoch', '-60 seconds')
               AND name = ? AND contact = ? AND question = ?
           ) AND (
             SELECT count(*) FROM consultation_requests
             WHERE created_at > datetime(?, 'unixepoch', '-60 seconds')
               AND lower(contact) = lower(?)
           ) < 5`,
        ).bind(name, contact, question, now, name, contact, question, now, contact).run();

        if (!result.success) throw new Error("Write failed");
        if (result.meta.changes === 0) {
          // Only classify a refused write here. The limit itself must be atomic.
          const duplicate = await env.DB.prepare(
            `SELECT 1 FROM consultation_requests
             WHERE created_at > datetime(?, 'unixepoch', '-60 seconds')
               AND name = ? AND contact = ? AND question = ? LIMIT 1`,
          ).bind(now, name, contact, question).first();
          if (!duplicate) {
            return Response.json({ message: "Слишком много заявок. Подождите минуту." },
              { status: 429, headers: { "Retry-After": "60" } });
          }
          return Response.json({ message: "Повторная отправка. Подождите минуту." }, { status: 409 });
        }
        if (result.meta.changes !== 1) throw new Error("Unknown write count");
        return Response.json({ ok: true }, { status: 201 });
      } catch {
        console.error("Unable to save consultation request");
        return Response.json(
          { message: "Сервис временно недоступен. Попробуйте отправить заявку позже." },
          { status: 503 },
        );
      }
    }

    if (url.pathname === "/_vinext/image") {
      const allowedWidths = [...DEFAULT_DEVICE_SIZES, ...DEFAULT_IMAGE_SIZES];
      return handleImageOptimization(request, {
        fetchAsset: (path) => env.ASSETS.fetch(new Request(new URL(path, request.url))),
        transformImage: async (body, { width, format, quality }) => {
          const result = await env.IMAGES.input(body).transform(width > 0 ? { width } : {}).output({ format, quality });
          return result.response();
        },
      }, allowedWidths);
    }

    return handler.fetch(request, env, ctx);
  },
};

export default worker;
