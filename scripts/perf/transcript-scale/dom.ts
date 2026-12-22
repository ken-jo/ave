import { createRequire } from "node:module";

const { JSDOM } = createRequire(import.meta.url)("jsdom");
export const { window } = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true, url: "https://fixture.invalid" });
for (const key of ["window", "document", "HTMLElement", "SVGElement", "Element", "Node", "NodeFilter", "CustomEvent",
  "MutationObserver", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage",
  "DocumentFragment", "HTMLInputElement", "HTMLTextAreaElement"]) {
  Object.defineProperty(globalThis, key, { value: window[key], configurable: true });
}
class Observer {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.assign(window, { ResizeObserver: Observer, IntersectionObserver: Observer,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
Object.assign(globalThis, { ResizeObserver: Observer, IntersectionObserver: Observer });
