// Runs inside an artifact shown in the panel, ahead of the page's own scripts. It says which element is under the
// pointer and where commented elements are. Everything the person sees or types in is drawn by acobot, outside the page.
(() => {
  document.currentScript.remove();
  const say = (kind, data) => parent.postMessage({ picker: kind, ...data }, '*');
  // How long a finger rests to pick, and how far it may drift meanwhile.
  const HOLD_MS = 450;
  const DRIFT = 10;
  let picking = false;
  let watched = [];
  let hovered = null;
  let picked = null;

  const clean = (text) => text.replace(/\s+/g, ' ').trim();
  const cut = (text, max) => (text.length > max ? text.slice(0, max) + '…' : text);
  const boxOf = (el) => {
    if (!el?.isConnected) return null;
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x, y, width, height };
  };
  const find = (selector) => {
    try {
      return document.querySelector(selector);
    } catch {
      return null;
    }
  };

  // The shortest path of parents that matches this element and nothing else.
  function selectorOf(el) {
    const parts = [];
    for (let node = el; node && node !== document.documentElement; node = node.parentElement) {
      if (node.id) parts.unshift('#' + CSS.escape(node.id));
      else {
        const name = node.classList[0] ? '.' + CSS.escape(node.classList[0]) : '';
        const twins = [...(node.parentElement?.children ?? [])].filter((other) => other.localName === node.localName);
        const nth = twins.length > 1 ? `:nth-of-type(${twins.indexOf(node) + 1})` : '';
        parts.unshift(CSS.escape(node.localName) + name + nth);
      }
      if (document.querySelectorAll(parts.join(' > ')).length === 1) break;
    }
    return parts.join(' > ');
  }

  // The words around the element with the element's own in [brackets], which tells apart things that look the same.
  // They come from the closest parent that says more than the element and that no other parent like it repeats.
  function nearOf(el) {
    const own = clean(el.textContent);
    let around = el.parentElement;
    for (; around && around !== document.body; around = around.parentElement) {
      const text = clean(around.textContent);
      const same = [...document.getElementsByTagName(around.localName)].filter((x) => clean(x.textContent) === text);
      if (text.length > own.length && same.length === 1) break;
    }
    if (!around) return '';
    const parts = { before: [], own: [], after: [] };
    let side = 'before';
    const walk = document.createTreeWalker(around, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) {
      const node = walk.currentNode;
      if (node === el) side = 'after';
      else if (node.nodeType === Node.TEXT_NODE && !/^(script|style)$/.test(node.parentElement.localName))
        parts[el.contains(node) ? 'own' : side].push(node.data);
    }
    const before = clean(parts.before.join(' '));
    const start = before.length > 70 ? before.slice(0, 35) + '…' + before.slice(-35) : before;
    return clean(`${start} [${cut(clean(parts.own.join(' ')), 40)}] ${cut(clean(parts.after.join(' ')), 35)}`);
  }

  function pick(el) {
    picked = el;
    say('pick', {
      tag: el.localName,
      selector: selectorOf(el),
      html: cut(clean(el.outerHTML), 200),
      near: nearOf(el),
    });
    tell();
  }

  let last = '';
  function tell() {
    const state = {
      hovered: boxOf(hovered),
      tag: hovered?.localName,
      picked: boxOf(picked),
      watched: watched.map((selector) => boxOf(find(selector))),
      scroll: [scrollX, scrollY],
    };
    const next = JSON.stringify(state);
    if (next !== last) say('state', state);
    last = next;
  }
  // Boxes move with scrolling, resizing, animations and the page's own scripts. Only changes are sent.
  function follow() {
    if (picking || picked || watched.length) tell();
    requestAnimationFrame(follow);
  }
  requestAnimationFrame(follow);
  addEventListener('scroll', tell, { capture: true, passive: true });

  const target = (event) => {
    const el = event.composedPath()[0];
    return el instanceof Element && el !== document.documentElement ? el : null;
  };
  const swallow = (event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  // With a mouse: point and click while comments are on. The click never reaches the page. A disabled control gets no
  // click, so the pick is on pointerup.
  for (const type of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'click', 'dblclick'])
    addEventListener(
      type,
      (event) => {
        if (!picking || !event.isTrusted || event.pointerType === 'touch') return;
        swallow(event);
        const el = target(event);
        if (type === 'pointerup' && event.button === 0 && el) pick(el);
      },
      true,
    );
  addEventListener(
    'pointermove',
    (event) => {
      if (!picking || event.pointerType === 'touch') return;
      hovered = target(event);
      tell();
    },
    true,
  );
  document.addEventListener('pointerleave', () => {
    hovered = null;
    tell();
  });
  addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Escape' || !picking) return;
      swallow(event);
      say('escape');
    },
    true,
  );

  // With a finger: hold still on something. A tap, a scroll and a drag stay the page's.
  let hold;
  let start;
  let held = false;
  const release = () => clearTimeout(hold);
  addEventListener(
    'touchstart',
    (event) => {
      release();
      held = false;
      if (event.touches.length !== 1) return;
      const el = target(event);
      start = event.touches[0];
      hold = setTimeout(() => {
        if (!el?.isConnected) return;
        held = true;
        pick(el);
      }, HOLD_MS);
    },
    { capture: true, passive: true },
  );
  addEventListener(
    'touchmove',
    (event) => {
      if (held) return swallow(event);
      const { clientX, clientY } = event.touches[0];
      if (Math.hypot(clientX - start.clientX, clientY - start.clientY) > DRIFT) release();
    },
    { capture: true, passive: false },
  );
  // Lifting the finger after a hold would otherwise press what was picked.
  addEventListener(
    'touchend',
    (event) => {
      release();
      if (held) swallow(event);
    },
    { capture: true, passive: false },
  );
  addEventListener('touchcancel', release, true);
  // The phone's own menu and text selection open on the same hold.
  addEventListener('contextmenu', (event) => event.pointerType === 'touch' && swallow(event), true);
  const still = new CSSStyleSheet();
  still.replaceSync(
    '@media (pointer: coarse) { :not(input, textarea, [contenteditable]) { -webkit-user-select: none; user-select: none; -webkit-touch-callout: none } }',
  );
  document.adoptedStyleSheets.push(still);

  addEventListener('message', ({ source, data }) => {
    if (source !== parent) return;
    if (data.picking !== undefined) {
      picking = data.picking;
      if (!picking) hovered = null;
    }
    if (data.watched) watched = data.watched;
    if (data.done) picked = null;
    if (data.parent && picked?.parentElement && picked.parentElement !== document.documentElement)
      pick(picked.parentElement);
    if (data.show) find(data.show)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (data.scroll) scrollTo({ left: data.scroll[0], top: data.scroll[1], behavior: 'instant' });
    tell();
  });
  addEventListener('DOMContentLoaded', () => say('ready'));
})();
