import Anthropic from '@anthropic-ai/sdk';
import { AiError, fromStatus, parseJson, type Llm, type LlmRequest, type LlmResult, type ProviderConfig } from './types.ts';

export function anthropic(config: ProviderConfig): Llm {
  const client = new Anthropic({
    apiKey: config.key,
    authToken: null,
    // The SDK adds /v1 itself.
    baseURL: config.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, ''),
    maxRetries: 1,
    timeout: 120_000,
    // A redirect could carry the API key to another server.
    fetchOptions: { redirect: 'error' },
  });

  return {
    async json(request: LlmRequest): Promise<LlmResult> {
      const content: Anthropic.ContentBlockParam[] = [];
      if (request.image) {
        content.push({ type: 'image', source: { type: 'base64', media_type: request.image.type, data: request.image.data.toString('base64') } });
      }
      content.push({ type: 'text', text: request.user });
      const messages: Anthropic.MessageParam[] = [{ role: 'user', content }];
      const urls = new Set<string>();

      try {
        // A long search can pause. Sending the answer back unchanged lets it continue.
        for (let turn = 0; turn < 5; turn++) {
          const answer = await client.messages.create({
            model: config.model,
            max_tokens: 12_000,
            system: request.system,
            messages,
            output_config: { format: { type: 'json_schema', schema: request.schema } },
            ...(request.search && {
              // "direct" works with every model and keeps web search eligible for zero data retention.
              tools: [{ type: 'web_search_20260318' as const, name: 'web_search' as const, max_uses: 4, allowed_callers: ['direct' as const] }],
            }),
          });
          for (const block of answer.content) {
            if (block.type === 'web_search_tool_result' && Array.isArray(block.content)) for (const hit of block.content) urls.add(hit.url);
          }
          if (answer.stop_reason === 'pause_turn') {
            messages.push({ role: 'assistant', content: answer.content as Anthropic.ContentBlockParam[] });
            continue;
          }
          if (answer.stop_reason === 'refusal') throw new AiError('refused', false);
          if (answer.stop_reason !== 'end_turn') throw new AiError('bad_answer', true, String(answer.stop_reason));
          const last = answer.content.filter((block) => block.type === 'text').at(-1);
          return { data: parseJson(last?.text ?? ''), urls: [...urls] };
        }
        throw new AiError('bad_answer', true, 'pause_turn');
      } catch (error) {
        if (error instanceof AiError) throw error;
        if (error instanceof Anthropic.APIConnectionError) throw new AiError('network', true, error.message);
        if (error instanceof Anthropic.APIError) throw fromStatus(error.status ?? 500, error.message);
        throw error;
      }
    },
  };
}
