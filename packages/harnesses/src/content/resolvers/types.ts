export interface ResolverContext {
  projectRoot: string;
  managerConfig?: import('../../manager/schema.js').ManagerConfig;
  projectName?: string;
  phase?: string;
  packageManager?: string;
  nodeVersion?: string;
}

export type ResolverFn = (ctx: ResolverContext) => string;
