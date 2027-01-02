/** Copies through a temporary text box and the browser's own copy command; false when that is refused too. */
function copyBySelection(text: string): boolean {
  const box = document.createElement('textarea');
  box.value = text;
  box.setAttribute('readonly', '');
  box.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
  document.body.appendChild(box);
  box.select();
  try { return document.execCommand('copy'); } catch { return false; } finally { box.remove(); }
}

/** navigator.clipboard only exists on https:// and localhost, and the dashboard is usually plain http:// on a home
 *  network, so fall back to the old selection copy. False = the browser refused both: show the text to copy by hand. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* try the next way */ }
  return copyBySelection(text);
}
