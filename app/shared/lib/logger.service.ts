import pino from "pino";

const level = process.env.NODE_ENV === "development" ? "info" : "debug";

const redact = {
  paths: [
    "req.headers.authorization",
    "req.headers.cookie",
    "password",
    "token",
    "apiKey",
    "creditCard",
  ],
  censor: "[REDACTED]",
};

// One pino-roll destination shared by every service logger. Previously each
// logger created its own pino-roll transport for the same file, which raced
// during rotation and could stop writing entirely.
const rootLogger = pino({
  level,
  redact,
  base: null,
  transport: {
    target: "pino-roll",
    options: {
      file: "./logs/freecron.log",
      size: "10m",
      limit: { count: 5 },
    },
  },
});

export const reqLogger = rootLogger.child({ service: "request-journey" });
export const workerLogger = rootLogger.child({ service: "worker-journey" });
export const watchManLogger = rootLogger.child({ service: "schedule-watchman" });
export const infraLogger = rootLogger.child({ service: "infra-journey" });
