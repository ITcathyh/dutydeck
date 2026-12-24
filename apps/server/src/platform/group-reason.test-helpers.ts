/** 假报错：带本机路径、会话编号和令牌样式的字符串，一条英文原文，一条中文包着原文。 */
const token = `sk-${'Fixture0'.repeat(4)}`;
export const rawFailure = `spawn /srv/private/app/run.sh ENOENT (ses_1a2b3c4d5e6f, ${token})`;
export const rawFailures = [rawFailure, `启动失败：打不开 /srv/private/app/run.sh，会话 ses_1a2b3c4d5e6f，凭证 ${token}`];

/** 假报错里有哪些内容出现在这段要发出去的东西里。 */
export const leakedRaw = (sent: unknown) => {
  const text = typeof sent === 'string' ? sent : JSON.stringify(sent);
  return ['/srv/private', 'run.sh', 'ENOENT', 'ses_1a2b3c4d5e6f', token].filter(item => text.includes(item));
};
