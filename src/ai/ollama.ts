import type { ChatMessage, LLMProvider, LLMReply, ToolDefinition } from './llm.js';

type OllamaChatResponse = {
  message?: {
    content?: string;
    tool_calls?: { function: { name: string; arguments: Record<string, unknown> | string } }[];
  };
  error?: string;
};

export type OllamaOptions = {
  numCtx?: number;
  timeoutMs?: number;
  // Attempts per call for errors that may go away on their own (network, timeout, 5xx).
  attempts?: number;
  retryDelayMs?: number;
  fetchImpl?: typeof fetch;
};

class TransientError extends Error {}

export class OllamaProvider implements LLMProvider {
  private o: Required<OllamaOptions>;

  constructor(
    private baseUrl: string,
    private model: string,
    opts: OllamaOptions = {},
  ) {
    this.o = { numCtx: 8192, timeoutMs: 180_000, attempts: 3, retryDelayMs: 1000, fetchImpl: fetch, ...opts };
  }

  get numCtx() {
    return this.o.numCtx;
  }

  async chat(messages: ChatMessage[], tools?: ToolDefinition[], signal?: AbortSignal): Promise<LLMReply> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.once(messages, tools, signal);
      } catch (e) {
        // A cancelled request (client deadline, shutdown) is never retried.
        if (signal?.aborted || !(e instanceof TransientError) || attempt >= this.o.attempts) throw e;
        const delay = this.o.retryDelayMs * 2 ** (attempt - 1) * (0.5 + Math.random() / 2);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  private async once(messages: ChatMessage[], tools: ToolDefinition[] | undefined, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(this.o.timeoutMs);
    let res: Response;
    try {
      res = await this.o.fetchImpl(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: this.model,
          messages,
          tools,
          stream: false,
          think: false,
          keep_alive: '30m',
          options: { temperature: 0.1, num_ctx: this.o.numCtx },
        }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      if (timeout.aborted)
        throw new TransientError(`Ollama no ha respondido en ${Math.round(this.o.timeoutMs / 1000)} s`);
      throw new TransientError(`No se puede conectar con Ollama en ${this.baseUrl}: ${(e as Error).message}`);
    }
    const body = await res.text();
    let data: OllamaChatResponse;
    try {
      data = JSON.parse(body) as OllamaChatResponse;
    } catch {
      const msg = `Ollama devolvió una respuesta que no es JSON (HTTP ${res.status}): ${body.slice(0, 200)}`;
      throw res.status >= 500 ? new TransientError(msg) : new Error(msg);
    }
    if (!res.ok || data.error) {
      const msg = `Ollama: ${data.error ?? res.statusText} (HTTP ${res.status})`;
      throw res.status >= 500 || res.status === 429 ? new TransientError(msg) : new Error(msg);
    }
    return {
      content: data.message?.content?.trim() ?? '',
      toolCalls: (data.message?.tool_calls ?? []).map((c) => ({
        name: c.function.name,
        arguments:
          typeof c.function.arguments === 'string'
            ? safeJson(c.function.arguments)
            : (c.function.arguments ?? {}),
      })),
    };
  }

  async check(): Promise<{ ok: boolean; message: string }> {
    let names: string[];
    try {
      const res = await this.o.fetchImpl(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(3000) });
      names = ((await res.json()) as { models?: { name: string }[] }).models?.map((m) => m.name) ?? [];
    } catch {
      return {
        ok: false,
        message: `Ollama no responde en ${this.baseUrl}. Ábrelo desde el menú Inicio o ejecuta: ollama serve`,
      };
    }
    const wanted = this.model.includes(':') ? this.model : `${this.model}:latest`;
    if (!names.includes(wanted)) {
      return {
        ok: false,
        message: `Falta el modelo ${this.model}. Descárgalo con: ollama pull ${this.model}`,
      };
    }
    return { ok: true, message: `Ollama listo con ${this.model}` };
  }
}

function safeJson(s: string): Record<string, unknown> {
  try {
    return JSON.parse(s) as Record<string, unknown>;
  } catch {
    return {};
  }
}
