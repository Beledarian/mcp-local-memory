/**
 * Provider-neutral JSON generation for the optional LLM features
 * (LLM archivist, consolidation, cluster labeling).
 *
 * Defaults reproduce the earlier Ollama-only behaviour: `/api/generate`
 * at `OLLAMA_URL` (or localhost), model `OLLAMA_MODEL` (or `llama3`),
 * `format: 'json'`, timeout `OLLAMA_TIMEOUT_MS` (or 15 s).
 */

export type LlmProvider = 'ollama' | 'openai';

export interface LlmConfig {
    provider: LlmProvider;
    /** Full request URL. */
    url: string;
    model: string;
    /** Sent as `Authorization: Bearer <key>` only when set. Never logged. */
    apiKey?: string;
    timeoutMs: number;
}

export const DEFAULT_OLLAMA_URL = 'http://localhost:11434/api/generate';
/** LM Studio's local server. No cloud default: nothing leaves the machine unless configured. */
export const DEFAULT_OPENAI_URL = 'http://localhost:1234/v1/chat/completions';
export const DEFAULT_LLM_MODEL = 'llama3';
export const DEFAULT_LLM_TIMEOUT_MS = 15_000;

type Env = Record<string, string | undefined>;

const nonEmpty = (value: string | undefined): string | undefined => {
    const trimmed = value?.trim();
    return trimmed ? trimmed : undefined;
};

const positiveNumber = (value: string | undefined): number | undefined => {
    const parsed = Number(value);
    return value !== undefined && Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
};

/**
 * Accepts either a full `/chat/completions` URL or an OpenAI-style base URL
 * (`http://host:1234/v1`) and returns the full chat completions URL.
 */
export const normalizeOpenAiUrl = (url: string): string => {
    const trimmed = url.trim();
    try {
        const parsed = new URL(trimmed);
        const cleanPath = parsed.pathname.replace(/\/+$/, '');
        parsed.pathname = /\/chat\/completions$/i.test(cleanPath)
            ? cleanPath
            : `${cleanPath}/chat/completions`;
        return parsed.toString();
    } catch {
        const clean = trimmed.replace(/\/+$/, '');
        return /\/chat\/completions$/i.test(clean) ? clean : `${clean}/chat/completions`;
    }
};

/** Endpoint for logs: origin and path only, so credentials or query keys never reach stderr. */
export const describeEndpoint = (url: string): string => {
    try {
        const parsed = new URL(url);
        return `${parsed.origin}${parsed.pathname}`;
    } catch {
        return '(invalid URL)';
    }
};

/**
 * Reads the LLM configuration from the environment.
 *
 * `OLLAMA_URL` and `OLLAMA_MODEL` are legacy names that only apply to the
 * `ollama` provider; `OLLAMA_TIMEOUT_MS` applies to both.
 * Throws on an unknown `LLM_PROVIDER` so a typo never sends text somewhere unexpected.
 */
export const resolveLlmConfig = (env: Env = process.env): LlmConfig => {
    const rawProvider = (nonEmpty(env.LLM_PROVIDER) ?? 'ollama').toLowerCase();
    if (rawProvider !== 'ollama' && rawProvider !== 'openai') {
        throw new Error(
            `Unknown LLM_PROVIDER "${rawProvider}". Use "ollama" or "openai".`,
        );
    }
    const provider: LlmProvider = rawProvider;
    const legacyOllama = provider === 'ollama';

    const explicitUrl = nonEmpty(env.LLM_URL) ?? (legacyOllama ? nonEmpty(env.OLLAMA_URL) : undefined);
    const url = provider === 'openai'
        ? normalizeOpenAiUrl(explicitUrl ?? DEFAULT_OPENAI_URL)
        : explicitUrl ?? DEFAULT_OLLAMA_URL;

    const model = nonEmpty(env.LLM_MODEL)
        ?? (legacyOllama ? nonEmpty(env.OLLAMA_MODEL) : undefined)
        ?? DEFAULT_LLM_MODEL;

    const timeoutMs = positiveNumber(env.LLM_TIMEOUT_MS)
        ?? positiveNumber(env.OLLAMA_TIMEOUT_MS)
        ?? DEFAULT_LLM_TIMEOUT_MS;

    return { provider, url, model, apiKey: nonEmpty(env.LLM_API_KEY), timeoutMs };
};

/**
 * Parses a JSON object from model output. Tries the whole text first, then the
 * first balanced `{...}` block (for servers that ignore JSON mode and wrap the
 * answer in prose or code fences).
 */
export const extractJsonObject = (text: string): any => {
    try {
        const parsed = JSON.parse(text);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed;
        }
    } catch {
        // fall through to scanning
    }
    for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
        let depth = 0;
        let inString = false;
        let escaped = false;
        for (let i = start; i < text.length; i++) {
            const ch = text[i];
            if (inString) {
                if (escaped) escaped = false;
                else if (ch === '\\') escaped = true;
                else if (ch === '"') inString = false;
                continue;
            }
            if (ch === '"') inString = true;
            else if (ch === '{') depth++;
            else if (ch === '}' && --depth === 0) {
                try {
                    return JSON.parse(text.slice(start, i + 1));
                } catch {
                    break; // try the next '{'
                }
            }
        }
    }
    throw new Error('LLM response contained no JSON object');
};

const buildRequest = (prompt: string, config: LlmConfig, jsonMode: boolean): string =>
    JSON.stringify(
        config.provider === 'openai'
            ? {
                model: config.model,
                messages: [{ role: 'user', content: prompt }],
                stream: false,
                ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
            }
            : {
                model: config.model,
                prompt,
                stream: false,
                format: 'json',
            },
    );

const post = (prompt: string, config: LlmConfig, jsonMode: boolean) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
    return fetch(config.url, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(config.timeoutMs),
        body: buildRequest(prompt, config, jsonMode),
    });
};

/**
 * Sends `prompt` to the configured LLM and returns the parsed JSON object.
 * Throws on HTTP errors, timeouts and unparseable output.
 */
export const generateJson = async (
    prompt: string,
    config: LlmConfig = resolveLlmConfig(),
): Promise<any> => {
    let response = await post(prompt, config, true);
    // Some OpenAI-compatible servers (e.g. LM Studio, FastAPI/vLLM) reject
    // response_format json_object with 400 or 422; retry once without it.
    if (config.provider === 'openai' && (response.status === 400 || response.status === 422)) {
        await response.body?.cancel?.().catch(() => {});
        response = await post(prompt, config, false);
    }
    if (!response.ok) {
        throw new Error(`LLM request failed: ${response.status ?? ''} ${response.statusText ?? ''}`.trim());
    }
    const data: any = await response.json();
    const text = config.provider === 'openai'
        ? data?.choices?.[0]?.message?.content
        : data?.response;
    if (typeof text !== 'string') {
        throw new Error('LLM response had no text content');
    }
    return extractJsonObject(text);
};
