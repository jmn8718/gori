// The only way views build DOM. Strings become text nodes, so server data can never be parsed as HTML.
const FORBIDDEN = new Set(['innerHTML', 'outerHTML', 'srcdoc']);
const SVG = 'http://www.w3.org/2000/svg';

export function h(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props ?? {})) {
    if (FORBIDDEN.has(name))
      throw new TypeError(`h(): "${name}" is not allowed`);
    if (/^on/i.test(name)) {
      if (typeof value !== 'function')
        throw new TypeError(`h(): "${name}" must be a function`);
      element.addEventListener(name.slice(2).toLowerCase(), value);
    } else if (name === 'class') element.className = value;
    else if (name === 'dataset') Object.assign(element.dataset, value);
    else if (value === true) element.setAttribute(name, '');
    else if (value !== false && value !== null && value !== undefined)
      element.setAttribute(name, String(value));
  }
  const append = (child) => {
    if (Array.isArray(child)) child.forEach(append);
    else if (typeof child?.nodeType === 'number') element.append(child);
    else if (child !== null && child !== undefined && child !== false)
      element.append(document.createTextNode(String(child)));
  };
  children.forEach(append);
  return element;
}

export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

// A design-system icon from the vendored sprite: decorative unless a label is given.
export function icon(name, label) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('class', 'ds-icon');
  if (label) {
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', label);
  } else svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG, 'use');
  use.setAttribute('href', `vendor/sprite.svg#${name}`);
  svg.append(use);
  return svg;
}
