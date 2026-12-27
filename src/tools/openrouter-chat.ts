export interface OpenRouterChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface OpenRouterChatOptions {
  apiKey: string;
  model: string;
  fetchFn?: typeof fetch;
  temperature: number;
  maxTokens: number;
  emptyResponseMessage: string;
}

export async function openRouterChat(
  messages: OpenRouterChatMessage[],
  options: OpenRouterChatOptions,
): Promise<string> {
  const response = await (options.fetchFn ?? fetch)('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${options.apiKey}` },
    body: JSON.stringify({
      model: options.model,
      messages,
      temperature: options.temperature,
      max_tokens: options.maxTokens,
      reasoning: { enabled: false },
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`OpenRouter ${response.status}`);
  const result = (await response.json()) as {
    choices?: { message?: { content?: string | null } }[];
  };
  const content = result.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) throw new Error(options.emptyResponseMessage);
  return content.trim();
}
