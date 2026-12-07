import type { RequestHandler } from "express";

// Lets the browser UI, served from another origin, call the API. Only
// exact origins from the allow-list get CORS headers; others are left to
// the browser's same-origin policy.
export function createCorsMiddleware(allowedOrigins: string[]): RequestHandler {
  const allowed = new Set(allowedOrigins);

  return (req, res, next) => {
    // Responses differ per Origin, so shared caches must key on it.
    res.vary("Origin");
    const origin = req.get("Origin");
    if (origin === undefined || !allowed.has(origin)) {
      next();
      return;
    }

    res.set("Access-Control-Allow-Origin", origin);
    res.set(
      "Access-Control-Expose-Headers",
      "Location, Retry-After, Idempotency-Replayed",
    );

    if (req.method === "OPTIONS" && req.get("Access-Control-Request-Method")) {
      res.set("Access-Control-Allow-Methods", "GET, POST");
      res.set("Access-Control-Allow-Headers", "Content-Type, Idempotency-Key");
      res.set("Access-Control-Max-Age", "600");
      res.status(204).end();
      return;
    }
    next();
  };
}
