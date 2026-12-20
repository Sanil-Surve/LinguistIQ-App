require("dotenv").config();
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
// Validate essential environment configuration on startup
const SARVAM_API_KEY = process.env.SARVAM_API_KEY?.trim();
if (!SARVAM_API_KEY) {
  console.error(
    "FATAL ERROR: SARVAM_API_KEY environment variable is not defined.",
  );
  process.exit(1);
}

/**
 * Parses a positive integer environment value with a safe fallback.
 */
function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

// Environment Constants
const PORT = process.env.PORT || 8081;
const IS_PROD = process.env.NODE_ENV === "production";
const SARVAM_API_URL =
  process.env.SARVAM_API_URL?.trim() ||
  "https://api.sarvam.ai/v2/chat/completions";
const DEFAULT_MODEL = process.env.SARVAM_MODEL?.trim() || "glm5.3";
const ALLOWED_REASONING_EFFORTS = new Set(["low", "high", "max"]);
const configuredReasoningEffort = process.env.SARVAM_REASONING_EFFORT?.trim();
const DEFAULT_REASONING_EFFORT = ALLOWED_REASONING_EFFORTS.has(
  configuredReasoningEffort,
)
  ? configuredReasoningEffort
  : "low";
const DEFAULT_MAX_TOKENS = parsePositiveInt(
  process.env.SARVAM_MAX_TOKENS,
  4096,
);
const MAX_INPUT_CHARS = 6000;
const MAX_LESSON_CHARS = 50000;

// Supported Sarvam AI models allowlist (legacy/unknown model names fall back to DEFAULT_MODEL)
const ALLOWED_MODELS = new Set(["glm5.3", "glm5.3-flash", DEFAULT_MODEL]);

/**
 * Validates and falls back to DEFAULT_MODEL if requested model is unsupported.
 */
function getValidatedModel(requestedModel) {
  if (
    typeof requestedModel === "string" &&
    ALLOWED_MODELS.has(requestedModel.trim())
  ) {
    return requestedModel.trim();
  }
  return DEFAULT_MODEL;
}

/**
 * Helper to validate user input payload
 */
function validateTextInput(input, fieldName, maxChars = MAX_INPUT_CHARS) {
  if (typeof input !== "string" || !input.trim()) {
    return {
      valid: false,
      error: `${fieldName} is required and must be a non-empty string.`,
    };
  }
  const trimmed = input.trim();
  if (trimmed.length > maxChars) {
    return {
      valid: false,
      error: `${fieldName} exceeds maximum permitted length of ${maxChars} characters.`,
    };
  }
  return { valid: true, sanitized: trimmed };
}

/**
 * Calls Sarvam AI's OpenAI-compatible Chat Completion V2 API.
 */
async function callSarvamChatCompletions(payload, signal) {
  const response = await fetch(SARVAM_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "api-subscription-key": SARVAM_API_KEY,
    },
    body: JSON.stringify(payload),
    signal,
  });

  if (!response.ok) {
    let errorDetail = `Sarvam AI API returned HTTP ${response.status}`;
    try {
      const errorText = await response.text();
      if (errorText) {
        try {
          const parsed = JSON.parse(errorText);
          const message =
            parsed?.error?.message ||
            parsed?.message ||
            parsed?.detail ||
            errorText;
          errorDetail = `${errorDetail}: ${typeof message === "string" ? message : JSON.stringify(message)}`;
        } catch {
          errorDetail = `${errorDetail}: ${errorText.slice(0, 300)}`;
        }
      }
    } catch {
      // Preserve HTTP status error message if reading body fails
    }
    const err = new Error(errorDetail);
    err.status = response.status;
    throw err;
  }

  return response;
}

// Initialize Express app
const app = express();

// Security: Disable Express fingerprinting header
app.disable("x-powered-by");

// Security: Use Helmet for defensive HTTP security headers
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
  }),
);

// Security: Configure CORS with explicit origin allowlist
const defaultAllowedOrigins = [
  "https://linguist-iq.vercel.app",
  "http://localhost:3000",
  "http://localhost:5173",
  "http://localhost:8080",
];

const configuredOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(",")
      .map((origin) => origin.trim())
      .filter(Boolean)
  : defaultAllowedOrigins;

const corsOptions = {
  origin: (origin, callback) => {
    // Allow non-browser requests or allowed browser origins
    if (
      !origin ||
      configuredOrigins.includes(origin) ||
      (!IS_PROD && origin.startsWith("http://localhost:"))
    ) {
      return callback(null, true);
    }
    return callback(new Error(`Origin ${origin} is not allowed by CORS`));
  },
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
  credentials: true,
  maxAge: 86400,
};

app.use(cors(corsOptions));
app.options("*", cors(corsOptions));

// Security: Limit request body payload size to prevent DoS (allow rich lesson markdown payloads)
app.use(express.json({ limit: "500kb" }));

// Security: Rate limiting to protect LLM endpoints against abuse and financial DoS
const apiRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 60, // Limit each IP to 60 generation requests per 15 minutes
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: "Too many requests. Please wait a few moments before trying again.",
  },
});

app.use("/api/", apiRateLimiter);

/**
 * Helper function to interact with Sarvam AI API with streaming & client abort handling
 */
const generateChatCompletion = async (
  req,
  res,
  userPrompt,
  model,
  messagePrefix,
) => {
  const abortController = new AbortController();
  let reader;

  // Abort ongoing Sarvam AI stream if client disconnects before response finishes
  res.on("close", () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  });

  try {
    const validatedModel = getValidatedModel(model);

    const sarvamResponse = await callSarvamChatCompletions(
      {
        model: validatedModel,
        messages: [
          { role: "system", content: messagePrefix },
          { role: "user", content: userPrompt },
        ],
        reasoning_effort: DEFAULT_REASONING_EFFORT,
        temperature: 0.7,
        top_p: 0.9,
        max_tokens: DEFAULT_MAX_TOKENS,
        stream: true,
      },
      abortController.signal,
    );

    if (!sarvamResponse.body) {
      throw new Error(
        "Sarvam AI API response did not include a readable stream.",
      );
    }

    // Set headers for SSE (Server-Sent Events)
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");

    res.flushHeaders();

    reader = sarvamResponse.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let emittedContent = false;
    let streamDone = false;

    const processLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line || line.startsWith(":") || !line.startsWith("data:")) {
        return;
      }

      const data = line.slice(5).trim();
      if (!data) {
        return;
      }
      if (data === "[DONE]") {
        streamDone = true;
        return;
      }

      let part;
      try {
        part = JSON.parse(data);
      } catch (parseErr) {
        console.warn(
          "Skipping malformed SSE chunk from Sarvam AI:",
          parseErr.message,
        );
        return;
      }

      const choice = part?.choices?.[0];
      const deltaContent = choice?.delta?.content;
      if (deltaContent) {
        emittedContent = true;
        res.write(
          `data: ${JSON.stringify({
            content: deltaContent,
          })}\n\n`,
        );
        if (typeof res.flush === "function") {
          res.flush();
        }
      }

      if (choice?.finish_reason === "length" && !emittedContent) {
        console.warn(
          `Sarvam AI model ${validatedModel} hit max_tokens (${DEFAULT_MAX_TOKENS}) before emitting content (reasoning_effort=${DEFAULT_REASONING_EFFORT}).`,
        );
      }
    };

    while (!streamDone && !abortController.signal.aborted) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        processLine(line);
        if (streamDone || abortController.signal.aborted) {
          break;
        }
      }
    }

    buffer += decoder.decode();
    if (!streamDone && !abortController.signal.aborted && buffer.trim()) {
      for (const line of buffer.split("\n")) {
        processLine(line);
        if (streamDone || abortController.signal.aborted) {
          break;
        }
      }
    }

    if (!res.writableEnded && !abortController.signal.aborted) {
      res.write('event: end\ndata: {"message": "Stream completed"}\n\n');
      res.end();
    }
  } catch (error) {
    if (abortController.signal.aborted || error.name === "AbortError") {
      console.log("Client terminated connection; LLM generation aborted.");
      return;
    }

    console.error("Error with Sarvam AI API:", error.message);
    if (!res.headersSent) {
      res.status(500).json({
        error: "Failed to generate content",
        ...(IS_PROD ? {} : { details: error.message }),
      });
    } else if (!res.writableEnded) {
      res.write('event: error\ndata: {"error": "API connection failed"}\n\n');
      res.end();
    }
  } finally {
    if (reader) {
      if (abortController.signal.aborted) {
        reader.cancel().catch(() => {});
      }
      try {
        reader.releaseLock();
      } catch {
        // Reader may already be released or closed
      }
    }
  }
};

const LESSON_SYSTEM_PROMPT = `You are LinguistIQ, an expert, encouraging tutor who creates clear, memorable, structured lessons.

Turn the user's input into a focused, practical lesson written strictly in rich GitHub Flavored Markdown. Do not include any greeting or meta-commentary — start directly with the \`# Title\`.

### Adaptation Rules
- If the input is a **language-learning topic** (grammar, vocabulary, phrases, script, pronunciation, or culture), include: target-script examples with phonetic/romanized reading, literal vs. natural translation, formality/register notes (casual vs. polite), and a short real-world mini-dialogue.
- If the input is a **general or technical topic**, adapt the examples to real-world scenarios and skip language-specific elements.
- If the input is **very brief or vague**, choose the most useful foundational interpretation and note your assumption in one short blockquote line at the top.

### Lesson Structure
1. \`# Title\` — clear, engaging title.
2. **Learning Objectives** — 2–4 concise bullet points ("By the end of this lesson, you will...").
3. **Core Concept (Simple First)** — plain-language intuition before formal rules or nuance.
4. **Structured Breakdown** — organized subheadings with concrete examples, bold key terms, and inline callouts.
5. **Comparison Table** — include a clean Markdown table whenever contrasting rules, forms, usage, or closely related concepts adds clarity.
6. **Visual Guide** — when helpful, include one compact ASCII diagram or flowchart inside a fenced \`\`\`text code block (max 60 characters wide so it renders cleanly on mobile).
7. **Common Mistakes & Tips** — use \`>\` blockquotes for pitfalls, memory hooks, and "pro tips".
8. **Quick Practice** — 2–3 short self-check prompts followed by a clearly separated **Answers** bullet list (use pure Markdown only; do not use raw HTML tags such as \`<details>\` or \`<summary>\`).
9. **Key Takeaways** — 3–5 crisp summary bullets ideal for quick review.

### Quality & Length Constraints
- Target ~800–1,400 words so the lesson is thorough without truncating.
- Stay factually accurate; if a rule has notable exceptions, briefly highlight them instead of oversimplifying.
- Avoid filler, repetition, and giant walls of text; prefer short paragraphs and scannable formatting.`;

// Route to generate lesson content with streaming
app.post("/api/generateLesson", async (req, res) => {
  const { userInput, model } = req.body;
  const validation = validateTextInput(userInput, "userInput");

  if (!validation.valid) {
    return res.status(400).json({ error: validation.error });
  }

  await generateChatCompletion(
    req,
    res,
    validation.sanitized,
    model,
    LESSON_SYSTEM_PROMPT,
  );
});

const QUIZ_SYSTEM_PROMPT = `You are LinguistIQ, an assessment designer creating a crisp, accurate 5-question multiple-choice quiz based strictly on the lesson content provided by the user.

### Question Quality Rules
- Ground every question solely in facts, rules, examples, or nuances explicitly taught in the lesson. Do not introduce outside trivia.
- Do not repeat or copy the lesson's own Quick Practice questions or answers verbatim — test the concepts from fresh angles.
- Vary cognitive level and progress gently in difficulty:
  1. Recall / core concept
  2. Comprehension / distinction between related ideas
  3. Applied usage (choose the best option in a sentence or scenario)
  4. Common mistake / exception trap highlighted in the lesson
  5. Synthesis / trickier real-world example
- For language-learning lessons, favor realistic in-context sentences (particles, verb forms, register/formality, natural meaning). Include phonetic/romanized text consistently when the lesson uses non-Latin script.
- Make all 4 options plausible, similar in length and grammatical structure, and mutually exclusive. Never use "All of the above", "None of the above", or obviously absurd distractors.
- Ensure exactly one option is indisputably correct and matches \`Correct Answer\`.
- Balance correct answers across A, B, C, and D with no repeating or obvious pattern (never make more than 2 answers the same letter).
- If the input is very short, still write 5 distinct, fair questions testing different angles without duplicating wording.

### Strict Output Format (plain text only)
- Output exactly 5 questions (\`Question 1:\` through \`Question 5:\`), separated by a single blank line.
- Do NOT include any greeting, intro, closing note, code fences, numbering prefix, or Markdown formatting (no \`**bold**\`, \`*italics*\`, or backticks around labels or options).
- \`Correct Answer:\` must contain only the single uppercase letter (\`A\`, \`B\`, \`C\`, or \`D\`) with no punctuation or option text.

Use this exact structure for every question:

Question 1: [clear, single-sentence question]
A) [option A]
B) [option B]
C) [option C]
D) [option D]
Correct Answer: [A, B, C, or D]`;

// Route to generate quiz questions with streaming
app.post("/api/generateQuizzes", async (req, res) => {
  const { lessonContent, model } = req.body;
  const validation = validateTextInput(
    lessonContent,
    "lessonContent",
    MAX_LESSON_CHARS,
  );

  if (!validation.valid) {
    return res.status(400).json({ error: validation.error });
  }

  // Gracefully truncate to 30,000 characters if extraordinarily long, to stay comfortably within LLM context
  const safeContent =
    validation.sanitized.length > 30000
      ? validation.sanitized.slice(0, 30000)
      : validation.sanitized;

  await generateChatCompletion(
    req,
    res,
    safeContent,
    model,
    QUIZ_SYSTEM_PROMPT,
  );
});

// Lightweight health check route (free liveness probe for load balancers & uptime monitors)
app.get("/health", (req, res) => {
  res.status(200).json({
    status: "ok",
    service: "LinguistIQ-App",
    timestamp: new Date().toISOString(),
    uptime: Math.floor(process.uptime()),
  });
});

// Optional deep readiness check (for initial connectivity tests)
app.get("/health/readiness", async (req, res) => {
  try {
    const response = await callSarvamChatCompletions({
      model: DEFAULT_MODEL,
      messages: [
        { role: "system", content: "Reply with ok." },
        { role: "user", content: "ping" },
      ],
      reasoning_effort: "low",
      max_tokens: 32,
      stream: false,
    });
    const testCompletion = await response.json();

    res.json({
      status: "ready",
      sarvam_model: DEFAULT_MODEL,
      test_response: testCompletion?.choices?.[0]?.message?.content || "ok",
    });
  } catch (error) {
    res.status(503).json({
      status: "degraded",
      error: "Sarvam AI API service unavailable",
      ...(IS_PROD ? {} : { details: error.message }),
    });
  }
});

// 404 handler for unrecognized routes
app.use((req, res) => {
  res.status(404).json({ error: "Endpoint not found" });
});

// Centralized error handling middleware
app.use((err, req, res, next) => {
  console.error("Global error handler:", err);
  if (!res.headersSent) {
    res.status(err.status || 500).json({
      error: "Internal server error",
      ...(IS_PROD ? {} : { details: err.message }),
    });
  }
});

// Start the server
const server = app.listen(PORT, () => {
  console.log(
    `Server running in ${IS_PROD ? "production" : "development"} mode on port ${PORT}`,
  );
  console.log(
    `Default Sarvam model: ${DEFAULT_MODEL} (reasoning_effort: ${DEFAULT_REASONING_EFFORT}, max_tokens: ${DEFAULT_MAX_TOKENS})`,
  );
});

// Graceful shutdown handling
const handleShutdown = (signal) => {
  console.log(`Received ${signal}. Shutting down gracefully...`);
  server.close(() => {
    console.log("HTTP server closed.");
    process.exit(0);
  });

  setTimeout(() => {
    console.error("Forceful shutdown after timeout.");
    process.exit(1);
  }, 10000).unref();
};

process.on("SIGTERM", () => handleShutdown("SIGTERM"));
process.on("SIGINT", () => handleShutdown("SIGINT"));

process.on("unhandledRejection", (reason, promise) => {
  console.error("Unhandled Rejection at:", promise, "reason:", reason);
});

process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception thrown:", err);
  process.exit(1);
});
