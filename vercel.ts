import { routes, deploymentEnv, type VercelConfig } from "@vercel/config/v1";

export const config: VercelConfig = {
  buildCommand: "pnpm run build",
  framework: "nextjs",
  devCommand: "pnpm run dev",
  crons: [
    {
      path: "/api/cron/repository-reconciliation",
      schedule: "0 */6 * * *", // every 6 hours
    },
  ],
  headers: [
    routes.cacheControl("/static/(.*)", { public: true, maxAge: "1 week", immutable: true }),
  ],
};
