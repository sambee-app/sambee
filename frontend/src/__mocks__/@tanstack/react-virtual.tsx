/**
 * Auto-discovered mock for @tanstack/react-virtual
 * Vitest automatically uses this when vi.mock('@tanstack/react-virtual') is called
 */

import { useLayoutEffect, useRef, useState } from "react";
import { vi } from "vitest";

type MockScrollInstance = { scrollElement: HTMLElement | null };
type ObserveOffset = (offset: number, isScrolling: boolean) => void;

export function observeElementOffset({ scrollElement }: MockScrollInstance, report: ObserveOffset) {
  if (!scrollElement) return;
  const onScroll = () => report(scrollElement.scrollTop, true);
  scrollElement.addEventListener("scroll", onScroll);
  return () => scrollElement.removeEventListener("scroll", onScroll);
}

export function elementScroll(offset: number, { adjustments = 0 }: { adjustments?: number }, { scrollElement }: MockScrollInstance) {
  if (scrollElement) scrollElement.scrollTop = offset + adjustments;
}

type MockVirtualizerOptions = {
  count: number;
  estimateSize: () => number;
  getScrollElement: () => HTMLElement | null;
  overscan?: number;
  enabled?: boolean;
  observeElementOffset?: typeof observeElementOffset;
  scrollToFn?: typeof elementScroll;
};

/**
 * Mock for useVirtualizer hook - simulates virtualization without actual DOM measurements
 * This renders all items for testing purposes while maintaining the API shape
 *
 * In production, TanStack Virtual only renders visible items plus overscan.
 * For tests, we render all items to simplify assertions.
 */
export const useVirtualizer = (options: MockVirtualizerOptions) => {
  const [instance] = useState(() => {
    const scrollToOffset = (offset: number) => {
      (mock.options.scrollToFn ?? elementScroll)(offset, {}, mock);
    };
    const mock = {
      options,
      scrollElement: null as HTMLElement | null,
      scrollOffset: null as number | null,
      cancelScroll: vi.fn(),
      getVirtualItems: () => {
        const size = mock.options.estimateSize();
        return Array.from({ length: mock.options.count }, (_, index) => ({
          index,
          key: index,
          start: index * size,
          size,
          end: (index + 1) * size,
          lane: 0,
        }));
      },
      getTotalSize: () => mock.options.count * mock.options.estimateSize(),
      scrollToIndex: vi.fn((index: number) => scrollToOffset(index * mock.options.estimateSize())),
      scrollToOffset: vi.fn(scrollToOffset),
      measureElement: vi.fn(),
      measure: vi.fn(),
    };
    return mock;
  });
  instance.options = options;
  const cleanupRef = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    const element = options.enabled === false ? null : options.getScrollElement();
    if (instance.scrollElement === element) return;
    cleanupRef.current?.();
    instance.scrollElement = element;
    instance.scrollOffset = element?.scrollTop ?? null;
    cleanupRef.current = (options.observeElementOffset ?? observeElementOffset)(instance, (offset) => {
      instance.scrollOffset = offset;
    });
  });
  useLayoutEffect(
    () => () => {
      cleanupRef.current?.();
      instance.scrollElement = null;
    },
    [instance]
  );
  return instance;
};
