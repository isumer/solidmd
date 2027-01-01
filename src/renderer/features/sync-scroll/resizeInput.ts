const UP_KEYS = ["ArrowUp", "PageUp", "Home"];
const DOWN_KEYS = ["ArrowDown", "PageDown", "End"];

// Zero permits either direction for a native scrollbar gesture.
export function resizeScrollDirection(
  event: Event,
  element: HTMLElement,
  preview: boolean,
): number | null {
  if (event instanceof WheelEvent) {
    return event.ctrlKey || event.deltaY === 0 ? null : Math.sign(event.deltaY);
  }
  if (event instanceof KeyboardEvent) {
    if (event.altKey || event.defaultPrevented) return null;
    if (UP_KEYS.includes(event.key)) return -1;
    if (DOWN_KEYS.includes(event.key)) return 1;
    if (preview && event.key === " " &&
      !(event.target instanceof Element && event.target.closest("a,button,input,select,textarea"))) {
      return event.shiftKey ? -1 : 1;
    }
    return null;
  }
  if (!(event instanceof MouseEvent) ||
    (event.type === "pointermove" ? event.buttons !== 1 : event.button !== 0) ||
    element.offsetWidth - element.clientWidth <= 2) return null;
  const x = event.clientX - element.getBoundingClientRect().left;
  const onScrollbar = x >= 0 && x < element.offsetWidth &&
    (x < element.clientLeft || x >= element.clientLeft + element.clientWidth);
  return onScrollbar ? 0 : null;
}
