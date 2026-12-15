ALTER TABLE provider_models ADD COLUMN credential_family TEXT NOT NULL DEFAULT 'GPT'
  CHECK (credential_family IN ('GPT','CLAUDE','DEEPSEEK','GLM','KIMI','GEMINI','GROK'));
