/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

/**
 * Runs inside the page, so it uses nothing from outside. Returns what keeps people from using the
 * page, in words. The numbers are those of WCAG 2.2, level AA.
 */
export function auditPage(): string[] {
  const found = new Set<string>();
  type Color = readonly [red: number, green: number, blue: number, alpha: number];

  const describe = (element: Element) => {
    const text = (element.textContent || element.getAttribute('name')) ?? '';
    const names = [...element.classList].map((name) => `.${name}`).join('');
    return `${element.localName}${names} "${text.trim().slice(0, 30)}"`;
  };
  const isShown = (element: Element) =>
    element.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  const all = (selector: string) => [...document.querySelectorAll(selector)].filter(isShown);
  const textOf = (ids: string | null) =>
    (ids ?? '')
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join('');

  const parse = (color: string): Color => {
    const [red = 0, green = 0, blue = 0, alpha = 1] = (color.match(/[\d.]+/g) ?? []).map(Number);
    if (!color.startsWith('rgb')) found.add(`a colour that this check cannot read: ${color}`);
    return [red, green, blue, alpha];
  };
  const over = (top: Color, below: Color): Color => {
    const mix = (index: 0 | 1 | 2) => top[index] * top[3] + below[index] * (1 - top[3]);
    return [mix(0), mix(1), mix(2), 1];
  };
  const paper: Color = matchMedia('(prefers-color-scheme: dark)').matches
    ? [18, 18, 18, 1]
    : [255, 255, 255, 1];
  const behind = (element: Element | null): Color => {
    if (element === null) return paper;
    const own = parse(getComputedStyle(element).backgroundColor);
    return own[3] === 1 ? own : over(own, behind(element.parentElement));
  };
  const light = ([red, green, blue]: Color) => {
    const [r = 0, g = 0, b = 0] = [red, green, blue].map((value) => {
      const part = value / 255;
      return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (color: string, below: Color) => {
    const [one, two] = [light(over(parse(color), below)), light(below)];
    return (Math.max(one, two) + 0.05) / (Math.min(one, two) + 0.05);
  };
  const isDisabled = (element: Element) => element.closest(':disabled') !== null;

  // The structure that a screen reader offers.
  if (document.title === '' || document.title === 'Relay') found.add('no title of its own');
  if (document.documentElement.lang === '') found.add('no language');
  if (all('main').length !== 1) found.add(`${all('main').length} main areas`);
  if (all('h1').length !== 1) found.add(`${all('h1').length} main headings`);
  let level = 0;
  for (const heading of all('main :is(h1, h2, h3, h4)')) {
    const next = Number(heading.localName.slice(1));
    if (next > level + 1) found.add(`heading level skipped before ${describe(heading)}`);
    level = next;
  }
  const ids = [...document.querySelectorAll('[id]')].map(({ id }) => id);
  for (const id of ids) {
    if (ids.indexOf(id) !== ids.lastIndexOf(id)) found.add(`two elements with the ID ${id}`);
  }
  for (const element of all('a, button, input, select, textarea, table, dialog, [role="region"]')) {
    const labels =
      element instanceof HTMLInputElement ||
      element instanceof HTMLSelectElement ||
      element instanceof HTMLTextAreaElement
        ? [...(element.labels ?? [])]
        : undefined;
    const isText = element.matches('a, button');
    const name =
      element.getAttribute('aria-label') ??
      (textOf(element.getAttribute('aria-labelledby')) ||
        (labels?.map(({ textContent }) => textContent).join('') ??
          (isText ? element.textContent : '')));
    if (name.trim() === '') found.add(`no name: ${describe(element)}`);
  }
  for (const element of document.querySelectorAll('[aria-describedby], [aria-labelledby]')) {
    for (const name of ['aria-describedby', 'aria-labelledby']) {
      const value = element.getAttribute(name);
      if (value !== null && textOf(value) === '') found.add(`${name} of ${describe(element)}`);
    }
  }

  // What can be seen.
  const words = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (words.nextNode()) {
    const element = words.currentNode.parentElement;
    if (!element || !words.currentNode.textContent?.trim()) continue;
    if (!isShown(element) || isDisabled(element) || element.closest('.only-read')) continue;
    if (element.closest('script, style, option')) continue;
    const ratio = contrast(getComputedStyle(element).color, behind(element));
    if (ratio < 4.5) found.add(`contrast ${ratio.toFixed(1)}: ${describe(element)}`);
  }
  for (const element of all('input, select, textarea, button:not(.link)')) {
    if (isDisabled(element)) continue;
    const style = getComputedStyle(element);
    const around = behind(element.parentElement);
    const native = element.matches('[type="checkbox"], [type="radio"]');
    if (!native && parseFloat(style.borderTopWidth) > 0) {
      const ratio = contrast(style.borderTopColor, around);
      if (ratio < 3) found.add(`contrast ${ratio.toFixed(1)} of the edge: ${element.localName}`);
    }
    if (element.matches('[placeholder]')) {
      const ratio = contrast(getComputedStyle(element, '::placeholder').color, behind(element));
      if (ratio < 4.5) found.add(`contrast ${ratio.toFixed(1)} of a placeholder`);
    }
  }

  // What can be reached and hit.
  for (const element of all('button, input, select, textarea, summary')) {
    // A label can be hit as well.
    const target = element.matches('[type="checkbox"], [type="radio"]')
      ? (element.closest('label') ?? element)
      : element;
    const { width, height } = target.getBoundingClientRect();
    if (element.matches('.link, .attempt-target')) continue; // In a text, or widened by CSS.
    if (width < 23.5 || height < 23.5) {
      found.add(`only ${Math.round(width)} by ${Math.round(height)}: ${describe(element)}`);
    }
  }
  for (const element of all('main *')) {
    const { overflowX, overflowY } = getComputedStyle(element);
    const wide = overflowX === 'auto' && element.scrollWidth > element.clientWidth + 1;
    const high = overflowY === 'auto' && element.scrollHeight > element.clientHeight + 1;
    if (
      (wide || high) &&
      element.localName !== 'textarea' &&
      (element as HTMLElement).tabIndex < 0
    ) {
      const inside = element.querySelector('a, button, input, select, textarea');
      // Chrome lets people scroll it with the keyboard by itself, but not every browser does.
      found.add(
        `scrolls, but not with the keyboard${inside ? ' alone' : ''}: ${describe(element)}`,
      );
    }
  }
  const { scrollWidth, clientWidth } = document.documentElement;
  if (scrollWidth > clientWidth) {
    const widest = all('body *').filter(
      (element) =>
        element.getBoundingClientRect().right > clientWidth + 1 && !element.closest('.scroll'),
    );
    const named = widest.slice(-2).map(describe).join(', ');
    found.add(`wider than the screen by ${scrollWidth - clientWidth}: ${named}`);
  }
  return [...found];
}
