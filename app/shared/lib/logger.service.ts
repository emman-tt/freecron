import pino from "pino";
import fs from "fs";
import path from "path";

const logFile = path.join(process.cwd(), "logs", "freecron.log");
const logStream = fs.createWriteStream(logFile, { flags: "a" });

export const reqLogger = pino({
  level: process.env.NODE_ENV === "development" ? "info" : "debug",
  redact: {
    paths: [
      "req.headers.authorization",
      "req.headers.cookie",
      "password",
      "token",
      "apiKey",
      "creditCard",
    ],
    censor: "[REDACTED]",
  },
  base: { service: "request-journey" },
  transport: {
    target: "pino-roll",
    options: {
      file: "./logs/freecron.log",
      size: "10m", // Rotate every 10MB
      limit: { count: 5 }, // Keep only the last 5 files (max 50MB total)
    },
  },
});
export const workerLogger = pino({
  level: process.env.NODE_ENV === "development" ? "info" : "debug",
  redact: {
    paths: [
      "req.headers.authorization",
      "req.headers.cookie",
      "password",
      "token",
      "apiKey",
      "creditCard",
    ],
    censor: "[REDACTED]",
  },
  transport: {
    target: "pino-pretty",
    options: {
      destination: "./logs/freecron.log",
      mkdir: true,
      colorize: true,
      translateTime: "SYS:standard",
      ignore: "pid,hostname",
    },
  },
  base: { service: "worker-journey" },
});
export const watchManLogger = pino({
  level: process.env.NODE_ENV === "development" ? "info" : "debug",
  redact: {
    paths: [
      "req.headers.authorization",
      "req.headers.cookie",
      "password",
      "token",
      "apiKey",
      "creditCard",
    ],
    censor: "[REDACTED]",
  },
  transport: {
    target: "pino-pretty",
    options: {
      destination: "./logs/freecron.log",
      mkdir: true,
      colorize: true,
      translateTime: "SYS:standard",
      ignore: "pid,hostname",
    },
  },
  base: { service: "schedule-watchman" },
});
export const infraLogger = pino({
  level: process.env.NODE_ENV === "development" ? "info" : "debug",
  redact: {
    paths: [
      "req.headers.authorization",
      "req.headers.cookie",
      "password",
      "token",
      "apiKey",
      "creditCard",
    ],
    censor: "[REDACTED]",
  },
  transport: {
    target: "pino-pretty",
    options: {
      destination: "./logs/freecron.log",
      mkdir: true,
      colorize: true,
      translateTime: "SYS:standard",
      ignore: "pid,hostname",
    },
  },
  base: { service: "infra-journey" },
});
