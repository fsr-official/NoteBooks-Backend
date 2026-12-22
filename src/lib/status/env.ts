import "server-only";

export type EnvRequirement = {
  name: string;
  required: boolean;
  present: boolean;
};

const REQUIRED_ENV_VARS: readonly string[] = [
  "SUPABASE_URL",
  "SUPABASE_PUBLISHABLE_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "KV_REST_API_URL",
  "KV_REST_API_TOKEN",
  "QSTASH_URL",
  "QSTASH_TOKEN",
  "QSTASH_CURRENT_SIGNING_KEY",
  "QSTASH_NEXT_SIGNING_KEY",
  "APP_BASE_URL",
  "CORS_ALLOWED_ORIGINS",
  "TURNSTILE_SECRET_KEY",
  "TURNSTILE_SITE_KEY",
  "DESMOS_API_KEY",
  "GITHUB_CLIENT_ID",
  "GITHUB_CLIENT_SECRET",
  "GITHUB_REDIRECT_URI",
];

const OPTIONAL_ENV_VARS: readonly string[] = [
  "GROQ_API_KEY_MAIN",
  "GROQ_API_KEY_SCIENCE",
  "GROQ_API_KEY_COMMERCE",
  "GROQ_API_KEY_HUMANITIES",
  "GROQ_API_KEY_LOWER_SECONDARY",
];

function isPresent(name: string): boolean {
  const value = process.env[name];
  return typeof value === "string" && value.trim().length > 0;
}

export function getEnvRequirements(): EnvRequirement[] {
  return [
    ...REQUIRED_ENV_VARS.map((name): EnvRequirement => ({
      name,
      required: true,
      present: isPresent(name),
    })),
    ...OPTIONAL_ENV_VARS.map((name): EnvRequirement => ({
      name,
      required: false,
      present: isPresent(name),
    })),
  ];
}

export function allRequiredEnvPresent(requirements: EnvRequirement[]): boolean {
  return requirements.every((requirement) => !requirement.required || requirement.present);
}

export function missingRequiredEnv(requirements: EnvRequirement[]): string[] {
  return requirements.filter((requirement) => requirement.required && !requirement.present).map((r) => r.name);
}
