export const announcerId = 'announcer';

/**
 * Tells a screen reader something that others see. The place for it is always on the page, because
 * text that arrives together with its own element is often not read out.
 */
export function say(text: string): void {
  const place = document.getElementById(announcerId);
  // The same words again would be read out again.
  if (place !== null && place.textContent !== text) place.textContent = text;
}
