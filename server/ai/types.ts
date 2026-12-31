/** The only thing the rest of BadgeToLead knows about a language model. */
export interface Llm {
  json(request: LlmRequest): Promise<LlmResult>;
}

export type LlmRequest = {
  system: string;
  user: string;
  /** JPEG or PNG */
  image?: { data: Buffer; type: 'image/jpeg' | 'image/png' };
  schema: JsonSchema;
  /** Lets the provider search the web itself. */
  search?: boolean;
};

export type LlmResult = {
  data: unknown;
  /** Pages the provider really opened or found. Sources outside this list are not trusted. */
  urls: string[];
};

export type JsonSchema = { type: 'object'; properties: Record<string, unknown>; required: string[]; additionalProperties: false };

export type ProviderConfig = { id: string; baseUrl: string; model: string; key: string; research: 'search' | 'site' };

/** `retry` is true for problems that usually pass on their own, such as rate limits. */
export class AiError extends Error {
  code: 'auth' | 'model' | 'busy' | 'network' | 'bad_answer' | 'refused' | 'rejected' | 'no_provider' | 'no_photo';
  retry: boolean;
  detail: string;
  constructor(code: AiError['code'], retry: boolean, detail = '') {
    super(code);
    this.code = code;
    this.retry = retry;
    this.detail = detail.slice(0, 300);
  }
}

export function fromStatus(status: number, detail = ''): AiError {
  if (status === 401 || status === 403) return new AiError('auth', false, detail);
  if (status === 404) return new AiError('model', false, detail);
  if (status === 408 || status === 409 || status === 429 || status >= 500) return new AiError('busy', true, detail);
  return new AiError('rejected', false, detail);
}

/** Accepts plain JSON, and JSON that a smaller model wrapped in a code fence or in reasoning tags. */
export function parseJson(text: string): unknown {
  const clean = text.replace(/<think>[\s\S]*?<\/think>/g, '');
  const start = clean.indexOf('{');
  const end = clean.lastIndexOf('}');
  try {
    return JSON.parse(clean.slice(start, end + 1));
  } catch {
    throw new AiError('bad_answer', true);
  }
}
