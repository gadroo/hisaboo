// Tiny DOM builder. Values only ever become text nodes or an allow-listed attribute, never markup,
// so names, notes, OCR text and imported cells cannot inject HTML. There is no innerHTML in this app.
export function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'value') node.value = value;
    else if (key === 'checked') node.checked = Boolean(value);
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else if (/^(id|type|for|name|placeholder|inputmode|min|max|step|maxlength|rows|colspan|role|title|accept|autocomplete|lang|hidden|disabled|readonly|multiple|selected|open|aria-[a-z]+|data-[a-z-]+)$/.test(key)) node.setAttribute(key, value === true ? '' : String(value));
    else throw new Error(`Unsupported attribute: ${key}`);
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}
export const clear = node => { node.replaceChildren(); return node; };
