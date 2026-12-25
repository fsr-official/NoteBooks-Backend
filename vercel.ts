import { routes, type VercelConfig } from "@vercel/config/v1";

export const config: VercelConfig = {
  buildCommand: "pnpm run build",
  framework: "nextjs",
  devCommand: "pnpm run dev",
  headers: [
    routes.cacheControl("/static/(.*)", { public: true, maxAge: "1 week", immutable: true }),
  ],
};
