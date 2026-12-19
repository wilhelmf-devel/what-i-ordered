import type { Config } from '../config.js';
import type { Logger } from '../logger.js';
import { LlmClient } from './client.js';
import { AnthropicBackend } from './providers/anthropic.js';
import { GeminiBackend } from './providers/gemini.js';
import { OpenAiCompatibleBackend } from './providers/openai.js';
import type { ChatBackend } from './types.js';

export function createBackend(cfg: Config['llm']): ChatBackend {
  switch (cfg.provider) {
    case 'gemini':
      return new GeminiBackend(cfg.apiKey!, cfg.baseUrl);
    case 'anthropic':
      return new AnthropicBackend(cfg.apiKey!, cfg.baseUrl);
    case 'openai':
      return new OpenAiCompatibleBackend('openai', cfg.apiKey, cfg.baseUrl);
    case 'ollama':
      return new OpenAiCompatibleBackend('ollama', cfg.apiKey, cfg.baseUrl);
  }
}

export function createLlmClient(config: Config, logger: Logger): LlmClient {
  return new LlmClient({
    backend: createBackend(config.llm),
    modelClassify: config.llm.modelClassify,
    modelExtract: config.llm.modelExtract,
    language: config.language,
    logger,
    requestsPerMinute: config.llm.requestsPerMinute,
  });
}
