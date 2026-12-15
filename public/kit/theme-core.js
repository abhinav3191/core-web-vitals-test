/* Theme core, trimmed from Eclipse UI: only the theme change + circle reveal.
   Load in <head> (not deferred) so the saved theme is applied before first paint. */
(() => {
  'use strict';
  if (window.EclipseUI) return;
  const root = document.documentElement;
  const key = 'ec.theme';
  let serial = 0;
  let current = root.dataset.ecTheme || 'dark';
  try { current = localStorage.getItem(key) || current; } catch {}
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let transition, fadeTimer;
  const motion = new WeakMap();
  function animate(element, frames, options = {}) {
    motion.get(element)?.cancel();
    if (reduced.matches || !element.animate) return;
    const effect = element.animate(frames, {
      duration: 300, easing: 'cubic-bezier(.2,.72,.24,1)', ...options
    });
    motion.set(element, effect);
    return effect;
  }
  function enter(element, index = 0) {
    if (reduced.matches) return;
    const delay = Math.min(index,5)*32;
    animate(element, [{opacity:0, translate:'0 10px'}, {opacity:1, translate:'0 0'}],
      {duration:340, delay, fill:'backwards'});
    element.querySelectorAll('.ec-progress').forEach(bar => {
      animate(bar, [{clipPath:'inset(0 100% 0 0 round 1rem)'},{clipPath:'inset(0 0 0 0 round 1rem)'}],
        {duration:680, delay, fill:'backwards'});
    });
  }
  function setTheme(theme, save = true, trigger) {
    if (!['light', 'dark'].includes(theme)) return;
    const changed = current !== theme;
    current = theme;
    if (save) {
      try { localStorage.setItem(key, theme); } catch {}
    }
    function commit() {
      if (current !== theme) return;
      root.dataset.ecTheme = theme;
      const meta = document.querySelector('meta[name=theme-color]');
      if (meta) meta.content = getComputedStyle(root).getPropertyValue('--ec-bg').trim();
      document.dispatchEvent(new CustomEvent('ec-theme', {detail:{theme}}));
      if (!changed || reduced.matches) return;
      for (const icon of document.querySelectorAll('[data-ec-theme-toggle] ec-icon')) {
        if (icon.getClientRects().length) animate(icon,
          [{rotate:'-80deg',scale:.45,opacity:0},{rotate:'12deg',scale:1.12,opacity:1,offset:.7},{rotate:'0deg',scale:1}],
          {duration:480});
      }
    }
    if (!changed && transition) return;
    transition?.skipTransition();
    if (!changed || !document.body || reduced.matches || document.hidden) return commit();
    if (!document.startViewTransition) {
      clearTimeout(fadeTimer);
      root.dataset.ecFade = '';
      fadeTimer = setTimeout(() => delete root.dataset.ecFade, 460);
      return commit();
    }
    // Keep the initiating control live over the two page snapshots.
    const box = trigger?.getBoundingClientRect();
    const x = box ? box.left + box.width/2 : innerWidth/2;
    const y = box ? box.top + box.height/2 : innerHeight/2;
    const radius = Math.hypot(Math.max(x, innerWidth-x), Math.max(y, innerHeight-y));
    root.style.setProperty('--ec-origin', x+'px '+y+'px');
    root.style.setProperty('--ec-reach', Math.ceil(radius)+'px');
    root.dataset.ecShifting = trigger?.matches('ec-theme-switch') ? 'glass' : 'quick';
    const previous = document.querySelector('[data-ec-origin]');
    previous?.removeAttribute('data-ec-origin');
    trigger?.setAttribute('data-ec-origin','');
    const active = transition = document.startViewTransition(() => {
      if (transition === active) commit();
    });
    active.ready.catch(() => {}); // A second click can cancel the first capture.
    active.finished.finally(() => {
      if (transition !== active) return;
      transition = null;
      trigger?.removeAttribute('data-ec-origin');
      delete root.dataset.ecShifting;
      root.style.removeProperty('--ec-origin');
      root.style.removeProperty('--ec-reach');
    });
  }
  reduced.addEventListener('change', () => { if (reduced.matches) transition?.skipTransition(); });
  window.EclipseUI = Object.freeze({setTheme, get theme() { return current; }});
  setTheme(current === 'light' ? 'light' : 'dark', false);
})();
