// The script the core puts into a page whose speed it measures.
//
// It runs in the browser the core started for the measurement, before any script
// of the page, and only listens: to what the browser itself says about when the
// page was drawn, what moved in it and how long its scripts held the page up.
// Nothing is worked out while the page loads, so that the measuring does not
// slow down what is measured: elements are only remembered, and described when
// the core asks, after the load is over.
//
// Plain JavaScript, as the script of the Preview is: it is a guest of the page.
(function () {
  'use strict';

  // Only the page itself is measured, not the frames it holds.
  if (window.top !== window || window.__aeVitals) return;

  var paints = {};
  /** The last "largest thing drawn" the browser named. Each new one replaces the one before. */
  var largest = null;
  var shifts = [];
  var tasks = [];
  /** When each request of the page went and when the last of its answer came, by the page's own clock. */
  var timings = [];
  var MOST = 400;

  function watch(type, take) {
    try {
      new PerformanceObserver(function (list) {
        list.getEntries().forEach(take);
      }).observe({ type: type, buffered: true });
    } catch (error) {
      // A browser that does not report this kind: the number is then said to be unknown.
    }
  }

  watch('paint', function (entry) {
    paints[entry.name] = entry.startTime;
  });
  watch('largest-contentful-paint', function (entry) {
    // The element is asked for now: the browser stops naming it once it has left the page.
    largest = { time: entry.startTime, size: entry.size, url: entry.url || '', element: entry.element || null };
  });
  watch('layout-shift', function (entry) {
    if (shifts.length >= MOST) return;
    var sources = [];
    (entry.sources || []).forEach(function (source) {
      sources.push({ node: source.node || null, from: source.previousRect, to: source.currentRect });
    });
    shifts.push({ time: entry.startTime, value: entry.value, input: entry.hadRecentInput === true, sources: sources });
  });
  watch('longtask', function (entry) {
    if (tasks.length < MOST) tasks.push({ start: entry.startTime, duration: entry.duration });
  });
  // Watched rather than read at the end: the page's own list of them stops at 250 by default.
  watch('resource', function (entry) {
    if (timings.length < MOST) timings.push({ url: short(entry.name), start: entry.startTime, end: entry.responseEnd });
  });

  // ---------- describing an element ----------
  //
  // The selector is made exactly as the script of the Preview makes it for "Pick an element"
  // (`selectorOf` in preview_page.js; a test of the core holds the two to the same text), so an
  // element named here is found again in the frames of the Preview.

  function cssEscape(text) {
    if (window.CSS && CSS.escape) return CSS.escape(text);
    return String(text).replace(/[^a-zA-Z0-9_-]/g, function (c) {
      return '\\' + c;
    });
  }

  function isOnly(selector) {
    try {
      return document.querySelectorAll(selector).length === 1;
    } catch (error) {
      return false;
    }
  }

  /** A selector that finds this element again, in this frame and in the others. */
  function selectorOf(el) {
    if (el === document.documentElement) return 'html';
    if (el === document.body) return 'body';
    var parts = [];
    for (var node = el; node && node.nodeType === 1; node = node.parentElement) {
      if (node === document.body) {
        parts.unshift('body');
        break;
      }
      if (node === document.documentElement) {
        parts.unshift('html');
        break;
      }
      if (node.id && isOnly('#' + cssEscape(node.id))) {
        parts.unshift('#' + cssEscape(node.id));
        break;
      }
      var testId = node.getAttribute('data-testid');
      if (testId && isOnly('[data-testid="' + cssEscape(testId) + '"]')) {
        parts.unshift('[data-testid="' + cssEscape(testId) + '"]');
        break;
      }
      var part = node.tagName.toLowerCase();
      var parent = node.parentElement;
      if (parent) {
        var twins = [].filter.call(parent.children, function (child) {
          return child.tagName === node.tagName;
        });
        if (twins.length > 1) part += ':nth-of-type(' + (twins.indexOf(node) + 1) + ')';
      }
      parts.unshift(part);
    }
    return parts.join(' > ');
  }

  function shortText(el) {
    var text = el.getAttribute('aria-label') || el.getAttribute('alt') || '';
    if (!text) text = el.innerText || el.textContent || '';
    text = String(text).replace(/\s+/g, ' ').trim();
    return text.length > 80 ? text.slice(0, 79) + '…' : text;
  }

  function short(address) {
    var text = String(address || '');
    // A picture written into the page itself has no address worth showing.
    if (text.indexOf('data:') === 0) return text.slice(0, 40);
    return text.slice(0, 600);
  }

  /** An element in words and numbers: what it is, what it reads, how large it is and how to find it. */
  function describe(node) {
    var el = node && node.nodeType !== 1 ? node.parentElement : node;
    if (!el) return null;
    var here = el.isConnected === true;
    var rect = here ? el.getBoundingClientRect() : { width: 0, height: 0 };
    var classes = typeof el.className === 'string' ? el.className.split(/\s+/).filter(Boolean).slice(0, 3) : [];
    return {
      tag: el.tagName.toLowerCase(),
      id: el.id || null,
      classes: classes,
      text: here ? shortText(el) : '',
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      // An element that has left the page since cannot be found again: it is named without a selector.
      selector: here ? selectorOf(el) : null,
    };
  }

  function box(rect) {
    if (!rect) return null;
    return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
  }

  // ---------- what the document itself says ----------

  /** Whether the page keeps the room of a picture before the picture has come. */
  function hasRoom(img) {
    var number = /^\d+(\.\d+)?$/;
    if (number.test(img.getAttribute('width') || '') && number.test(img.getAttribute('height') || '')) return true;
    try {
      // What the style sheets ask for, not what came of it: "auto" means nothing was asked.
      var asked = img.computedStyleMap();
      var ratio = String(asked.get('aspect-ratio'));
      if (ratio !== 'auto') return true;
      return String(asked.get('width')) !== 'auto' && String(asked.get('height')) !== 'auto';
    } catch (error) {
      return false;
    }
  }

  function pictures() {
    var list = [];
    var all = document.images || [];
    for (var index = 0; index < all.length && list.length < MOST; index++) {
      var img = all[index];
      var address = img.currentSrc || img.src || '';
      if (!address) continue;
      var rect = img.getBoundingClientRect();
      // A picture nobody sees (a counter of visits, a hidden one) moves nothing and is not waited for.
      if (rect.width < 2 || rect.height < 2) continue;
      var style = window.getComputedStyle(img);
      list.push({
        url: short(address),
        selector: selectorOf(img),
        room: hasRoom(img),
        // A picture laid over the page pushes nothing aside when it comes.
        apart: style.position === 'absolute' || style.position === 'fixed',
        lazy: String(img.getAttribute('loading') || '').toLowerCase() === 'lazy',
        top: Math.round(rect.top + (window.pageYOffset || 0)),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      });
    }
    return list;
  }

  /** The fonts the style sheets of the page declare, each with how it says to show text while it loads. */
  function fonts() {
    var found = { faces: [], unreadable: 0 };

    function rules(sheet, base) {
      var list;
      try {
        list = sheet.cssRules;
      } catch (error) {
        // A sheet from another site keeps its rules to itself.
        found.unreadable++;
        return;
      }
      if (!list) return;
      for (var index = 0; index < list.length; index++) {
        var rule = list[index];
        if (rule.styleSheet) rules(rule.styleSheet, rule.styleSheet.href || base);
        else if (rule.cssRules && rule.cssRules.length && !rule.style) rules(rule, base);
        if (!rule.style || String(rule.cssText).indexOf('@font-face') !== 0) continue;
        if (found.faces.length >= MOST) return;
        var addresses = [];
        String(rule.style.getPropertyValue('src')).replace(/url\(\s*["']?([^"')]+)["']?\s*\)/g, function (whole, address) {
          try {
            addresses.push(short(new URL(address, base || window.location.href).href));
          } catch (error) {
            // An address that is none names no font.
          }
          return whole;
        });
        found.faces.push({
          family: String(rule.style.getPropertyValue('font-family')).replace(/^["']|["']$/g, '').slice(0, 120),
          display: String(rule.style.getPropertyValue('font-display')).trim(),
          urls: addresses,
        });
      }
    }

    var sheets = [].slice.call(document.styleSheets || []);
    sheets.forEach(function (sheet) {
      rules(sheet, sheet.href || window.location.href);
    });
    return found;
  }

  /** The scripts and styles the browser says it waited for before it drew anything. */
  function blocking() {
    var list = [];
    try {
      performance.getEntriesByType('resource').forEach(function (entry) {
        if (entry.renderBlockingStatus === 'blocking' && list.length < MOST) list.push(short(entry.name));
      });
    } catch (error) {
      // An older browser does not say: nothing is then listed, and nothing made up.
    }
    return list;
  }

  /** Everything that was noted, with the elements described. Asked once, when the load is over. */
  function read() {
    var navigation = null;
    try {
      navigation = performance.getEntriesByType('navigation')[0] || null;
    } catch (error) {
      navigation = null;
    }
    var declared = fonts();
    return JSON.stringify({
      url: window.location.href,
      now: performance.now(),
      visible: document.visibilityState === 'visible',
      viewport: { width: window.innerWidth, height: window.innerHeight },
      // The first byte of the answer, and the end of the load, counted from when the page was asked for.
      firstByte: navigation ? navigation.responseStart : null,
      loaded: navigation && navigation.loadEventEnd > 0 ? navigation.loadEventEnd : null,
      firstPaint: typeof paints['first-contentful-paint'] === 'number' ? paints['first-contentful-paint'] : null,
      largest: largest
        ? { time: largest.time, size: largest.size, url: short(largest.url), element: describe(largest.element) }
        : null,
      shifts: shifts.map(function (shift) {
        return {
          time: shift.time,
          value: shift.value,
          input: shift.input,
          sources: shift.sources.map(function (source) {
            return { element: describe(source.node), from: box(source.from), to: box(source.to) };
          }),
        };
      }),
      tasks: tasks,
      // The page itself first: it was asked for at 0, and its answer was in at the end of the response.
      timings: (navigation ? [{ url: short(navigation.name), start: 0, end: navigation.responseEnd }] : []).concat(timings),
      pictures: pictures(),
      fonts: declared.faces,
      unreadable: declared.unreadable,
      blocking: blocking(),
    });
  }

  window.__aeVitals = { read: read };
})();
