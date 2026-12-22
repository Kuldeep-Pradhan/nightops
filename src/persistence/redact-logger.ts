import fs from "node:fs";
import path from "node:path";

const TOKEN_PATTERNS: readonly RegExp[] = [
  /\bghp_[A-Za-z0-9_]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bgho_[A-Za-z0-9_]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bAQ\.[A-Za-z0-9_-]{20,}\b/g,
  /\bsqu_[a-f0-9]{24,}\b/gi,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /(https?:\/\/[^/\s:@]+:)[^@\s]+(@github\.com)/gi,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi
];

export type LogLevel = "info" | "warn" | "error";

export interface ShiftLogEntry {
  readonly timestamp: string;
  readonly runId: string;
  readonly level: LogLevel;
  readonly event: string;
  readonly cycle?: number;
  readonly taskId?: string;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export function redactText(raw: string, knownSecrets: readonly string[]): string {
  let result = raw;
  for (const secret of knownSecrets) {
    if (secret && secret.length >= 6) {
      result = result.split(secret).join("[REDACTED]");
    }
  }
    for (const pattern of TOKEN_PATTERNS) {
      result = result.replace(pattern, (_match, g1?: string, g2?: string) => {
        if (typeof g1 === "string" && typeof g2 === "string" && g2.startsWith("@")) {
          return `${g1}[REDACTED]${g2}`;
        }
        return typeof g1 === "string" ? `${g1}[REDACTED]` : "[REDACTED]";
      });
    }
  return result;
}

export function redactUnknown(value: unknown, knownSecrets: readonly string[]): unknown {
  if (typeof value === "string") {
    return redactText(value, knownSecrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item, knownSecrets));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const lower = k.toLowerCase();
      if (
        lower.includes("token") && !lower.includes("tokens") && !lower.includes("tokenusage") ||
        lower.includes("apikey") ||
        lower.includes("api_key") ||
        lower.includes("secret") ||
        lower.includes("password")
      ) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactUnknown(v, knownSecrets);
      }
    }
    return out;
  }
  return value;
}

export class RedactLogger {
  private readonly logFilePath: string;
  private readonly plainLogFilePath: string;
  private readonly runId: string;
  private readonly knownSecrets: readonly string[];
  private readonly silentConsole: boolean;

  constructor(options: {
    runsDir: string;
    runId: string;
    knownSecrets?: readonly string[];
    silentConsole?: boolean;
  }) {
    this.runId = options.runId;
    this.knownSecrets = options.knownSecrets ?? [];
    this.silentConsole = options.silentConsole ?? false;
    const runFolder = path.join(options.runsDir, options.runId);
    fs.mkdirSync(runFolder, { recursive: true });
    this.logFilePath = path.join(runFolder, "shift.jsonl");
    this.plainLogFilePath = path.join(runFolder, "night-shift.log");
  }

  getFilePath(): string {
    return this.logFilePath;
  }

  getPlainLogFilePath(): string {
    return this.plainLogFilePath;
  }

  log(entry: Omit<ShiftLogEntry, "timestamp" | "runId">): ShiftLogEntry {
    const record: ShiftLogEntry = {
      timestamp: new Date().toISOString(),
      runId: this.runId,
      level: entry.level,
      event: entry.event,
      ...(entry.cycle !== undefined ? { cycle: entry.cycle } : {}),
      ...(entry.taskId !== undefined ? { taskId: entry.taskId } : {}),
      message: redactText(entry.message, this.knownSecrets),
      ...(entry.details
        ? { details: redactUnknown(entry.details, this.knownSecrets) as Record<string, unknown> }
        : {})
    };

    const humanLine = `[${record.timestamp}] [${record.level.toUpperCase()}] [${record.event}] ${record.message}`;
    fs.appendFileSync(this.logFilePath, `${JSON.stringify(record)}\n`, "utf8");
    fs.appendFileSync(this.plainLogFilePath, `${humanLine}\n`, "utf8");

    if (!this.silentConsole) {
      console.log(humanLine);
    }
    return record;
  }

  info(event: string, message: string, extra?: { cycle?: number; taskId?: string; details?: Record<string, unknown> }): ShiftLogEntry {
    return this.log({ level: "info", event, message, ...extra });
  }

  warn(event: string, message: string, extra?: { cycle?: number; taskId?: string; details?: Record<string, unknown> }): ShiftLogEntry {
    return this.log({ level: "warn", event, message, ...extra });
  }

  error(event: string, message: string, extra?: { cycle?: number; taskId?: string; details?: Record<string, unknown> }): ShiftLogEntry {
    return this.log({ level: "error", event, message, ...extra });
  }

  readAll(): ShiftLogEntry[] {
    if (!fs.existsSync(this.logFilePath)) {
      return [];
    }
    return fs
      .readFileSync(this.logFilePath, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as ShiftLogEntry);
  }
}
