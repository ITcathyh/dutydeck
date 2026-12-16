export const larkAppOptionalFeatures = {
  pin: { label: '卡片置顶', scopes: ['im:pin'] },
  urgent: { label: '卡片加急', scopes: ['im:message:urgent_app'] },
  taskChannel: { label: '飞书任务智能体通道', scopes: ['task:task:write'] },
} as const;

type OptionalFeature = keyof typeof larkAppOptionalFeatures;
export type LarkAppFeatureStatus = 'configured' | 'unavailable' | 'pending_review' | 'unverified';

export interface LarkAppSetupStatus {
  publication: 'published' | 'pending_review' | 'unverified';
  messageReception: 'unverified';
  features: Record<OptionalFeature, LarkAppFeatureStatus>;
  slashCommands: NonNullable<LarkAppCreationJob['slashCommands']> | 'pending_review' | 'unverified';
}

export function larkAppSetupStatus(job: Pick<LarkAppCreationJob, 'status' | 'skippedScopes' | 'slashCommands'>): LarkAppSetupStatus {
  const publication = job.status === 'completed' ? 'published' : job.status === 'pending_review' ? 'pending_review' : 'unverified';
  const feature = (key: OptionalFeature): LarkAppFeatureStatus => {
    if (larkAppOptionalFeatures[key].scopes.some(scope => job.skippedScopes?.includes(scope))) return 'unavailable';
    if (!job.skippedScopes) return 'unverified';
    return publication === 'published' ? 'configured' : publication;
  };
  return {
    publication,
    messageReception: 'unverified',
    features: { pin: feature('pin'), urgent: feature('urgent'), taskChannel: feature('taskChannel') },
    slashCommands: job.slashCommands ?? (job.skippedScopes?.some(scope => ['application:app_slash_command:read', 'application:app_slash_command:write'].includes(scope))
      ? 'skipped_scope' : publication === 'pending_review' ? 'pending_review' : 'unverified'),
  };
}

export const larkAppFeatureStatusLabels: Record<LarkAppFeatureStatus, string> = {
  configured: '权限已配置', unavailable: '不可用（租户权限目录缺项）', pending_review: '待审核', unverified: '未核实',
};

export interface LarkAppCreationJob {
  id: string;
  name: string;
  status: 'preparing' | 'waiting_for_scan' | 'creating' | 'configuring' | 'completed' | 'pending_review' | 'failed' | 'cancelled';
  appId?: string;
  /** 本次创建流程已经创建并尝试提交的版本；提交后回读失败时供人工核对。 */
  versionId?: string;
  publishAttempted?: boolean;
  botSaved?: boolean;
  qrDataUrl?: string;
  scanConfirmed?: boolean;
  accountName?: string;
  tenantName?: string;
  error?: string;
  slashCommands?: 'configured' | 'skipped_scope' | 'skipped_credentials' | 'failed';
  /** 本次配置跳过的权限。空数组表示有核对记录，字段缺失表示未知。 */
  skippedScopes?: string[];
  setup?: LarkAppSetupStatus;
  createdAt: string;
  updatedAt: string;
  retryable: boolean;
}
