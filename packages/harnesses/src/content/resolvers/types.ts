export interface ResolverContext {
  projectRoot: string;
  managerConfig?: import('../../manager/schema.js').ManagerConfig;
  /** Render explicitly selected package sources for a reviewed ownership transition. */
  packageRuleIds?: readonly string[];
  projectName?: string;
  phase?: string;
  packageManager?: string;
  nodeVersion?: string;
}

export type ResolverFn = (ctx: ResolverContext) => string;
