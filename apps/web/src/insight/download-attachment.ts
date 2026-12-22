

/** 触发浏览器 attachment 下载；报告内容已由服务端脱敏并固定到快照。 */
export function downloadAttachment(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    // 让点击事件先派发再回收对象 URL。
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}
