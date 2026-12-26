import { useEffect, useLayoutEffect, useRef, useState } from 'react';

export type ScrollMetrics = Pick<HTMLElement, 'scrollHeight' | 'scrollTop' | 'clientHeight'>;

export const isNearScrollBottom = (metrics: ScrollMetrics, threshold = 64) =>
  metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <= threshold;

export function useTimelineAutoScroll(scopeKey: string | undefined, contentVersion: unknown, activityVersion: unknown, options: { initialFollowing?: boolean; enabled?: boolean } = {}) {
  const { initialFollowing = true, enabled = true } = options;
  const containerRef = useRef<HTMLDivElement>(null);
  const programmedScrollTop = useRef<number | undefined>(undefined);
  const followingRef = useRef(initialFollowing);
  const [isFollowing, setIsFollowing] = useState(initialFollowing);

  const updateFollowing = (next: boolean) => {
    if (followingRef.current === next) return;
    followingRef.current = next;
    setIsFollowing(next);
  };

  const moveToBottom = (container: HTMLElement) => {
    const previous = container.scrollTop;
    container.scrollTop = container.scrollHeight;
    // Content can grow again before the browser delivers this scroll event.
    if (container.scrollTop !== previous) programmedScrollTop.current = container.scrollTop;
  };

  const followContentResize = () => {
    const container = containerRef.current;
    if (container && enabled && followingRef.current) moveToBottom(container);
  };

  useLayoutEffect(() => {
    programmedScrollTop.current = undefined;
    followingRef.current = initialFollowing;
    setIsFollowing(initialFollowing);
    const frame = requestAnimationFrame(followContentResize);
    return () => cancelAnimationFrame(frame);
  }, [scopeKey]);

  useEffect(() => {
    if (!enabled || !followingRef.current) return;
    const frame = requestAnimationFrame(followContentResize);
    return () => cancelAnimationFrame(frame);
  }, [contentVersion, activityVersion, enabled]);

  useEffect(() => {
    const container = containerRef.current;
    if (!enabled || !container || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(followContentResize);
    observer.observe(container);
    return () => observer.disconnect();
  }, [enabled, scopeKey]);

  const onScroll = () => {
    const container = containerRef.current;
    if (container && enabled) updateFollowing(isNearScrollBottom(container));
  };

  const scrollToBottom = () => {
    const container = containerRef.current;
    updateFollowing(true);
    if (container) moveToBottom(container);
  };

  return { containerRef, programmedScrollTop, isFollowing, onScroll, scrollToBottom, followContentResize, stopFollowing: () => updateFollowing(false) };
}
