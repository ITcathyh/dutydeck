import { createContext, useCallback, useContext, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { KeyRound, LogOut, RefreshCw } from 'lucide-react';
import { api, ApiError, UNAUTHORIZED_EVENT, type BrowserAuthState } from '../api';
import { Banner, Button, Card, Field, IconButton, Input, Spinner } from '../ui/primitives';

const RemoteAccessContext = createContext<{ logout(): void; busy: boolean } | undefined>(undefined);

export function AuthGate({ children }: { children: ReactNode }) {
  const [auth, setAuth] = useState<BrowserAuthState>();
  const [token, setToken] = useState('');
  const [error, setError] = useState<string>();
  const [checking, setChecking] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const check = useCallback(async () => {
    setChecking(true); setError(undefined);
    try { setAuth(await api.authStatus()); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setChecking(false); }
  }, []);

  useEffect(() => { void check(); }, [check]);
  useEffect(() => {
    // 回到登录页时保留「用密码登录」这一点，不然会退回令牌输入框。
    const unauthorized = () => { setAuth(current => ({ authenticated: false, required: true, ...(current?.password ? { password: true } : {}) })); setToken(''); };
    window.addEventListener(UNAUTHORIZED_EVENT, unauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, unauthorized);
  }, []);

  const login = async (event: FormEvent) => {
    event.preventDefault();
    if (!token.trim()) return;
    setSubmitting(true); setError(undefined);
    // 密码原样提交（可以含空格）；令牌去掉首尾空白。
    try { setAuth(await (auth?.password ? api.passwordLogin(token) : api.login(token.trim()))); setToken(''); }
    catch (cause) { setError(cause instanceof ApiError && cause.status === 429 ? cause.message : auth?.password ? '访问密码不正确。' : '访问令牌不正确或已轮换，请重新获取后再试。'); }
    finally { setSubmitting(false); }
  };

  const logout = async () => {
    setSubmitting(true); setError(undefined);
    try { setAuth(await api.logout()); setToken(''); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setSubmitting(false); }
  };

  // Spinner 带 label 时自带 role=status + aria-live=polite，加载文案因此进得了可访问树；
  // 原来那行「正在连接 Dutydeck…」只是视觉文本，读屏用户听不到页面正在做什么。
  if (checking && !auth) return <main className="grid min-h-[100dvh] place-items-center bg-canvas"><Spinner size="sm" label="正在连接 Dutydeck…"/></main>;

  /*
    这一屏刻意没有 Hero、英文 slogan 与背景网格（docs/interaction-design-2026-08-30.md §5.1）：
    登录页只需回答「这是哪台机器、令牌从哪来、怎么填」。原先那层 workbench-grid 装饰还是个
    在 index.css / tokens.css 里根本没有定义的死类名，什么都不渲染。

    卡片走 Card 原语的「无边框 + shadow」（契约 §4 默认无线）：它是浮在 canvas 上的唯一内容块，
    表面色差与投影已经把层次说清楚，再加一圈线是重复表达。Card 的 as 只接受块级容器，
    所以 <form> 套在里面而不是让 Card 变成 form——原语签名 Phase 0 已冻结，不为一个调用点改它。
  */
  if (!auth?.authenticated) return <main className="grid min-h-[100dvh] place-items-center bg-canvas p-5">
    <Card as="section" padding="lg" className="w-full max-w-sm">
      <form onSubmit={login}>
        {/* 40px 方块，圆角按契约 §3「半径 ≈ 高度 / 3.5」取档：40 / 3.5 ≈ 11 → rounded-md（10px）。 */}
        <div className="grid h-10 w-10 place-items-center rounded-md bg-action text-body font-semibold text-on-action">D</div>
        <h1 className="mt-5 text-heading font-semibold tracking-tight text-primary">连接到这台 Dutydeck</h1>
        {auth?.password
          ? <p className="mt-2 text-body text-secondary">输入这台 Dutydeck 的访问密码。忘记了可以在服务器上用 <code className="rounded-sm bg-muted px-1 py-0.5 text-caption">dutydeck auth password set</code> 重设。</p>
          : <p className="mt-2 text-body text-secondary">输入 <code className="rounded-sm bg-muted px-1 py-0.5 text-caption">dutydeck auth token</code> 显示的访问令牌。登录后凭据保存在 HttpOnly Cookie 中，不会出现在 URL。</p>}
        {/*
          Field 把 label 与控件用 id 绑起来（点标签能聚焦输入框），比原先手写的
          <span> + aria-label 少一份要同步的文案副本。原来贴在框里的钥匙图标随之舍弃：
          Field 没有「图标嵌在输入框内」的槽位，而那个图标纯装饰，旁边就是「访问令牌」四个字。
        */}
        <div className="mt-5">
          <Field label={auth?.password ? '访问密码' : '访问令牌'}>
            <Input required autoFocus type="password" autoComplete="current-password" value={token} onChange={event => setToken(event.target.value)}/>
          </Field>
        </div>
        {error && <div className="mt-3"><Banner tone="danger">{error}</Banner></div>}
        <div className="mt-5"><Button type="submit" variant="primary" fullWidth loading={submitting} disabled={!(auth?.password ? token : token.trim())} icon={<KeyRound size={14}/>} className="min-h-10">连接工作台</Button></div>
        {!auth && <div className="mt-3"><Button variant="ghost" fullWidth onClick={() => void check()} icon={<RefreshCw size={12}/>} className="min-h-10">重新检查连接</Button></div>}
      </form>
    </Card>
  </main>;

  /*
    退出入口在侧栏底部（RemoteAccessLogout），这里只通过 context 交出登出动作；原先钉在
    视口右下角的悬浮按钮会盖住输入框的发送键。错误浮条仍钉在右下角，取 z-sticky
    （100，契约 §7）——z-toast 是 Toast 专用档，占用它会让真正的 Toast 压不住它。
  */
  return <RemoteAccessContext.Provider value={auth.required ? { logout: () => void logout(), busy: submitting } : undefined}>{children}
    {error && <div className="fixed bottom-3 right-3 z-sticky max-w-xs rounded-md shadow-panel"><Banner tone="danger">{error}</Banner></div>}
  </RemoteAccessContext.Provider>;
}

/** 远程访问时侧栏底部的退出入口；本机免登录时不渲染。 */
export function RemoteAccessLogout() {
  const remote = useContext(RemoteAccessContext);
  return remote ? <IconButton label="退出远程访问" disabled={remote.busy} onClick={remote.logout}><LogOut size={16}/></IconButton> : null;
}
