import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { installationOwnerTaskActor, type Session, type StoredLarkConfig, type ToolRiskPolicy } from '@dutydeck/shared';
import { testRegexWithTimeout } from '@dutydeck/shared/execution';
import { matchesToolName, matchOperationRules } from '@dutydeck/shared/role-boundary';
import type { EffectiveBoundary } from '../../policy/role-boundary.js';
import type { LarkCardService, LarkWriteGuard } from '../api/client.js';
import { imageContent } from '../api/image-format.js';
import type { LarkResultImages } from '../api/types.js';
import { larkResultLocalImages } from '../cards/layout.js';
import type { LarkGroupManager } from '../groups/management.js';
import type { LarkQueries } from '../listener/runtime.js';
import { artifactImageLimit, readArtifact } from './artifact-delivery.js';
import type { LarkResultImageUpload } from './result-delivery.js';

/**
 * 每张结果卡的图片上限。8 张在手机上已经要滑好几屏；单张 10 MiB 是飞书上传接口的上限；合计 20 MiB 配 15 秒总时限，
 * 约需 11 Mbps 上行。超时按没显示处理，正文照常发出。
 */
export const resultImageLimits = { count: 8, totalBytes: 20 * 1024 * 1024, timeoutMs: 15_000 };

/** Agent 直接返回的图片：data 是 base64；只有引用、没有字节的传空对象，计入没显示。 */
export interface AgentResultImage { data?: string }

interface Dependencies {
  runtime: Pick<LarkQueries, 'getSession' | 'getAcceptedTask'>;
  /** 会话受到的职责边界；没有边界时返回 undefined。 */
  boundaryOf(session: Session): Promise<EffectiveBoundary | undefined>;
  /** 受理时没记下高危规则的任务（定时、CI 续作、网页发起）按执行人现算，与执行时的拦截同一口径。 */
  groups: Pick<LarkGroupManager, 'riskPolicy'>;
  /** 定时计划单独开的会话：返回原话题的会话和计划的执行人，规则按原话题所在的群算。 */
  scheduleSource(sessionId: string): Promise<{ sessionId: string; actorId?: string } | undefined>;
  privatePaths: readonly string[];
  log: { warn(...args: any[]): void };
  limits?: typeof resultImageLimits;
}

const sendFileTool = 'dutydeck:group.send-file';
const sendFileCommand = 'dutydeck agent group send-file image.png --image';

export class LarkResultImageUploads {
  constructor(private readonly deps: Dependencies) {}

  /**
   * 结果卡自动带图等于替 Agent 执行一次 `group send-file --image`，所以只在那条命令不用人工审批时才做：
   * ask、approve-reads 下它每次都要审批（见 agent-command-approval.ts），只有完全信任放行；
   * 高危规则、权限档案和按类别确认的规则也按同一条命令判断，判断不了就不传。
   */
  async permitted(config: Pick<StoredLarkConfig, 'resultCardImages'>, session: Session, permissionMode: string | undefined,
    resolveRisk: () => Promise<ToolRiskPolicy | undefined> | ToolRiskPolicy | undefined): Promise<boolean> {
    if (config.resultCardImages !== true || !session.cwd || permissionMode !== 'full-trust' || (session.permissionMode ?? permissionMode) !== 'full-trust') return false;
    try {
      const riskPolicy = await resolveRisk();
      if (riskPolicy?.enabled && !riskPolicy.authorized && await testRegexWithTimeout(riskPolicy.pattern, sendFileCommand)) return false;
      const boundary = await this.deps.boundaryOf(session);
      return !boundary || boundary.profiles.every(profile => profile.namedTools.some(pattern => matchesToolName(pattern, sendFileTool)))
        && !matchOperationRules(boundary.rules, { kind: 'command', name: 'Bash', text: sendFileCommand }).length
        && !matchOperationRules(boundary.rules, { kind: 'tool', name: sendFileTool, text: '' }).length;
    } catch (error) {
      this.deps.log.warn({ error, sessionId: session.id }, '无法确认发图是否需要审批，结果卡不自动上传图片');
      return false;
    }
  }

  /** 按任务受理时冻结的权限判断；不能自动上传时返回 undefined，结果卡保持文字。 */
  async forTask(service: Partial<Pick<LarkCardService, 'uploadImage'>>, config: Pick<StoredLarkConfig, 'resultCardImages'>, sessionId: string | undefined, taskId: string | undefined,
    agentImages: readonly AgentResultImage[] = []): Promise<LarkResultImageUpload | undefined> {
    if (config.resultCardImages !== true || !sessionId || !taskId || !service.uploadImage) return;
    const session = await this.deps.runtime.getSession(sessionId);
    const accepted = this.deps.runtime.getAcceptedTask?.(taskId), input = accepted?.input, actor = accepted?.request?.actor;
    if (!session || input?.version !== 2) return;
    const actorId = actor?.kind === 'installation_owner' ? installationOwnerTaskActor : actor?.kind === 'channel' ? actor.id : undefined;
    if (!await this.permitted(config, session, input.executionOptions.permissionMode, async () => {
      if (input.executionContext.riskPolicy) return input.executionContext.riskPolicy;
      const scheduled = await this.deps.scheduleSource(session.id);
      return this.deps.groups.riskPolicy(scheduled?.sessionId ?? session.id, undefined, undefined, actorId ?? scheduled?.actorId);
    })) return;
    return (content, key) => {
      const targets = larkResultLocalImages(content);
      return targets.length || agentImages.length ? beforeSend => this.upload(service as Pick<LarkCardService, 'uploadImage'>, session, targets, agentImages, key, beforeSend) : undefined;
    };
  }

  private async upload(service: Pick<LarkCardService, 'uploadImage'>, session: Session, targets: string[], agentImages: readonly AgentResultImage[], key: string, beforeSend?: LarkWriteGuard): Promise<LarkResultImages> {
    await beforeSend?.();
    const limits = this.deps.limits ?? resultImageLimits;
    const deadline = Date.now() + limits.timeoutMs;
    const accepted = new Map<string, { data: Uint8Array; filename: string; uploaded?: string }>();
    let bytes = 0;
    /** 同一份内容只占一个名额、只传一次；放不下时返回 undefined。 */
    const accept = (source: Uint8Array, filename: string) => {
      const data = source.length <= artifactImageLimit ? imageContent(source) : undefined;
      if (!data) return;
      const digest = createHash('sha256').update(data).digest('hex');
      if (accepted.has(digest)) return digest;
      if (accepted.size >= limits.count || bytes + data.length > limits.totalBytes) return;
      accepted.set(digest, { data, filename });
      bytes += data.length;
      return digest;
    };
    const referenced = new Map<string, string | undefined>();
    for (const target of targets) {
      const file = accepted.size < limits.count && Date.now() < deadline ? await this.read(session, target) : undefined;
      referenced.set(target, file && accept(file.data, file.filename));
    }
    const returned = agentImages.map((image, index) => image.data ? accept(Buffer.from(image.data, 'base64'), `agent-image-${index + 1}`) : undefined);

    // 守卫拒绝（轮次失效、群已不许响应）要让整次投递停下，不能当成一张图没传上去。
    let denied: { error: unknown } | undefined;
    const guard = async () => {
      if (Date.now() >= deadline) throw new Error('结果图片上传超过时限');
      try { await beforeSend?.(); } catch (error) { denied = { error }; throw error; }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('结果图片上传超过时限')), Math.max(0, deadline - Date.now())); });
    await Promise.all([...accepted].map(async ([digest, item]) => {
      try {
        item.uploaded = await Promise.race([service.uploadImage({ data: item.data, filename: item.filename, idempotencyKey: `${key}_${digest.slice(0, 8)}`, beforeSend: guard }), expired]);
      } catch (error) { this.deps.log.warn({ error, sessionId: session.id, filename: item.filename }, '结果图片上传失败，卡片保持文字'); }
    })).finally(() => clearTimeout(timer));
    if (denied) throw denied.error;

    const keyOf = (digest: string | undefined) => digest === undefined ? undefined : accepted.get(digest)?.uploaded;
    const keys: Record<string, string> = {};
    let missing = 0;
    for (const [target, digest] of referenced) {
      const imageKey = keyOf(digest);
      if (imageKey) keys[target] = imageKey; else missing++;
    }
    const shown = new Set(Object.values(keys));
    const agent: string[] = [];
    for (const digest of returned) {
      const imageKey = keyOf(digest);
      if (!imageKey) missing++;
      else if (!shown.has(imageKey)) { shown.add(imageKey); agent.push(imageKey); }
    }
    return { keys, agent, missing };
  }

  private async read(session: Session, target: string) {
    // 别的协议（data: 等）不是工作目录里的文件。
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) && !/^file:\/\//i.test(target)) return;
    const candidates: string[] = [];
    try {
      candidates.push(/^file:/i.test(target) ? fileURLToPath(target) : target);
      if (target.includes('%') && !/^file:/i.test(target)) candidates.push(decodeURIComponent(target));
    } catch { /* 不是合法编码：只按原样找。 */ }
    for (const path of candidates) {
      try { return await readArtifact(session.cwd!, path, true, { sessionId: session.id, privatePaths: this.deps.privatePaths }); }
      catch (error) { this.deps.log.warn({ error, sessionId: session.id }, '结论引用的图片不能上传，卡片保持文字'); }
    }
    return;
  }
}
