import { AiError, fromStatus } from './types.ts';

/** POST to a provider the admin configured. Redirects are refused so the API key cannot travel to another host. */
export async function post(url: string, headers: Record<string, string>, body: string | FormData | Uint8Array<ArrayBuffer>, timeout: number): Promise<any> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(timeout) });
    text = await response.text();
  } catch (error) {
    throw new AiError('network', true, error instanceof Error ? error.message : '');
  }
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch { /* handled below */ }
  if (!response.ok) {
    const message = data?.error?.message ?? data?.err_msg ?? data?.error ?? text;
    throw fromStatus(response.status, typeof message === 'string' ? message : '');
  }
  if (!data) throw new AiError('bad_answer', true);
  return data;
}

export const join = (base: string, path: string) => base.replace(/\/+$/, '') + path;
