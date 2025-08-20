const axios = require("axios");
require("dotenv").config();

const OLLAMA_API_HOST = process.env.OLLAMA_API_HOST || "http://localhost:11434";
const MODEL = process.env.OLLAMA_MODEL || "deepseek-r1:8b";
const OLLAMA_TIMEOUT_MS = Number(process.env.OLLAMA_TIMEOUT_MS || 180000);
const NUM_CTX = Number(process.env.OLLAMA_NUM_CTX || 4096);
const NUM_PREDICT = Number(process.env.OLLAMA_NUM_PREDICT || 200);

/** EXACT labels (no synonyms, exact case/spacing) **/
const LABELS = [
  "Urgent",
  "MostUrgent",
  "Complaint",
  "Angry",
  "Happy",
  "Irrelevant",
  "Sales",
  "Delayed",
  "FollowUp",
  "Dissatisfied",
  "super angry",
  "super frustrated",
];

/** map to your ids */
const LABEL_TO_ID = {
  Urgent: 0,
  MostUrgent: 1,
  Complaint: 2,
  Angry: 3,
  Happy: 4,
  Irrelevant: 5,
  Sales: 6,
  Delayed: 7,
  FollowUp: 8,
  Dissatisfied: 9,
  "super angry": 10,
  "super frustrated": 11,
};

const ALLOWED = new Set(LABELS);

// --- Greeting/closing & cue heuristics ---
const GREETING_PREFIX_RE =
  /^\s*(hi|hello|dear|greetings|good\s+(morning|afternoon|evening)|dear\s+[^,\n]+)\s*,\s*/i;
const GREETING_ONLY_RE =
  /^\s*(hi|hello|dear|greetings|good\s+(morning|afternoon|evening)|dear\s+(sir|madam|ma'?am|team|all))\b[^a-z0-9]*$/i;
const CLOSING_TAIL_RE =
  /\b(thanks(?:\s+and\s+regards)?|thank\s+you|regards|best(?:\s+regards|\s+wishes)?|sincerely|cheers|warm\s+regards|kind\s+regards)\b[\s\S]*$/i;

const HEADER_LINE_RE = /^(From|Sent|To|Subject|Cc):.*$/gim;
const QUOTED_LINE_RE = /^>.*$/gm;
const CONFIDENTIAL_BLOCK_RE =
  /(IMPORTANT NOTICE:|DISCLAIMER:|This (email|message).*confidential)[\s\S]*$/i;

const MOST_URGENT_RE =
  /\b(deadline|by\s+(?:eod|cob|today|tomorrow|\d{1,2}(?::\d{2})?\s*(?:am|pm)?|\d{1,2}\s+\w+\s+\d{4})|before\s+\d{1,2}(?::\d{2})?\s*(?:am|pm))\b/i;

const URGENT_RE =
  /\b(asap|urgent|immediately|on\s+priority|priority|at\s+the\s+earliest|kindly\s+expedite|high\s+priority)\b/i;

const FOLLOWUP_RE =
  /\b(follow[\s-]?up|any\s+update|any\s+updates|status|update)\b/i;

const SALES_RE =
  /\b(offer|quotation|quote|proposal|budgetary|price|commercial|proforma|invoice|rfq|rfi|rft)\b/i;

function stripGreetingsClosingsInline(t = "") {
  let s = (t || "").replace(/\r/g, "");
  // remove quoted lines & header remnants
  s = s.replace(QUOTED_LINE_RE, "").replace(HEADER_LINE_RE, "");
  // drop long disclaimers/footers (but keep text before them)
  s = s.replace(CONFIDENTIAL_BLOCK_RE, "").trim();

  // line-based handling for greetings
  let lines = s.split("\n").map((l) => l.trimRight());
  if (lines.length) {
    if (GREETING_ONLY_RE.test(lines[0])) {
      lines.shift();
      while (lines.length && !lines[0].trim()) lines.shift();
    } else if (GREETING_PREFIX_RE.test(lines[0])) {
      lines[0] = lines[0].replace(GREETING_PREFIX_RE, "");
    }
  }
  s = lines.join("\n").trim();

  // closings/sign-offs: remove the closing phrase and everything AFTER it,
  // but preserve the urgent text before it (e.g., "... urgent! Thanks Harald" -> "... urgent!")
  s = s.replace(CLOSING_TAIL_RE, "").trim();

  // collapse multiple blank lines
  s = s.replace(/\n{3,}/g, "\n\n").trim();
  return s;
}

function detectMostUrgent(s) {
  return MOST_URGENT_RE.test(s);
}
function detectUrgent(s) {
  return URGENT_RE.test(s);
}
function detectFollowUp(s) {
  return FOLLOWUP_RE.test(s);
}
function detectSales(s) {
  return SALES_RE.test(s);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function extractExplanationFromRaw(raw = "") {
  const m1 = raw.match(/["']explanation["']\s*:\s*["']([^"']{1,600})["']/i);
  if (m1 && m1[1]) return m1[1].trim();
  const m2 = raw.match(/<explanation>([\s\S]*?)<\/explanation>/i);
  if (m2 && m2[1]) {
    return m2[1]
      .replace(/<\/?[^>]+>/g, "")
      .replace(/[\r\n]+/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim();
  }
  return "";
}

function autoExplain(label = "Irrelevant") {
  if (label === "Happy") return "positive or thankful wording";
  if (label === "Urgent") return "contains urgency/priority wording";
  if (label === "MostUrgent") return "explicit deadline or escalation";
  if (label === "Complaint") return "explicit complaint content";
  if (label === "Dissatisfied") return "expresses dissatisfaction";
  if (label === "Angry") return "angry tone";
  if (label === "super angry") return "extremely angry/aggressive tone";
  if (label === "super frustrated") return "intense frustration";
  if (label === "Delayed") return "communicates or acknowledges a delay";
  if (label === "FollowUp") return "polite request for an update/status";
  if (label === "Sales") return "offer/quotation/proposal context";
  return "informational content";
}

async function postGenerateWithRetry(payload, { attempts = 2 } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await axios.post(`${OLLAMA_API_HOST}/api/generate`, payload, {
        timeout: OLLAMA_TIMEOUT_MS,
      });
    } catch (e) {
      lastErr = e;
      const retriable =
        e?.code === "ECONNABORTED" || (e?.response && e.response.status >= 500);
      if (retriable && i < attempts - 1) {
        await sleep(1000 * (i + 1));
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

/* --------- main --------- */
async function askDeepSeek(text) {
  // extra defensive strip (even if caller already sanitized)
  const core = stripGreetingsClosingsInline(text).slice(0, 4000);
  const coreLower = core.toLowerCase();

  const labelList = LABELS.join(", ");
  const labelJsonUnion = LABELS.join("|");
  const labelMapLines = Object.entries(LABEL_TO_ID)
    .map(([k, v]) => `"${k}": ${v}`)
    .join(", ");

  const body = {
    model: MODEL,
    stream: false,
    format: "json",
    prompt: `Label the following email with EXACTLY ONE label (no synonyms, exact case/spacing):

[Labels]
${labelList}

[Rules]
- Base the label ONLY on the core message content. Ignore greetings/openers ("Hi …", "Dear …") and closings/signatures ("Thanks", "Regards", names, phone/email blocks).
- Do NOT choose "Happy" just due to a generic closing like "Thanks/Regards". Use "Happy" only if the BODY contains explicit positive praise (e.g., "great work", "appreciate your help", "excellent", "very happy").
- If both urgency and emotion apply, use this precedence:
  MostUrgent > Urgent > "super angry" > Angry > "super frustrated" > Complaint > Dissatisfied > Delayed > FollowUp > Sales > Happy > Irrelevant
- "MostUrgent": explicit deadline/time or escalation (e.g., specific date/time, "by EOD/COB").
- "Urgent": needs quick attention (e.g., "ASAP", "urgent", "on priority") without explicit deadline.
- "Complaint": explicit complaint about service/product/process.
- "Angry"/"super angry"/"super frustrated": negative emotion with increasing intensity.
- "Dissatisfied": dissatisfaction without anger.
- "Delayed": communicating a delay.
- "FollowUp": polite request for status/update without negative emotion.
- "Sales": offer/quotation/proposal/promo.
- "Happy": explicit positive praise in the BODY (not just closing).
- "Irrelevant": auto-replies, newsletters, signatures, or unrelated content.

Return ONLY compact JSON:
{"sentiment":"<one of: ${labelJsonUnion}>","label_id":<integer>,"explanation":"<short reason, max 140 chars>"}

Use this label->id map for "label_id":
{${labelMapLines}}

Core message:
"""${core}"""`,
    options: {
      temperature: 0,
      num_ctx: NUM_CTX,
      num_predict: NUM_PREDICT,
    },
  };

  const { data } = await postGenerateWithRetry(body, { attempts: 2 });

  // Isolate JSON if the model adds extra text
  let raw = data?.response ?? "";
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start !== -1 && end !== -1 && end > start)
    raw = raw.slice(start, end + 1);

  let parsed = {};
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = {};
  }

  // sentiment: must be exactly one of LABELS, else default to Irrelevant
  let sentiment =
    typeof parsed.sentiment === "string" ? parsed.sentiment.trim() : "";
  if (!ALLOWED.has(sentiment)) {
    const found = LABELS.find((lab) =>
      new RegExp(`\\b${lab.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}\\b`).test(
        raw
      )
    );
    sentiment = found || "Irrelevant";
  }

  // ---- Guardrail override by precedence (if model picked Happy/Irrelevant but cues exist) ----
  const mostUrgent = detectMostUrgent(coreLower);
  const urgent = detectUrgent(coreLower);
  const followup = detectFollowUp(coreLower);
  const sales = detectSales(coreLower);

  if (sentiment === "Happy" || sentiment === "Irrelevant") {
    if (mostUrgent) sentiment = "MostUrgent";
    else if (urgent) sentiment = "Urgent";
    else if (followup) sentiment = "FollowUp";
    else if (sales) sentiment = "Sales";
  }

  // label_id: trust JSON if consistent; else derive
  let label_id =
    Number.isInteger(parsed.label_id) &&
    parsed.label_id === LABEL_TO_ID[sentiment]
      ? parsed.label_id
      : LABEL_TO_ID[sentiment];

  // explanation: prefer model; else extract; else auto (only if still empty)
  let explanation =
    typeof parsed.explanation === "string" && parsed.explanation.trim()
      ? parsed.explanation.trim()
      : "";
  if (!explanation) {
    explanation = extractExplanationFromRaw(raw);
  }
  if (!explanation) {
    explanation = autoExplain(sentiment);
  }

  explanation = String(explanation)
    .replace(/\s{2,}/g, " ")
    .trim();
  if (explanation.length > 140) explanation = explanation.slice(0, 140);

  return { sentiment, label_id, explanation };
}

module.exports = { askDeepSeek };
