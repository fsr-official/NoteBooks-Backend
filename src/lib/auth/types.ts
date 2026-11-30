export const CLIENT_SCOPES = [
  "read:catalog",
  "read:notes",
  "read:media",
  "user:data",
  "admin:*",
] as const;

export type ClientScope = (typeof CLIENT_SCOPES)[number];
export type ClientType = "first-party-public" | "first-party-server";

export type ClientRateLimit = {
  requests: number;
  windowSeconds: number;
  burst: number;
};

export type ApiClientRecord = {
  id: string;
  name: string;
  type: ClientType;
  scopes: ClientScope[];
  rateLimit: ClientRateLimit;
  enabled: boolean;
};

export type VerifiedUser = {
  id: string;
};
