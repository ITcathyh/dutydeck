import type { ControlCenterSection } from '../settings/ControlCenterModal';
import { instancePagePath, stripInstancePath } from './instance';

/**
 * URL ↔ 界面状态的单一映射。
 *
 * ## 为什么浮层要进 URL
 *
 * 重构前 9 个浮层全无 URL 表示：设置页分享不出去、浏览器后退键关不掉弹层（会直接
 * 跳走或退出站点）、刷新即丢失。「设置与接入」和「飞书 Bot 绑定向导」是最需要
 * 被分享的两个界面——同事问「在哪配飞书」时应该能甩一条链接过去，而不是口述
 * 四步点击路径。
 *
 * ## 什么不进 URL（刻意的）
 *
 * - **归档确认框**：深链打开等于让一条链接直接对别人的任务弹出不可逆操作的确认。
 *   危险操作的确认必须由本次会话里的明确动作触发。
 * - **命令面板 / 快捷键帮助**：瞬态，按一下就开、按 Escape 就关，进 URL 只会污染
 *   历史记录。
 * - **创建任务表单**：URL 恢复不了填了一半的表单，深链过去只是个空表单；而且
 *   「没有 Agent 时改道设置页」的逻辑与 URL 驱动叠加会产生打开即跳转的怪行为。
 *
 * ## 历史记录语义
 *
 * 打开浮层 pushState 一条带 `overlay: true` 标记的 entry，于是后退键关闭浮层。
 * 关闭时若当前 entry 是这样 push 出来的，走 `history.back()` 而不是再 push 一条
 * ——否则后退会把刚关掉的浮层重新打开。直接深链进来的（history.state 无标记）
 * 则用 replaceState 抹掉 query，因为此时 back() 会离开站点。
 */

export type PrimaryNav = 'home' | 'tasks' | 'inbox' | 'automation' | 'bots' | 'groups' | 'more';

export type AppRoute = { kind: 'overview' } | { kind: 'session'; sessionId: string } | { kind: 'not-found' };

export type LarkSetupTarget = 'new' | { appId: string };

export type OverlayRoute =
  | { kind: 'settings'; section: ControlCenterSection; field?: string }
  | { kind: 'lark-setup'; target?: LarkSetupTarget; field?: string }
  | { kind: 'groups' }
  | { kind: 'automation' }
  | { kind: 'usage'; view?: 'cost' | 'insight' }
  | { kind: 'insight'; compare?: string }
  | { kind: 'workspace' }
  | { kind: 'trace' };

export type AppLocation = {
  route: AppRoute;
  nav?: PrimaryNav;
  appId?: string;
  chatId?: string;
  botField?: string;
  overlay?: OverlayRoute;
};

/** history.state 上的标记：这条 entry 是浮层 push 出来的，关闭时可以安全 back()。 */
export const OVERLAY_HISTORY_MARK = 'dutydeckOverlay';

const controlCenterSections: readonly ControlCenterSection[] = ['agents', 'lark', 'groups', 'automation', 'plugins', 'nodes', 'experimental'];

const isControlCenterSection = (value: string | null): value is ControlCenterSection =>
  value !== null && (controlCenterSections as readonly string[]).includes(value);

export const routeFromPath = (fullPath: string): AppRoute => {
  const pathname = stripInstancePath(fullPath);
  if (pathname === '/') return { kind: 'overview' };
  const match = pathname.match(/^\/sessions\/([^/]+)$/);
  if (!match?.[1]) return { kind: 'not-found' };
  try { return { kind: 'session', sessionId: decodeURIComponent(match[1]) }; }
  catch { return { kind: 'session', sessionId: match[1] }; }
};

const overlayFromSearch = (search: string, isSessionRoute: boolean): OverlayRoute | undefined => {
  const params = new URLSearchParams(search);
  const panel = params.get('panel');
  const rawField = params.get('field') ?? '';
  const staticField = /^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/.test(rawField);
  // Model anchors encode the complete Agent ID; custom IDs are not limited to static Bot field names.
  const modelField = panel === 'settings' && /^model-(?:[A-Za-z0-9_.!~*'()-]|%[0-9A-Fa-f]{2})+-(?:model|baseUrl|authMode|apiKey)$/.test(rawField);
  const field = staticField || modelField ? rawField : undefined;
  if (!panel) return undefined;
  switch (panel) {
    case 'settings': {
      // section 缺失或写错时回落到 agents，而不是把整个 panel 判为无效：
      // 用户手改 URL 打错一个词，应该看到设置页，不是看到什么都没发生。
      const section = params.get('section');
      return { kind: 'settings', section: isControlCenterSection(section) ? section : 'agents', ...(field ? { field } : {}) };
    }
    case 'lark-setup': return { kind: 'lark-setup', ...(field ? { field } : {}), ...(params.get('mode') === 'new' ? { target: 'new' as const } : params.get('targetAppId') ? { target: { appId: params.get('targetAppId')! } } : {}) };
    case 'groups': return { kind: 'groups' };
    case 'automation': return { kind: 'automation' };
    case 'usage': return { kind: 'usage', ...(params.get('view') === 'insight' ? { view: 'insight' as const } : {}) };
    case 'workspace': return isSessionRoute ? { kind: 'workspace' } : undefined;
    case 'trace': return isSessionRoute ? { kind: 'trace' } : undefined;
    // insight 只在会话详情上有意义；非会话路由（如任务中心深链）不打开。
    case 'insight': return isSessionRoute ? { kind: 'insight', ...(params.get('compare') ? { compare: params.get('compare')! } : {}) } : undefined;
    default: return undefined;
  }
};

export const parseAppLocation = (pathname: string, search: string): AppLocation => {
  const route = routeFromPath(pathname);
  // 页面本身不存在时不解析浮层：在 not-found 上叠一个设置弹层，用户关掉后
  // 落到的还是死页面，那比不开更让人困惑。
  if (route.kind === 'not-found') return { route };
  const params = new URLSearchParams(search);
  const navParam = params.get('nav');
  const nav: PrimaryNav | undefined = (['home', 'tasks', 'inbox', 'automation', 'bots', 'groups', 'more'].includes(navParam ?? '')) ? navParam as PrimaryNav : undefined;
  const appId = params.get('appId') || undefined;
  const chatId = params.get('chatId') || undefined;
  return {
    route,
    ...(nav ? { nav } : {}),
    ...(appId ? { appId } : {}),
    ...(chatId ? { chatId } : {}),
    ...(nav === 'bots' && /^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/.test(params.get('botField') ?? '') ? { botField: params.get('botField')! } : {}),
    overlay: overlayFromSearch(search, route.kind === 'session')
  };
};

const routePath = (route: AppRoute): string =>
  instancePagePath(route.kind === 'session' ? `/sessions/${encodeURIComponent(route.sessionId)}` : '/');

export const sessionPath = (id?: string) => instancePagePath(id ? `/sessions/${encodeURIComponent(id)}` : '/');

/**
 * 飞书卡片「查看详情」打开的只读分享页：`/share/<会话 ID>#<分享 token>`。
 * 它不是工作台里的一个路由，而是另一个入口：没有侧栏、任务列表和设置，也链不回工作台。
 * token 在 # 片段里，不随页面请求发给服务端。
 */
export const sharedSessionFromLocation = (pathname: string, hash: string): { sessionId: string; token: string } | undefined => {
  const match = stripInstancePath(pathname).match(/^\/share\/([^/]+)$/);
  if (!match?.[1]) return undefined;
  // 片段缺失或被截断时 token 为空串：仍然是分享页，只是读不到内容，不会落到工作台的登录页。
  const token = hash.replace(/^#/, '');
  let sessionId = match[1];
  try { sessionId = decodeURIComponent(sessionId); } catch { /* 保留原样，服务端会按不存在处理 */ }
  return { sessionId, token: /^[A-Za-z0-9_-]+$/.test(token) ? token : '' };
};

/**
 * 「查看改动」页：`/diff/<会话 ID>/<任务 ID>`。飞书结果卡的链接在 # 片段里带只授权这一轮的 token，
 * 这时和分享页一样不经过登录；没有片段时是工作台里点进来的，按登录用户打开。
 */
export const turnDiffFromLocation = (pathname: string, hash: string): { sessionId: string; taskId: string; token?: string } | undefined => {
  const match = stripInstancePath(pathname).match(/^\/diff\/([^/]+)\/([^/]+)$/);
  if (!match?.[1] || !match[2]) return undefined;
  const decode = (value: string) => { try { return decodeURIComponent(value); } catch { return value; } };
  const token = hash.replace(/^#/, '');
  return { sessionId: decode(match[1]), taskId: decode(match[2]), ...(token ? { token: /^[0-9a-z]+\.[A-Za-z0-9_-]+$/.test(token) ? token : '' } : {}) };
};

export const turnDiffPath = (sessionId: string, taskId: string) => instancePagePath(`/diff/${encodeURIComponent(sessionId)}/${encodeURIComponent(taskId)}`);

/** 反向序列化。route 为 not-found 时无法还原原始路径，调用方不应对它做导航。 */
export const appLocationPath = ({ route, nav, appId, chatId, botField, overlay }: AppLocation): string => {
  const base = routePath(route);
  const params = new URLSearchParams();
  if (nav && (nav !== (route.kind === 'session' ? 'tasks' : 'home') || appId || chatId)) {
    params.set('nav', nav);
    if (appId) params.set('appId', appId);
    if (chatId) params.set('chatId', chatId);
    if (nav === 'bots' && botField) params.set('botField', botField);

  }
  if (overlay) {
    params.set('panel', overlay.kind);
    if ((overlay.kind === 'settings' || overlay.kind === 'lark-setup') && overlay.field) params.set('field', overlay.field);
    if (overlay.kind === 'settings') params.set('section', overlay.section);
    if (overlay.kind === 'lark-setup' && overlay.target) {
      if (overlay.target === 'new') params.set('mode', 'new');
      else params.set('targetAppId', overlay.target.appId);
    }
    if (overlay.kind === 'usage' && overlay.view === 'insight') params.set('view', 'insight');
    if (overlay.kind === 'insight' && overlay.compare) params.set('compare', overlay.compare);
  }
  const query = params.toString();
  return query ? `${base}?${query}` : base;
};

/** 单次执行地址同时保存计划、来源任务和运行标识，刷新不会落到最新聊天。 */
export const automationRunPath = (sessionId: string, scheduleId: string, occurrenceId: string) =>
  instancePagePath('/?'+new URLSearchParams({ nav: 'automation', automationSession: sessionId, schedule: scheduleId, run: occurrenceId }));
