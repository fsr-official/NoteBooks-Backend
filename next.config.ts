import { withWorkflow } from "workflow/next";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Workflow SDK will generate routes at /.well-known/workflow/v1/flow
};

export default withWorkflow(nextConfig);
