type VersionedDraft = { baseRevision?: number };

/** 比较用户可编辑内容。baseRevision 属于保存时使用的版本元数据。 */
export function sameDraftContent<T extends VersionedDraft>(left: T, right: T): boolean {
  const strip = ({ baseRevision: _ignored, ...rest }: T) => rest;
  return JSON.stringify(strip(left)) === JSON.stringify(strip(right));
}

export function reconcileAfterSave<T extends VersionedDraft>(
  latest: T | undefined,
  submitted: T,
  savedRevision: number | undefined,
  clear: () => void,
  rebase: (draft: T) => void
) {
  if (!latest || sameDraftContent(latest, submitted)) {
    clear();
  } else {
    // 保留请求发出后的编辑，以保存返回的版本作为下次提交的基准。
    rebase({ ...latest, baseRevision: savedRevision ?? latest.baseRevision });
  }
}
