export type TraceToolKind = 'command' | 'read' | 'edit' | 'search' | 'web' | 'git' | 'test' | 'data' | 'agent' | 'tool';

export const toolIcon = (kind: TraceToolKind) => ({
  command: 'command_outlined',
  read: 'file-link-text_outlined',
  edit: 'edit_outlined',
  search: 'search_outlined',
  web: 'web-card_outlined',
  git: 'code_outlined',
  test: 'doc-checklist_outlined',
  data: 'data-sheet_outlined',
  agent: 'robot_outlined',
  tool: 'setting_outlined'
}[kind]);

export const toolKindLabel: Record<TraceToolKind, string> = {
  command: '命令', read: '读文件', edit: '改文件', search: '搜索', web: '网页',
  git: 'Git', test: '测试', data: '数据', agent: '协作', tool: '工具'
};
