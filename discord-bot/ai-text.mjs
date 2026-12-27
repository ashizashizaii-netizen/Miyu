// Shared text-generation adapter. Provider selection is supplied by the caller.
export async function generateTextReply({
  provider = "gemini",
  text,
  history = [],
  instruction,
  geminiApiKey,
  openaiApiKey,
  geminiModel = "gemini-2.5-flash",
  openaiModel = "gpt-6.3-astra",
  fetchImpl = fetch,
}) {
  if (provider === "openai") {
    if (!openaiApiKey) throw new Error("OpenAI is selected but OPENAI_API_KEY is not configured.");
    const response = await fetchImpl("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + openaiApiKey,
      },
      body: JSON.stringify({
        model: openaiModel,
        instructions: instruction,
        input: [
          ...history.map(item => ({
            role: item.role === "model" ? "assistant" : "user",
            content: item.text,
          })),
          { role: "user", content: text },
        ],
        store: false,
        max_output_tokens: 1024,
      }),
      signal: AbortSignal.timeout(45000),
    });
    if (!response.ok) {
      const details = await response.text();
      throw new Error("OpenAI API status " + response.status + ": " + details.slice(0, 300));
    }
    const data = await response.json();
    const reply = (data.output ?? [])
      .filter(item => item.type === "message" && item.role === "assistant")
      .flatMap(item => item.content ?? [])
      .filter(part => part.type === "output_text")
      .map(part => part.text ?? "")
      .join("");
    if (!reply.trim()) throw new Error("Empty OpenAI reply.");
    return reply.trim();
  }

  if (provider !== "gemini") throw new Error("Unsupported AI provider: " + provider);
  if (!geminiApiKey) throw new Error("Gemini is selected but GEMINI_API_KEY is not configured.");
  const url = "https://generativelanguage.googleapis.com/v1beta/models/" +
    encodeURIComponent(geminiModel) + ":generateContent";
  const contents = [
    ...history.map(item => ({
      role: item.role === "model" ? "model" : "user",
      parts: [{ text: item.text }],
    })),
    { role: "user", parts: [{ text }] },
  ];
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": geminiApiKey },
    body: JSON.stringify({
      contents,
      systemInstruction: { parts: [{ text: instruction }] },
      generationConfig: { maxOutputTokens: 1024, temperature: 0.7 },
    }),
    signal: AbortSignal.timeout(45000),
  });
  if (!response.ok) {
    const details = await response.text();
    throw new Error("Gemini API status " + response.status + ": " + details.slice(0, 300));
  }
  const data = await response.json();
  const reply = (data.candidates?.[0]?.content?.parts ?? [])
    .map(part => part.text ?? "").join("");
  if (!reply.trim()) throw new Error("Empty Gemini reply.");
  return reply.trim();
}
