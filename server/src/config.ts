import { z } from "zod";

export type Config = {
  port: number;
  host: string;
  databaseUrl: string;
  // Where experiment runs send their orders: the API itself or the proxy.
  runnerTargetUrl: string;
  corsAllowedOrigins: string[];
};

// An origin is scheme://host[:port] with nothing after it.
const originSchema = z
  .url({ protocol: /^https?$/ })
  .refine((value) => new URL(value).origin === value, {
    message: "must be an origin such as https://example.com (no path)",
  });

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  // Loopback by default for local development; containers set HOST=0.0.0.0.
  HOST: z.string().min(1).default("127.0.0.1"),
  DATABASE_URL: z.string({ error: "is required" }).min(1, "is required"),
  RUNNER_TARGET_URL: z.url({ protocol: /^https?$/ }).optional(),
  CORS_ALLOWED_ORIGINS: z
    .string()
    .default("")
    .transform((value) =>
      value
        .split(",")
        .map((origin) => origin.trim())
        .filter((origin) => origin !== ""),
    )
    .pipe(z.array(originSchema)),
});

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map(
      (issue) => issue.path.join(".") + ": " + issue.message,
    );
    throw new Error("Invalid configuration: " + problems.join("; "));
  }
  const parsed = result.data;
  return {
    port: parsed.PORT,
    host: parsed.HOST,
    databaseUrl: parsed.DATABASE_URL,
    // Without a proxy, runs call this API directly and see no faults.
    runnerTargetUrl:
      parsed.RUNNER_TARGET_URL ?? "http://127.0.0.1:" + parsed.PORT,
    corsAllowedOrigins: parsed.CORS_ALLOWED_ORIGINS,
  };
}
