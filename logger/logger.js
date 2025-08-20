const fs = require("fs");
const path = require("path");
const { createLogger, format, transports } = require("winston");
const DailyRotateFile = require("winston-daily-rotate-file");

const LOG_DIR = path.join(__dirname, "..", "logs");
if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });

// change this to whatever "fileName" you want
const BASE_NAME = process.env.LOG_BASE_NAME || "app";

const dailyRotate = new DailyRotateFile({
  dirname: LOG_DIR,
  filename: `${BASE_NAME}_%DATE%.log`,     // fileName_date.log
  datePattern: "YYYY-MM-DD",
  zippedArchive: false,                     // set true if you want .gz
  maxSize: "20m",                           // optional per-file cap
  maxFiles: "7d",                           // <-- keep only last 7 days
  // utc: true,                             // uncomment if you prefer UTC dates
});

const logger = createLogger({
  level: process.env.LOG_LEVEL || "info",
  format: format.combine(
    format.timestamp({ format: "YYYY-MM-DD HH:mm:ss.SSS" }),
    format.errors({ stack: true }),
    format.printf(({ timestamp, level, message, stack }) =>
      `${timestamp} ${level}: ${stack || message}`
    )
  ),
  transports: [
    dailyRotate,
    new transports.Console({
      format: format.combine(format.colorize(), format.simple()),
    }),
  ],
});

module.exports = logger;
