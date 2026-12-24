// One place for every AI call. Each Groq model has its own free-tier limits, so each
// job has a list of models, and we move to the next one when a model is busy or fails.
const URL = "https://api.groq.com/openai/v1/chat/completions";

const POOLS = {
  moderation: ["openai/gpt-oss-120b", "openai/gpt-oss-safeguard-20b"],
  ask: ["openai/gpt-oss-20b", "openai/gpt-oss-120b"],
  commentary: ["qwen/qwen3.8-27b", "allam-2-7b"],
};

const OPTIONS = {
  "openai/gpt-oss-120b": { maxTokens: 500, extra: { reasoning_effort: "low" } },
  "openai/gpt-oss-20b": { maxTokens: 500, extra: { reasoning_effort: "low" } },
  "openai/gpt-oss-safeguard-20b": { maxTokens: 500, extra: { reasoning_effort: "low" } },
  "qwen/qwen3.8-27b": { maxTokens: 1200, extra: {} },
  "allam-2-7b": { maxTokens: 200, extra: {} },
};

const pausedUntil = new Map(); // model -> time when we may try it again

// To change the models without editing code, set MODERATION_MODELS, ASK_MODELS or
// COMMENTARY_MODELS in Render, for example "openai/gpt-oss-120b,qwen/qwen3.8-27b"
function modelsFor(purpose) {
  const custom = process.env[purpose.toUpperCase() + "_MODELS"];
  if (custom) return custom.split(",").map((s) => s.trim()).filter(Boolean);
  return POOLS[purpose] || [];
}

// Some models print their thinking inside <think> tags. Remove it.
function cleanText(raw) {
  let t = String(raw || "");
  t = t.replace(/<think>[\s\S]*?<\/think>/gi, "");
  if (/<think>/i.test(t)) return ""; // thinking was cut off, there is no answer
  return t.trim();
}

export async function chat(
  purpose,
  { system, user, temperature = 0, timeoutMs = 8000 }
) {
  const key = process.env.GROQ_API_KEY;
  if (!key) return null;

  for (const model of modelsFor(purpose)) {
    if (Date.now() < (pausedUntil.get(model) || 0)) continue;
    const opt = OPTIONS[model] || { maxTokens: 500, extra: {} };

    try {
      const res = await fetch(URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + key,
        },
        body: JSON.stringify({
          model,
          temperature,
          max_tokens: opt.maxTokens,
          ...opt.extra,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!res.ok) {
        const detail = (await res.text().catch(() => "")).slice(0, 500);
        const retry = Number(res.headers.get("retry-after")) || 0;
        let wait = 10 * 60 * 1000; // 400 or 404: probably a wrong setting, try later
        if (res.status === 429) {
          wait = Math.max(retry * 1000, 10000);
          if (detail.includes("(RPD)")) wait = Math.max(wait, 15 * 60 * 1000); // daily limit
        } else if (res.status >= 500) {
          wait = 30000;
        }
        pausedUntil.set(model, Date.now() + wait);
        console.error(
          `llm: ${model} returned ${res.status}, paused ${Math.round(wait / 1000)}s` +
            (res.status === 429 ? "" : " " + detail.slice(0, 150))
        );
        continue;
      }

      const data = await res.json();
      const text = cleanText(data.choices?.[0]?.message?.content);
      if (!text) {
        console.error(`llm: ${model} gave an empty answer`);
        continue;
      }
      return { text, model };
    } catch (err) {
      pausedUntil.set(model, Date.now() + 30000);
      console.error(`llm: ${model} failed: ${err.message}`);
    }
  }
  return null; // every model is busy or failed
}