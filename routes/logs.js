const express = require("express");
const fs = require("fs");
const path = require("path");
const router = express.Router();

// Path up one level to email_logs.xlsx
const LOG_PATH = path.join(__dirname, "..", "email_logs.xlsx");

/**
 * GET /logs/download
 * Streams the current Excel log file, or 404 if it doesn't exist.
 */
router.get("/download", (req, res) => {
  if (!fs.existsSync(LOG_PATH)) {
    return res.status(404).send("Log file not found");
  }
  res.download(LOG_PATH, "email_logs.xlsx");
});

module.exports = router;
