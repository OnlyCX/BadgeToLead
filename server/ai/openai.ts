import { join, post } from './http.ts';
import { AiError, parseJson, type Llm, type LlmRequest, type LlmResult, type ProviderConfig } from './types.ts';

/** Works with OpenAI and with servers that speak the same interface, such as Hetzner Inference and Ollama. */
export function openai(config: ProviderConfig): Llm {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (config.key) headers.authorization = `Bearer ${config.key}`;
  const call = (path: string, body: object) => post(join(config.baseUrl, path), headers, JSON.stringify({ model: config.model, ...body }), 180_000);

  async function chat(request: LlmRequest): Promise<LlmResult> {
    const messages = (system: string) => [
      { role: 'system', content: system },
      {
        role: 'user',
        content: request.image
          ? [
              { type: 'image_url', image_url: { url: `data:${request.image.type};base64,${request.image.data.toString('base64')}` } },
              { type: 'text', text: request.user },
            ]
          : request.user,
      },
    ];
    let answer;
    try {
      answer = await call('/chat/completions', {
        messages: messages(request.system),
        response_format: { type: 'json_schema', json_schema: { name: 'badgetolead', strict: true, schema: request.schema } },
      });
    } catch (error) {
      // Some servers only know plain JSON mode. Then the schema goes into the prompt instead.
      if (!(error instanceof AiError) || error.code !== 'rejected' || !/response_format|json_schema|schema/i.test(error.detail)) throw error;
      answer = await call('/chat/completions', {
        messages: messages(`${request.system}\n\nAnswer with one JSON object that follows this JSON schema:\n${JSON.stringify(request.schema)}`),
        response_format: { type: 'json_object' },
      });
    }
    const message = answer.choices?.[0]?.message;
    if (message?.refusal) throw new AiError('refused', false);
    return { data: parseJson(String(message?.content ?? '')), urls: [] };
  }

  /** Web search is only available through OpenAI's Responses interface. */
  async function search(request: LlmRequest): Promise<LlmResult> {
    const answer = await call('/responses', {
      input: [{ role: 'system', content: request.system }, { role: 'user', content: request.user }],
      tools: [{ type: 'web_search' }],
      include: ['web_search_call.action.sources'],
      text: { format: { type: 'json_schema', name: 'badgetolead', strict: true, schema: request.schema } },
      store: false,
    });
    const urls = new Set<string>();
    let text = '';
    for (const item of answer.output ?? []) {
      for (const source of item.action?.sources ?? []) if (source.url) urls.add(source.url);
      if (item.action?.url) urls.add(item.action.url);
      for (const part of item.type === 'message' ? item.content ?? [] : []) {
        if (part.type === 'refusal') throw new AiError('refused', false);
        if (part.type === 'output_text') text = part.text;
        for (const note of part.annotations ?? []) if (note.url) urls.add(note.url);
      }
    }
    return { data: parseJson(text), urls: [...urls] };
  }

  return { json: (request) => (request.search ? search(request) : chat(request)) };
}
