require("dotenv").config();
const express = require("express");
const { askDeepSeek } = require("./services/ollama");
const Pop3Command = require("node-pop3");
const { simpleParser } = require("mailparser");
const fs = require("fs");
const path = require("path");
const nodemailer = require("nodemailer");
const ExcelJS = require("exceljs");
const logger = require("./logger/logger");

/*-----------Load environment variables------------*/

const {
  PORT,
  POP3_HOST,
  POP3_PORT,
  POP3_USER,
  POP3_PASS,
  POP3_TLS,
  POLL_INTERVAL,
  URGENT_FORWARD_TO,
  SMTP_HOST,
  SMTP_PORT,
  SMTP_SECURE,
  SMTP_USER,
  SMTP_PASS,
  CC_RECIPIENTS,
  LOG_NOTIFY_EMAIL,
  INTERNAL_DOMAINS,
  IGNORE_FROM,
} = process.env;

/*------------parse CC list-------------*/

const ccList = CC_RECIPIENTS ? CC_RECIPIENTS.split(",").map((a) => a.trim()) : [];

/*--------------internal domains & ignored senders-------------*/

const INTERNAL_DOMAINS_LIST = (INTERNAL_DOMAINS || "")
  .split(",")
  .map((d) => d.trim().toLowerCase())
  .filter(Boolean);

const IGNORE_SENDERS = (IGNORE_FROM || "")
  .split(",")
  .map((a) => a.trim().toLowerCase())
  .filter(Boolean);

/*-----------seen-UID persistence-------------------*/

const SEEN_FILE = path.join(__dirname, "seen_uids.json");
let seenUids = new Set();

function loadSeen() {
  if (fs.existsSync(SEEN_FILE)) {
    try {
      seenUids = new Set(JSON.parse(fs.readFileSync(SEEN_FILE, "utf8")));
    } catch (e) {
      logger.error(`Failed to load seen_uids.json: ${e.message}`);
    }
  }
}

function saveSeen() {
  try {
    fs.writeFileSync(SEEN_FILE, JSON.stringify([...seenUids], null, 2));
  } catch (e) {
    logger.error(`Failed to save seen_uids.json: ${e.message}`);
  }
}

/*---------------Excel logging----------------------*/

const LOG_PATH = path.join(__dirname, "email_logs.xlsx");
const LOG_SIZE_LIMIT = 100 * 1024 * 1024;

async function appendLog(body, sentiment, explanation) {
  const wb = new ExcelJS.Workbook();
  let sheet;

  // Load existing workbook if it exists
  if (fs.existsSync(LOG_PATH)) {
    await wb.xlsx.readFile(LOG_PATH);
    sheet = wb.getWorksheet("Logs");
  }

  // If no "Logs" sheet, create it **and** define columns
  if (!sheet) {
    sheet = wb.addWorksheet("Logs");
    sheet.columns = [
      { header: "Timestamp", key: "ts", width: 25 },
      { header: "Email Body", key: "body", width: 100 },
      { header: "Sentiment", key: "sentiment", width: 20 },
      { header: "Explanation", key: "explanation", width: 80 },
    ];
  }

  sheet.addRow({
    ts: new Date().toISOString(),
    body,
    sentiment,
    explanation,
  });

  await wb.xlsx.writeFile(LOG_PATH);

  // Rotate if too large
  try {
    const size = fs.statSync(LOG_PATH).size;
    if (size >= LOG_SIZE_LIMIT) {
      await transporter.sendMail({
        from: SMTP_USER,
        to: LOG_NOTIFY_EMAIL || URGENT_FORWARD_TO,
        subject: "Email logs size threshold reached",
        text: "Attached is the email logs file.",
        attachments: [{ filename: "email_logs.xlsx", path: LOG_PATH }],
      });
      fs.unlinkSync(LOG_PATH);
      logger.info("Rotated Excel log: sent and cleared file");
    }
  } catch (e) {
    logger.error(`Log rotation/send failed: ${e.message}`);
  }
}

/*-------------- SMTP transporter-----------------*/

const transporter = nodemailer.createTransport({
  host: SMTP_HOST,
  port: Number(SMTP_PORT),
  secure: SMTP_SECURE === "true",
  auth: { user: SMTP_USER, pass: SMTP_PASS },
  tls: { rejectUnauthorized: false },
});

/*-------------- Sanitization for NLP --------------*/

function sanitizeEmailForNLP(mail) {
  let text = `${mail.subject || ""}\n\n${mail.text || ""}`;

  // Normalize line breaks and strip quoted replies
  text = text.replace(/\r/g, "");
  text = text.replace(/^>.*$/gm, "");                          // strip quoted lines
  text = text.replace(/^On .+ wrote:$/gmi, "");                // common reply header
  text = text.replace(/^(From|Sent|To|Subject|Cc):.*$/gmi, "");// email header remnants

  // Kill typical long disclaimers/footers
  text = text
    .replace(/IMPORTANT NOTICE:[\s\S]*$/i, "")
    .replace(/DISCLAIMER:[\s\S]*$/i, "")
    .replace(/This (email|message).*?confidential[\s\S]*$/i, "");

  // Work line-by-line for greetings/closings/signatures
  let lines = text.split("\n").map(l => l.trimRight());

  // --- opening greeting handling ---
  // If first line is only a greeting (e.g., "Hi Team," / "Dear Sir,"), drop it.
  const greetingOnlyRe = /^\s*(hi|hello|dear|greetings|good\s+(morning|afternoon|evening)|dear\s+(sir|madam|ma'?am|team|all))\b[^a-z0-9]*$/i;

  // If first line has greeting + content on same line (e.g., "Hi Mahesh Ji, Please find...")
  // strip the greeting fragment but keep the rest.
  const greetingPrefixRe = /^\s*(hi|hello|dear|greetings|good\s+(morning|afternoon|evening)|dear\s+[^\s,]+.*?)\s*,\s*/i;

  if (lines.length) {
    if (greetingOnlyRe.test(lines[0])) {
      lines.shift();
      while (lines.length && !lines[0].trim()) lines.shift(); // drop immediate blank line
    } else if (greetingPrefixRe.test(lines[0])) {
      lines[0] = lines[0].replace(greetingPrefixRe, ""); // keep content after greeting
    }
  }

  // --- closing/sign-off handling ---
  // Find a sign-off near the end and drop from there to end (captures "Thanks ...", "Regards", etc.)
  const closingRe = /^(thanks(?:\s+and\s+regards)?|thank\s+you|regards|best(?:\s+regards|\s+wishes)?|sincerely|cheers|warm\s+regards|kind\s+regards)\b.*$/i;

  // Look back over the last ~8 lines for a closing; if found, cut everything from there to end.
  for (let i = Math.max(0, lines.length - 8); i < lines.length; i++) {
    if (closingRe.test(lines[i])) {
      lines = lines.slice(0, i);
      break;
    }
  }

  // Remove common signature lines (phones/emails/roles) if any remain at the tail
  const sigLineRe = /((tel|phone|mobile|whatsapp|email|e-mail|website|fax)\s*:)|(\+?\d[\d\s().-]{6,})|(@[a-z0-9.-]+\.[a-z]{2,})|(engineer|manager|director|vp|ceo|cto|sales|support)/i;
  while (lines.length && (!lines[lines.length - 1].trim() || sigLineRe.test(lines[lines.length - 1]))) {
    lines.pop();
  }

  // Collapse extra blank lines
  text = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();

  // Safety: keep it reasonable for the model
  if (text.length > 8000) text = text.slice(0, 8000);
  console.log(text)

  return text;
}


/*----------------- POP3 processing ----------------*/

async function processEmails() {
  loadSeen();
  logger.info(`Seen UIDs (last 10): ${[...seenUids].slice(-10).join(", ")}`);

  const pop3 = new Pop3Command({
    user: POP3_USER,
    password: POP3_PASS,
    host: POP3_HOST,
    port: Number(POP3_PORT),
    tls: POP3_TLS === "true",
  });

  try {
    const list = await pop3.UIDL();
    const normalized = list.map(([num, uid]) => [num, String(uid || "").trim()]);
    logger.info(`UIDL returned: ${normalized.map(([, u]) => u).join(", ")}`);

    // ─── BOOTSTRAP: comment out if you want to process *all* existing mail ───
    // if (!seenUids.size) {
    //   normalized.forEach(([, u]) => seenUids.add(u));
    //   saveSeen();
    //   await pop3.QUIT();
    //   logger.info(
    //     `Bootstrapped ${normalized.length} messages as seen (no processing)`
    //   );
    //   return;
    // }

    const fresh = normalized.filter(([, u]) => u && !seenUids.has(u));
    logger.info(`Fresh UIDs to handle: ${fresh.map(([, u]) => u).join(", ")}`);

    for (const [numStr, uid] of fresh) {
      // mark & persist immediately so we never double-handle
      seenUids.add(uid);
      saveSeen();

      try {
        const raw = await pop3.RETR(+numStr);
        const mail = await simpleParser(raw);

        // —-------- Skip ignored senders —-------------
        const fromAddr = (mail.from?.value?.[0]?.address || "").toLowerCase();
        if (IGNORE_SENDERS.includes(fromAddr)) {
          logger.info(`UID:${uid} skipped (ignore-from: ${fromAddr})`);
          await pop3.DELE(+numStr);
          continue;
        }

        // — Skip internal domains —
        const domain = fromAddr.split("@")[1] || "";
        if (INTERNAL_DOMAINS_LIST.includes(domain)) {
          logger.info(`UID:${uid} skipped (internal domain: ${domain})`);
          await pop3.DELE(+numStr);
          continue;
        }

        // — Skip automatic replies —
        const autoHdr = mail.headers.get("auto-submitted");
        if (autoHdr && autoHdr.toLowerCase() !== "no") {
          logger.info(`UID:${uid} skipped (auto-submitted: ${autoHdr})`);
          await pop3.DELE(+numStr);
          continue;
        }
        if (/^automatic reply:/i.test(mail.subject || "")) {
          logger.info(`UID:${uid} skipped (subject indicates auto-reply)`);
          await pop3.DELE(+numStr);
          continue;
        }

        // — Classify & log —
        const text = sanitizeEmailForNLP(mail);
        logger.info(`UID:${uid} → TEXT (truncated for NLP) length=${text.length}`);

        const { sentiment, explanation } = await askDeepSeek(text);
        logger.info(`UID:${uid} → sentiment=${sentiment} | explanation=${explanation}`);

        await appendLog(text, sentiment, explanation);

        // — Forward if super frustrated or super angry —
        if (sentiment === "super frustrated" || sentiment === "super angry") {
          let html = mail.html || (mail.text || "").replace(/\n/g, "<br/>");
          html += `<hr/><p><strong>Explanation:</strong> ${explanation}</p>`;

          await transporter.sendMail({
            from: SMTP_USER,
            to: URGENT_FORWARD_TO,
            cc: ccList,
            subject: `${mail.subject || "[no subject]"}`,
            html,
          });

          logger.info(`UID:${uid} forwarded as ${sentiment}`);
        }

        // — Delete so it never reappears —
        await pop3.DELE(+numStr);
        logger.info(`UID:${uid} deleted from server`);
      } catch (innerErr) {
        logger.error(`Error processing UID:${uid}: ${innerErr.stack || innerErr.message}`);
      }
    }
  } catch (err) {
    logger.error(`POP3 error: ${err.stack || err.message}`);
  } finally {
    try {
      await pop3.QUIT();
    } catch (_) {}
  }
}

/*----------------- Express app & routes ----------------*/

const app = express();

// Body parsing
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Routes
app.use("/api/ask", require("./routes/ask"));
app.use("/logs", require("./routes/logs"));

// Kick off processing loop
processEmails();
if (POLL_INTERVAL && Number(POLL_INTERVAL) > 0) {
  logger.info(`Polling every ${POLL_INTERVAL} ms`);
  setInterval(processEmails, Number(POLL_INTERVAL));
}

app.listen(PORT || 3000, () => {
  logger.info(`HTTP server listening on port ${PORT || 3000}`);
  console.log(`HTTP server listening on port ${PORT || 3000}`);
});

