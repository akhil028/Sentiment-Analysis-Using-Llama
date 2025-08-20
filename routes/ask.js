const router = require("express").Router();
const { askDeepSeek } = require("../services/ollama");

// Allow more time than the Ollama timeout
router.post("/", async (req, res) => {
  req.setTimeout(310000);
  res.setTimeout(310000);

  const { question } = req.body || {};
  if (!question) {
    return res.status(400).json({ error: "Missing 'question' in body" });
  }

  try {
    const out = await askDeepSeek(question);
    return res.json(out);
  } catch (err) {
    console.error("Error processing question:", err);
    const status = err?.code === "ECONNREFUSED" ? 503 : 500;
    return res.status(status).json({
      error: "Failed to process question",
      details: err?.message || "Unknown error",
    });
  }
});

module.exports = router;

