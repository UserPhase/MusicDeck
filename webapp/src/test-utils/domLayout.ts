// Use role, label, or text queries for controls and content. These helpers are
// for tests that assert DOM layout itself, such as virtual scrollers, portal
// placement, decorative markers, and sibling order.
export function queryLayoutElement<E extends Element = Element>(root: ParentNode, selector: string) {
  return root.querySelector<E>(selector);
}

export function queryLayoutElements(root: ParentNode, selector: string) {
  return Array.from(root.querySelectorAll(selector));
}

export function closestLayoutElement(element: Element, selector: string) {
  return element.closest(selector);
}

export function directLayoutChildren(element: ParentNode) {
  return Array.from(element.children);
}

export function layoutParent(element: Node) {
  return element.parentElement;
}

export function adjacentLayoutElement(element: Element, direction: "previous" | "next") {
  return direction === "previous" ? element.previousElementSibling : element.nextElementSibling;
}
