/** Validation bounds shared between host schemas and management panel forms. */
export const LIMITS = {
  ruleName: 100,
  ruleInstruction: 2000,
  evalTimeoutSeconds: { min: 30, max: 600 },
  maxWorkers: { min: 1, max: 16 },
  prepareCommand: 4000,
  finishCommand: 4000,
  spendCommand: 4000,
  tokenBudget: 200,
  prepareRetries: { min: 0, max: 100 },
  silenceMinutes: { min: 0, max: 1440 },
  promptMaxChars: { min: 1000, max: 1_000_000 },
  admissionContextMaxPages: { min: 1, max: 100 },
  admissionContextTimeoutMs: { min: 1, max: 90_000 },
  modelProxySyncMinutes: { min: 0, max: 1440 },
  agentTokenRefreshMinutes: { min: 0, max: 120 },
} as const
