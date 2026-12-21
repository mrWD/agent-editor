// The script the Preview relay adds to every page of a previewed app.
//
// It runs inside the app's page, which the interface cannot touch from outside,
// and does three things when the interface asks: shows the page in a light or a
// dark theme, lets the user pick an element, and lets the user draw on the page.
// It also notes what the page asks its services for, to say so when asked,
// writes the page out as it stands, for the checks a search robot would make,
// finds the elements a measurement of the page's speed named, puts the numbers
// of the SEO check's findings on the elements they are about, and, while the
// Mirror is on, tells what is done in the frame that leads and does the same in
// the frames that follow.
// It talks to the interface in messages between windows and to nobody else. On a
// simulator or an emulator the page is no frame: there it talks to the core over a
// WebSocket of the relay it came through, and only about the Mirror.
//
// Plain JavaScript without anything newer than every current browser engine
// knows, and without dependencies: it must not disturb the page it is a guest of.
(function (config) {
  'use strict';

  // Only a page shown straight in a frame has somebody to talk to. Opened in a tab
  // of its own, or as a frame inside the app, the page is left exactly as it is.
  // A device opens the page through a relay of its own, which tells the script so.
  var onDevice = Boolean(config.device) && window.parent === window;
  if (!onDevice && (window.parent === window || window.parent !== window.top)) return;
  if (window.__aePreviewPage) return;
  window.__aePreviewPage = true;

  var FROM_INTERFACE = 'ae-preview';
  var FROM_PAGE = 'ae-preview-page';
  var BLUE = '#1F6FEB';
  var RED = '#D1242F';
  var PURPLE = '#8250DF';
  var ORANGE = '#BC4C00';
  var AMBER = '#9A6700';

  // ---------- talking to the interface ----------

  /** The address of the interface, known once it has spoken. Nothing but "ready" is said before that. */
  var parentOrigin = null;

  function say(type, data) {
    if (!parentOrigin && !onDevice) return;
    var message = { source: FROM_PAGE, type: type };
    for (var key in data || {}) message[key] = data[key];
    if (onDevice) sayToTheCore(message);
    else window.parent.postMessage(message, parentOrigin);
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window.parent) return;
    // Only the windows that asked the core for this preview are listened to.
    if (config.parents.indexOf(event.origin) < 0) return;
    var message = event.data;
    if (!message || message.source !== FROM_INTERFACE) return;
    parentOrigin = event.origin;
    try {
      handle(message);
    } catch (error) {
      say('problem', { text: String((error && error.message) || error) });
    }
  });

  function handle(message) {
    switch (message.type) {
      case 'setup':
        // The interface has just met this page: it is told everything anew.
        lastTheme = '';
        lastInfo = '';
        setTheme(message.theme);
        setTool(message.tool);
        setMark(message.mark);
        setInk(message.ink || []);
        setMirror(message.mirror);
        tellInfo();
        break;
      case 'mirror':
        setMirror(message.role);
        break;
      case 'repeat':
        // Done in another frame of the same page: done here too, to the same element.
        if (onDevice) repeatOnDevice(message.seq, message.action);
        else repeat(message.seq, message.action);
        break;
      case 'theme':
        setTheme(message.theme);
        break;
      case 'tool':
        setTool(message.tool);
        break;
      case 'mark':
        setMark(message.mark);
        break;
      case 'ink':
        setInk(message.ink || []);
        break;
      case 'parent':
        pickParent();
        break;
      case 'reload':
        window.location.reload();
        break;
      case 'hello':
        // Asked after every load, so the interface knows whether this page can be talked to.
        say('here', {});
        break;
      case 'requests':
        say('requests', { list: asked.slice(), now: Math.round(clock()), full: asked.length >= MOST_ASKED });
        break;
      case 'forget':
        // A new recording without a new load: what comes from now on is what is noted.
        asked = [];
        break;
      case 'standing':
        // Asked to check the page the way a search robot reads it: see "the page as it stands".
        tellStanding(message.id, message.wait);
        break;
      case 'speed':
        // What a measurement of the page's speed named: found here, and outlined when asked.
        setSpeed(message.id, message.marks || [], message.show === true);
        break;
      case 'seo':
        // The findings of the SEO check, numbered as the list has them: put on their elements when asked.
        setSeo(message.marks || [], message.show === true, message.chosen);
        break;
    }
  }

  // ---------- what the page asks for ----------
  //
  // A person waits for a screen, not for a request, and a screen asks for many things at once.
  // So every request the page makes with `fetch` or `XMLHttpRequest` is noted: where it went,
  // when it began and ended, what it was answered, and what it was sent with, so the same
  // requests can be sent again. The requests themselves go out and come back untouched. Of one
  // that failed, the start of what came back is kept too: it usually says why.

  /** The requests of this page since it loaded, or since it was told to forget. */
  var asked = [];
  var MOST_ASKED = 300;
  /** A body longer than this is not kept: such a request is noted without it. */
  var MOST_BODY = 64 * 1024;
  /** How much of the answer to a failed request is kept. One that says it is longer than the next is not read. */
  var MOST_ANSWER = 4096;
  var MOST_ANSWER_READ = 256 * 1024;

  function clock() {
    return window.performance && typeof performance.now === 'function' ? performance.now() : Date.now();
  }

  function note(method, address) {
    if (asked.length >= MOST_ASKED) return null;
    var whole;
    try {
      whole = new URL(String(address), window.location.href).href;
    } catch (error) {
      return null;
    }
    // What the relay answers itself is ours, not the page's.
    if (!/^https?:/.test(whole) || whole.indexOf('/__ae_preview/') >= 0) return null;
    var one = {
      method: String(method || 'GET').toUpperCase(),
      url: whole,
      start: Math.round(clock()),
      took: null,
      status: null,
      headers: [],
      body: '',
      answer: '',
    };
    asked.push(one);
    return one;
  }

  function failed(status) {
    return typeof status === 'number' && status >= 400;
  }

  /** Reads the start of what a failed `fetch` was answered, from a copy: the page reads the answer itself. */
  function keepAnswer(one, response) {
    try {
      var size = Number(response.headers.get('content-length'));
      if (size > MOST_ANSWER_READ || typeof response.clone !== 'function') return;
      response
        .clone()
        .text()
        .then(
          function (text) {
            one.answer = String(text).slice(0, MOST_ANSWER);
          },
          function () {},
        );
    } catch (error) {
      // The answer is the page's: only the note of it is lost.
    }
  }

  function ended(one, status) {
    if (!one) return;
    one.took = Math.max(0, Math.round(clock() - one.start));
    one.status = status;
  }

  function keepHeaders(given, into) {
    if (!given) return;
    if (typeof given.forEach === 'function' && !Array.isArray(given)) {
      given.forEach(function (value, name) {
        into.push([String(name), String(value)]);
      });
    } else if (Array.isArray(given)) {
      given.forEach(function (pair) {
        if (pair && pair.length === 2) into.push([String(pair[0]), String(pair[1])]);
      });
    } else if (typeof given === 'object') {
      for (var name in given) into.push([name, String(given[name])]);
    }
  }

  if (typeof window.fetch === 'function') {
    var nativeFetch = window.fetch;
    window.fetch = function (input, init) {
      var one = null;
      try {
        var isRequest = typeof Request === 'function' && input instanceof Request;
        one = note((init && init.method) || (isRequest && input.method) || 'GET', isRequest ? input.url : input);
        if (one) {
          keepHeaders((init && init.headers) || (isRequest && input.headers), one.headers);
          if (init && typeof init.body === 'string' && init.body.length <= MOST_BODY) one.body = init.body;
        }
      } catch (error) {
        one = null;
      }
      var answered = nativeFetch.apply(this, arguments);
      if (one && answered && typeof answered.then === 'function') {
        answered.then(
          function (response) {
            ended(one, response.status);
            if (failed(response.status)) keepAnswer(one, response);
          },
          function () {
            ended(one, 0);
          },
        );
      }
      return answered;
    };
  }

  if (typeof XMLHttpRequest === 'function') {
    var requests = XMLHttpRequest.prototype;
    var nativeOpen = requests.open;
    var nativeHeader = requests.setRequestHeader;
    var nativeSend = requests.send;
    requests.open = function (method, address) {
      try {
        this.__aeAsked = note(method, address);
      } catch (error) {
        this.__aeAsked = null;
      }
      return nativeOpen.apply(this, arguments);
    };
    requests.setRequestHeader = function (name, value) {
      try {
        if (this.__aeAsked) this.__aeAsked.headers.push([String(name), String(value)]);
      } catch (error) {
        // The header still goes out: only the note of it is lost.
      }
      return nativeHeader.apply(this, arguments);
    };
    requests.send = function (body) {
      var one = this.__aeAsked;
      try {
        if (one) {
          // It begins when it is sent, not when it was opened.
          one.start = Math.round(clock());
          if (typeof body === 'string' && body.length <= MOST_BODY) one.body = body;
          this.addEventListener('loadend', function () {
            ended(one, this.status || 0);
            if (!failed(this.status)) return;
            try {
              var kind = this.responseType;
              if (kind === '' || kind === 'text') one.answer = String(this.responseText).slice(0, MOST_ANSWER);
              else if (kind === 'json' && this.response != null)
                one.answer = JSON.stringify(this.response).slice(0, MOST_ANSWER);
            } catch (error) {
              // An answer that cannot be read as text is noted without it.
            }
          });
        }
      } catch (error) {
        // The request still goes out.
      }
      return nativeSend.apply(this, arguments);
    };
  }

  // ---------- the page as it stands ----------
  //
  // A search robot reads a page as text. To check the page the way it is after its scripts
  // ran, the interface asks for the document as it stands now: its HTML, written out of a
  // copy, so the page itself is not touched. The copy carries what the text alone would not
  // say: where an element was written (the same reading "Pick an element" shows), what the
  // page's styles keep from the reader, and which link only a script makes work.

  /** Elements a listener for a click was added to. Kept weakly: an element that goes is forgotten. */
  var clicked = typeof WeakSet === 'function' ? new WeakSet() : null;
  if (clicked && window.EventTarget && EventTarget.prototype.addEventListener) {
    var nativeListen = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (type) {
      try {
        if (type === 'click' && this && this.nodeType === 1) clicked.add(this);
      } catch (error) {
        // The listener is added all the same: only the note of it is lost.
      }
      return nativeListen.apply(this, arguments);
    };
  }

  /** Whether a script answers a click on an element, as far as a page lets that be seen. */
  function answersClick(el) {
    if (typeof el.onclick === 'function' || el.hasAttribute('onclick')) return true;
    if (clicked && clicked.has(el)) return true;
    // Vue keeps its listeners on the element; Svelte 5 keeps a click it hands up to the page there.
    if ((el._vei && el._vei.onClick) || el.__click) return true;
    // React listens at the top of the page and keeps what each element was given on the element.
    for (var key in el) {
      if (key.indexOf('__reactProps$') === 0 || key.indexOf('__reactEventHandlers$') === 0) {
        return Boolean(el[key] && typeof el[key].onClick === 'function');
      }
    }
    return false;
  }

  /** Whether a link has an address a robot could follow: not a place on this page, not a line of script. */
  function leads(el) {
    var href = String(el.getAttribute('href') || '').trim();
    return href !== '' && href.charAt(0) !== '#' && !/^javascript:/i.test(href);
  }

  /** Whether the page's own styles keep an element, and so all that is in it, from the reader. */
  function notShown(el) {
    if (el.hidden) return true;
    var style = window.getComputedStyle ? window.getComputedStyle(el) : null;
    return Boolean(style) && (style.display === 'none' || style.visibility === 'hidden');
  }

  /** How many elements are marked with where they were written, and how many are asked for their style. */
  var MOST_PLACES = 3000;
  var MOST_STYLED = 20000;
  /** How many places may be of paragraphs and items of lists: a page can have thousands of them. */
  var MOST_TEXT_PLACES = 1500;
  /** A page longer than this as text is not handed over: it is said to be too long instead. */
  var MOST_STANDING = 3500000;
  /** The elements whose place is worth knowing wherever they stand: a finding may be about any of them. */
  var PLACED = /^(HTML|HEAD|BODY|TITLE|META|LINK|H[1-6])$/;
  /**
   * The elements of the body a finding may be about that can be pointed at on the page: each is
   * also given a selector, for the finding's number to be put on it in every frame.
   */
  var POINTED = /^(IMG|H[1-6])$/;
  var MOST_SELECTORS = 400;
  /**
   * Blocks of text whose place is worth knowing too: a paragraph too long to be quoted, one that
   * exists only after JavaScript. In a development build one is often written over several lines,
   * where its words cannot be found in the files as they read on the page.
   */
  var TEXT_PLACED = /^(P|LI)$/;

  /** The document as it stands, as text, with our marks on it and the places beside it. */
  function standing() {
    var root = document.documentElement;
    var copy = root.cloneNode(true);
    var places = [];
    var styled = 0;
    var texts = 0;
    var selectors = 0;
    // What each element says of where it was written, read once: the elements around many share it.
    var known = typeof Map === 'function' ? new Map() : null;

    /** Marks an element with its number among the places. `text`: a block of text; `pointed`: one to point at. */
    function place(el, twin, text, pointed) {
      if (places.length >= MOST_PLACES || (text && texts >= MOST_TEXT_PLACES)) return;
      var trace = traceOf(el, known);
      var selector = pointed && selectors < MOST_SELECTORS ? selectorOf(el) : null;
      // An element whose place is not known is listed only to be found again: its file stays empty.
      if (!trace.file && !selector) return;
      if (text) texts++;
      twin.setAttribute('data-ae-at', String(places.length));
      var said = {
        file: trace.file ? String(trace.file) : '',
        line: trace.line,
        column: trace.column,
        nearby: trace.nearby,
      };
      if (selector) {
        selectors++;
        said.selector = selector;
      }
      places.push(said);
    }

    function walk(el, twin, inBody) {
      var name = String(el.tagName).toUpperCase();
      // What the theme tool rewrote is put back in the copy: the page is judged by what it wrote.
      if (el.hasAttribute('data-ae-before')) {
        twin.setAttribute('content', el.getAttribute('data-ae-before'));
        twin.removeAttribute('data-ae-before');
      }
      if (inBody && styled < MOST_STYLED) {
        styled++;
        if (notShown(el)) {
          twin.setAttribute('data-ae-off', '');
          return;
        }
      }
      var link = name === 'A' || String(el.getAttribute('role')).toLowerCase() === 'link';
      var bare = link && !leads(el);
      if (bare && answersClick(el)) twin.setAttribute('data-ae-click', '');
      var described =
        name === 'SCRIPT'
          ? /^application\/ld\+json$/i.test(String(el.getAttribute('type')).trim())
          : el.hasAttribute('itemscope');
      var pointed = inBody && (POINTED.test(name) || el.hasAttribute('itemscope'));
      // A paragraph that describes something in microdata counts as that, not as one more block of text.
      var text = TEXT_PLACED.test(name) && !described && !bare;
      if (text || PLACED.test(name) || bare || described || (name === 'IMG' && !el.hasAttribute('alt')))
        place(el, twin, text, pointed);

      var kids = el.children;
      var twins = twin.children;
      // From the last to the first, so taking one out of the copy leaves the others where they were.
      for (var index = kids.length - 1; index >= 0; index--) {
        var kid = kids[index];
        var other = twins[index];
        if (!other) continue;
        var ours =
          kid === overlayHost ||
          (kid.tagName === 'SCRIPT' && String(kid.getAttribute('src')).indexOf('/__ae_preview/page.js') >= 0);
        if (ours) twin.removeChild(other);
        else walk(kid, other, inBody || kid === document.body);
      }
    }

    walk(root, copy, false);
    var doctype = document.doctype ? '<!DOCTYPE ' + document.doctype.name + '>\n' : '';
    return { html: doctype + copy.outerHTML, places: places };
  }

  /** How long a page must have stood still to count as done with itself. */
  var STILL = 300;

  /**
   * Says the page as it stands, once it has come to rest: it has loaded, nothing it asked its
   * services for is still on its way, and nothing in it changed for a moment. A page that never
   * rests (a clock, a ticker) is taken as it is after `wait` milliseconds.
   */
  function tellStanding(id, wait) {
    var most = Math.max(0, Math.min(Number(wait) || 0, 10000));
    var done = false;
    var still = null;
    var watch = null;

    function tell() {
      if (done) return;
      done = true;
      clearTimeout(still);
      clearTimeout(limit);
      if (watch) watch.disconnect();
      var said;
      try {
        said = standing();
      } catch (error) {
        say('standing', { id: id, problem: String((error && error.message) || error) });
        return;
      }
      if (said.html.length > MOST_STANDING) {
        say('standing', { id: id, tooLong: true });
        return;
      }
      say('standing', {
        id: id,
        html: said.html,
        places: said.places,
        path: window.location.pathname + window.location.search + window.location.hash,
      });
    }
    function waiting() {
      return asked.some(function (one) {
        return one.took === null;
      });
    }
    function rest() {
      clearTimeout(still);
      still = setTimeout(function () {
        if (waiting()) rest();
        else tell();
      }, STILL);
    }
    var limit = setTimeout(tell, most);
    function begin() {
      if (typeof MutationObserver === 'function') {
        watch = new MutationObserver(rest);
        watch.observe(document, { childList: true, subtree: true, characterData: true });
      }
      rest();
    }
    if (most === 0) tell();
    else if (document.readyState === 'complete') begin();
    else window.addEventListener('load', begin);
  }

  // ---------- what the page is ----------

  /** Whether the page keeps itself fresh: a dev server's client that reloads or patches it on a change. */
  var hot = false;
  var HOT_ADDRESS =
    /(\/@vite\/|_next\/webpack-hmr|webpack-hmr|__webpack_hmr|turbopack|sockjs-node|livereload|browser-sync|\/__hmr|\/_hmr|\/hmr\b|\/esbuild$|\/ws$)/i;

  function noteConnection(address, protocols) {
    var words = [].concat(protocols || []).join(' ');
    if (/vite-(hmr|ping)/.test(words) || HOT_ADDRESS.test(String(address).split('?')[0])) {
      if (!hot) {
        hot = true;
        tellInfo();
      }
    }
  }

  // Dev servers talk to their pages over a WebSocket or an event stream. Seeing one
  // opened is how the page is known to reload itself; the connection itself is untouched.
  ['WebSocket', 'EventSource'].forEach(function (name) {
    var Native = window[name];
    if (typeof Native !== 'function' || typeof Proxy !== 'function') return;
    try {
      window[name] = new Proxy(Native, {
        construct: function (target, args) {
          noteConnection(args[0], name === 'WebSocket' ? args[1] : null);
          return Reflect.construct(target, args);
        },
      });
    } catch (error) {
      // An engine that will not have it wrapped: the page then counts as one that does not reload itself.
    }
  });

  var lastInfo = '';
  function tellInfo() {
    if (!parentOrigin) return;
    if (!hot && document.querySelector('script[src*="/@vite/client"]')) hot = true;
    var problem = document.querySelector('meta[name="ae-preview-problem"]');
    var info = {
      path: window.location.pathname + window.location.search + window.location.hash,
      title: document.title,
      hot: hot,
      problem: problem ? problem.getAttribute('content') : null,
    };
    var text = JSON.stringify(info);
    if (text === lastInfo) return;
    lastInfo = text;
    say('info', info);
  }
  document.addEventListener('DOMContentLoaded', tellInfo);
  window.addEventListener('load', tellInfo);
  // A page that changes its address without loading anew tells nobody; a look now and then finds out.
  setInterval(tellInfo, 1000);

  // ---------- the theme ----------
  //
  // "Dark" means what the system's dark mode means to the page: the answer to
  // `prefers-color-scheme` in its style sheets and scripts, and the scheme its
  // `color-scheme` picks. The interface asks the browser for that on the frame itself;
  // where the browser does not pass it on to the page, the page's own style sheets are
  // rewritten to the same effect. What could not be done is reported, never assumed.

  var nativeMatchMedia = window.matchMedia ? window.matchMedia.bind(window) : null;
  var SCHEME_QUERY = /\(\s*prefers-color-scheme\s*:\s*(light|dark)\s*\)/gi;
  var ALWAYS = '(min-width: 0px)';
  var NEVER = '(max-width: 0px)';

  /** The theme the interface asked for: 'light', 'dark', or null for "as the system has it". */
  var wanted = null;
  /** Whether the page's own answer to `prefers-color-scheme` has to be replaced by ours. */
  var mediaForced = false;
  /** Whether the page's own pick between `color-scheme: light dark` has to be replaced by ours. */
  var schemeForced = false;
  /** Media lists and style declarations that were rewritten, with what they said before. */
  var changedMedia = typeof WeakMap === 'function' ? new WeakMap() : null;
  var changedSchemes = typeof WeakMap === 'function' ? new WeakMap() : null;
  var changedList = [];
  /**
   * Lists handed to the page's scripts by `matchMedia`, by the question asked, so they can be told
   * when the theme changes. One list per question: a page that asks on every draw gets the same one back.
   */
  var handedOut = {};
  var pageAsked = false;

  function rewritten(query) {
    return query.replace(SCHEME_QUERY, function (whole, scheme) {
      return scheme.toLowerCase() === wanted ? ALWAYS : NEVER;
    });
  }

  function mentionsScheme(query) {
    SCHEME_QUERY.lastIndex = 0;
    return SCHEME_QUERY.test(query);
  }

  /** What the browser itself answers inside this frame, before anything of ours. */
  function nativeMedia() {
    if (!nativeMatchMedia) return null;
    return nativeMatchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  /** Which scheme the browser picks here for `color-scheme: light dark`, found out by trying. */
  function nativeScheme() {
    var root = document.documentElement;
    if (!root) return null;
    var colors = ['light dark', 'light', 'dark'].map(function (scheme) {
      var probe = document.createElement('span');
      probe.style.cssText = 'position:absolute;width:0;height:0;color:CanvasText;color-scheme:' + scheme;
      root.appendChild(probe);
      var color = getComputedStyle(probe).color;
      root.removeChild(probe);
      return color;
    });
    if (colors[1] === colors[2]) return null;
    return colors[0] === colors[2] ? 'dark' : 'light';
  }

  // The page's scripts ask through this. A question about the colour scheme gets a list
  // that answers for the theme being shown and says so again when the theme changes.
  if (nativeMatchMedia) {
    window.matchMedia = function (query) {
      var text = String(query);
      if (!mentionsScheme(text)) return nativeMatchMedia(text);
      pageAsked = true;
      var key = 'q:' + text;
      if (!handedOut[key]) handedOut[key] = themedList(text);
      return handedOut[key].public;
    };
  }

  function themedList(query) {
    var listeners = [];
    var inner = null;
    /** The answer the page was last given or told. A change is announced against this, whoever brought it. */
    var told = false;
    var state = { public: null, refresh: refresh };

    function attach() {
      if (inner) {
        if (inner.removeEventListener) inner.removeEventListener('change', announce);
        else inner.removeListener(announce);
      }
      inner = nativeMatchMedia(mediaForced ? rewritten(query) : query);
      if (inner.addEventListener) inner.addEventListener('change', announce);
      else inner.addListener(announce);
    }
    /** Tells the page's listeners when the answer is not the one they last heard. */
    function announce() {
      if (inner.matches === told) return;
      told = inner.matches;
      var event;
      try {
        event = new MediaQueryListEvent('change', { matches: told, media: query });
      } catch (error) {
        event = { type: 'change', matches: told, media: query };
      }
      listeners.slice().forEach(function (listener) {
        if (typeof listener === 'function') listener.call(list, event);
        else if (listener && typeof listener.handleEvent === 'function') listener.handleEvent(event);
      });
      if (typeof list.onchange === 'function') list.onchange(event);
    }
    // The browser's own list is swapped for another when the theme is forced or let go. A change
    // the old list was about to report would be lost with it, so the answer is compared here.
    function refresh() {
      attach();
      announce();
    }
    function add(listener) {
      if (listener && listeners.indexOf(listener) < 0) listeners.push(listener);
    }
    function remove(listener) {
      var at = listeners.indexOf(listener);
      if (at >= 0) listeners.splice(at, 1);
    }

    // Made from the real kind of object, so a page that checks what it was given is satisfied.
    var proto = window.MediaQueryList ? window.MediaQueryList.prototype : Object.prototype;
    var list = Object.create(proto, {
      matches: {
        get: function () {
          return inner.matches;
        },
        enumerable: true,
      },
      media: { value: query, enumerable: true },
      onchange: { value: null, writable: true, enumerable: true },
      addListener: { value: add },
      removeListener: { value: remove },
      addEventListener: {
        value: function (type, listener) {
          if (type === 'change') add(listener);
        },
      },
      removeEventListener: {
        value: function (type, listener) {
          if (type === 'change') remove(listener);
        },
      },
      dispatchEvent: {
        value: function () {
          return true;
        },
      },
    });
    state.public = list;
    attach();
    told = inner.matches;
    return state;
  }

  /** Puts back everything that was rewritten, so the next pass starts from what the page wrote. */
  function restoreStyles() {
    changedList.forEach(function (change) {
      try {
        if (change.kind === 'media') change.target.mediaText = change.before;
        else if (change.kind === 'scheme') change.target.setProperty('color-scheme', change.before, change.priority);
        else if (change.kind === 'meta') change.target.setAttribute('content', change.before);
      } catch (error) {
        // The sheet went away with a hot update; there is nothing to put back.
      }
    });
    changedList = [];
    if (typeof WeakMap === 'function') {
      changedMedia = new WeakMap();
      changedSchemes = new WeakMap();
    }
  }

  /** Whether a `color-scheme` value lets the browser choose: it names both light and dark. */
  function choosesScheme(value) {
    var words = String(value || '')
      .toLowerCase()
      .split(/\s+/);
    return words.indexOf('light') >= 0 && words.indexOf('dark') >= 0;
  }

  /**
   * Goes through every style sheet the page has and, where the browser does not show the
   * wanted theme by itself, rewrites what depends on the system's theme. Returns what was
   * found, so the interface can say what the page has and what could not be reached.
   */
  function applyStyles() {
    var found = { media: 0, schemes: 0, unreadable: 0 };

    function media(list) {
      if (!list || !changedMedia) return;
      var before = changedMedia.has(list) ? changedMedia.get(list) : list.mediaText;
      if (!mentionsScheme(before)) return;
      found.media++;
      if (!mediaForced || changedMedia.has(list)) return;
      changedMedia.set(list, before);
      changedList.push({ kind: 'media', target: list, before: before });
      list.mediaText = rewritten(before);
    }

    function declarations(style) {
      if (!style || !changedSchemes || typeof style.getPropertyValue !== 'function') return;
      var before = changedSchemes.has(style) ? changedSchemes.get(style) : style.getPropertyValue('color-scheme');
      if (!choosesScheme(before)) return;
      found.schemes++;
      if (!schemeForced || changedSchemes.has(style)) return;
      var priority = style.getPropertyPriority('color-scheme');
      changedSchemes.set(style, before);
      changedList.push({ kind: 'scheme', target: style, before: before, priority: priority });
      style.setProperty('color-scheme', wanted, priority);
    }

    function rules(sheet) {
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
        if (rule.media && typeof rule.media.mediaText === 'string') media(rule.media);
        if (rule.style) declarations(rule.style);
        // An imported sheet, and rules nested in "@supports", "@layer" or a style rule.
        if (rule.styleSheet) rules(rule.styleSheet);
        if (rule.cssRules && rule.cssRules.length) rules(rule);
      }
    }

    var sheets = [].slice.call(document.styleSheets || []);
    if (document.adoptedStyleSheets) sheets = sheets.concat([].slice.call(document.adoptedStyleSheets));
    sheets.forEach(function (sheet) {
      try {
        if (sheet.media && typeof sheet.media.mediaText === 'string') media(sheet.media);
      } catch (error) {
        // Counted below, when its rules are asked for.
      }
      rules(sheet);
    });

    // <meta name="color-scheme" content="light dark"> lets the browser choose for the whole page.
    [].slice.call(document.querySelectorAll('meta[name="color-scheme"]')).forEach(function (meta) {
      var before = meta.hasAttribute('data-ae-before')
        ? meta.getAttribute('data-ae-before')
        : meta.getAttribute('content');
      if (!choosesScheme(before)) return;
      found.schemes++;
      if (!schemeForced || meta.hasAttribute('data-ae-before')) return;
      meta.setAttribute('data-ae-before', before);
      changedList.push({ kind: 'meta', target: meta, before: before });
      meta.setAttribute('content', wanted);
    });
    return found;
  }

  var observer = null;
  var lastTheme = '';
  /** Looks at what the browser does by itself, does the rest, and tells the interface how it went. */
  function applyTheme() {
    if (!document.documentElement) return;
    // Our marks on <meta> are taken off first, so the page is judged by what it wrote itself.
    restoreStyles();
    [].slice.call(document.querySelectorAll('meta[data-ae-before]')).forEach(function (meta) {
      meta.removeAttribute('data-ae-before');
    });
    var media = nativeMedia();
    var scheme = nativeScheme();
    mediaForced = wanted !== null && media !== null && media !== wanted;
    schemeForced = wanted !== null && scheme !== null && scheme !== wanted;
    var found = applyStyles();
    for (var key in handedOut) handedOut[key].refresh();
    var report = {
      theme: wanted,
      // 'browser': the browser shows the theme in this frame by itself. 'rewritten': the page's styles were rewritten.
      how: wanted === null ? 'system' : mediaForced || schemeForced ? 'rewritten' : 'browser',
      media: found.media,
      schemes: found.schemes,
      scripts: pageAsked,
      unreadable: found.unreadable,
    };
    // What we changed ourselves is not news about the page.
    if (observer) observer.takeRecords();
    var text = JSON.stringify(report);
    if (text === lastTheme || !parentOrigin) return;
    lastTheme = text;
    say('theme', report);
  }

  function setTheme(theme) {
    wanted = theme === 'light' || theme === 'dark' ? theme : null;
    if (ownsName) window.name = 'ae-preview:' + (wanted || 'system');
    applyTheme();
  }

  var themeTimer = null;
  function themeSoon() {
    if (wanted === null || themeTimer !== null) return;
    themeTimer = setTimeout(function () {
      themeTimer = null;
      applyTheme();
    }, 0);
  }

  /** Whether a change of the page can have brought new styles: a style sheet came, or its text or its media changed. */
  function bringsStyles(record) {
    var target = record.target;
    if (record.type === 'attributes') return /^(LINK|STYLE|META)$/.test(target.nodeName);
    if (record.type === 'characterData') return Boolean(target.parentNode && target.parentNode.nodeName === 'STYLE');
    if (target.nodeName === 'STYLE') return true;
    for (var index = 0; index < record.addedNodes.length; index++) {
      var node = record.addedNodes[index];
      if (node.nodeType !== 1 || node === overlayHost) continue;
      if (/^(LINK|STYLE|META)$/.test(node.nodeName)) return true;
      if (node.querySelector && node.querySelector('style, link, meta[name="color-scheme"]')) return true;
    }
    return false;
  }

  // Style sheets come and go: the page is still loading, or a hot update swapped one.
  if (typeof MutationObserver === 'function') {
    observer = new MutationObserver(function (records) {
      if (records.some(bringsStyles)) themeSoon();
    });
    observer.observe(document, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['media', 'href', 'rel', 'disabled'],
    });
  }
  // A sheet that was still on its way is here now.
  document.addEventListener(
    'load',
    function (event) {
      if (event.target && event.target.nodeName === 'LINK') themeSoon();
    },
    true,
  );
  // Rules added by a script do not show up as a change of the page.
  if (window.CSSStyleSheet && CSSStyleSheet.prototype.insertRule) {
    var nativeInsert = CSSStyleSheet.prototype.insertRule;
    CSSStyleSheet.prototype.insertRule = function () {
      var result = nativeInsert.apply(this, arguments);
      themeSoon();
      return result;
    };
  }
  // The system's own theme changed under us: what the browser does by itself may be different now.
  if (nativeMatchMedia) {
    var systemTheme = nativeMatchMedia('(prefers-color-scheme: dark)');
    var onSystem = function () {
      if (wanted !== null) applyTheme();
    };
    if (systemTheme.addEventListener) systemTheme.addEventListener('change', onSystem);
    else if (systemTheme.addListener) systemTheme.addListener(onSystem);
  }

  // The frame is named after the theme it should show, so the theme is known before the first
  // script of the page runs and asks: many pages ask once, at their start. The name is kept
  // in step with the theme, so the next page loaded into this frame starts right too. (A name
  // set while a page is leaving does not last in every engine; one set earlier does.)
  var named = /^ae-preview:(light|dark|system)$/.exec(window.name || '');
  /** Whether the frame's name is ours to keep. A page that names its window itself keeps that name. */
  var ownsName = Boolean(named);
  if (named) {
    wanted = named[1] === 'system' ? null : named[1];
    if (wanted) applyTheme();
  }

  // ---------- where an element comes from ----------

  /** "src/Login.tsx:42:7" and the like: a file, a line and perhaps a column, read from the right. */
  function splitPlace(text) {
    var parts = String(text).split(':');
    var numbers = [];
    while (parts.length > 1 && numbers.length < 2 && /^\d+$/.test(parts[parts.length - 1])) {
      numbers.unshift(Number(parts.pop()));
    }
    if (!numbers.length || !parts.join(':')) return null;
    return { file: parts.join(':'), line: numbers[0], column: numbers.length > 1 ? numbers[1] : null };
  }

  /** What build plugins write on elements in development, and how each is read. */
  var ATTRIBUTE_TRACES = [
    // react-dev-inspector
    function (el) {
      var file = el.getAttribute('data-inspector-relative-path');
      var line = Number(el.getAttribute('data-inspector-line'));
      if (!file || !line) return null;
      return { file: file, line: line, column: Number(el.getAttribute('data-inspector-column')) || null };
    },
    // Astro
    function (el) {
      var file = el.getAttribute('data-astro-source-file');
      var place = String(el.getAttribute('data-astro-source-loc') || '').split(':');
      if (!file || !Number(place[0])) return null;
      return { file: file, line: Number(place[0]), column: Number(place[1]) || null };
    },
    // A file in one attribute and a line in another.
    function (el) {
      var file = el.getAttribute('data-source-file');
      var line = Number(el.getAttribute('data-source-line'));
      if (!file || !line) return null;
      return { file: file, line: line, column: Number(el.getAttribute('data-source-column')) || null };
    },
    // code-inspector-plugin: "file:line:column:tag"
    function (el) {
      var value = el.getAttribute('data-insp-path');
      return value ? splitPlace(value.replace(/:[^:\d][^:]*$/, '')) : null;
    },
    // "file:line:column" in one attribute: Vue's inspector, Solid's locator, Qwik, jsx-loc and plain "data-source".
    function (el) {
      var names = ['data-v-inspector', 'data-source-loc', 'data-qwik-inspector', 'data-loc', 'data-source'];
      for (var index = 0; index < names.length; index++) {
        var value = el.getAttribute(names[index]);
        var place = value ? splitPlace(value) : null;
        if (place) return place;
      }
      return null;
    },
    // Sentry's annotations name the file and the component, without a line.
    function (el) {
      var file = el.getAttribute('data-sentry-source-file');
      if (!file) return null;
      return { file: file, line: null, column: null, component: el.getAttribute('data-sentry-component') };
    },
  ];

  function attributeTrace(el) {
    for (var index = 0; index < ATTRIBUTE_TRACES.length; index++) {
      var found = ATTRIBUTE_TRACES[index](el);
      if (found) return found;
    }
    return null;
  }

  function reactFiber(el) {
    // React keeps its note on the element itself: its own keys are enough, and far fewer than all of them.
    var keys = Object.keys(el);
    for (var index = 0; index < keys.length; index++) {
      var key = keys[index];
      if (key.indexOf('__reactFiber$') === 0 || key.indexOf('__reactInternalInstance$') === 0) return el[key];
    }
    return null;
  }

  /** The name a React component goes by, through the wrappers `memo` and `forwardRef` put around it. */
  function reactName(type) {
    if (!type) return null;
    if (typeof type === 'function') return type.displayName || type.name || null;
    if (typeof type === 'object') {
      return type.displayName || reactName(type.render) || reactName(type.type) || null;
    }
    return null;
  }

  function reactTrace(el) {
    var fiber = reactFiber(el);
    if (!fiber) return null;
    var names = [];
    for (var up = fiber.return; up && names.length < 3; up = up.return) {
      var name = reactName(up.type);
      if (name && names.indexOf(name) < 0) names.unshift(name);
    }
    // React up to 18 notes where each element was written, when the app is built for development.
    var source = fiber._debugSource;
    return {
      components: names,
      file: source && source.fileName ? source.fileName : null,
      line: source && source.lineNumber ? source.lineNumber : null,
      column: source && source.columnNumber ? source.columnNumber : null,
    };
  }

  function vueTrace(el) {
    var instance = el.__vueParentComponent;
    if (instance && instance.type) {
      var names = [];
      var file = null;
      for (var up = instance; up && names.length < 3; up = up.parent) {
        var type = up.type || {};
        var name =
          type.__name ||
          type.name ||
          (type.__file
            ? String(type.__file)
                .split(/[\\/]/)
                .pop()
                .replace(/\.\w+$/, '')
            : null);
        if (name) names.unshift(name);
        if (up === instance) file = type.__file || null;
      }
      return { components: names, file: file, line: null, column: null };
    }
    // Vue 2 keeps the component on its root element.
    var vm = el.__vue__;
    if (vm && vm.$options) {
      return {
        components: vm.$options.name ? [vm.$options.name] : [],
        file: vm.$options.__file || null,
        line: null,
        column: null,
      };
    }
    return null;
  }

  function svelteTrace(el) {
    var meta = el.__svelte_meta;
    var loc = meta && meta.loc;
    if (!loc || !loc.file) return null;
    // Svelte 3 and 4 count lines from 0 and say so by also giving `char`; Svelte 5 counts
    // them from 1. Both count columns from 0. (Read off what their compilers write.)
    var fromZero = typeof loc.char === 'number';
    var name = String(loc.file)
      .split(/[\\/]/)
      .pop()
      .replace(/\.svelte$/, '');
    return {
      components: name ? [name] : [],
      file: loc.file,
      line: typeof loc.line === 'number' ? loc.line + (fromZero ? 1 : 0) : null,
      column: typeof loc.column === 'number' ? loc.column + 1 : null,
    };
  }

  /** What one element says of where it was written: a framework's note and a build plugin's attribute. */
  function ownTrace(node, known) {
    var said = known ? known.get(node) : null;
    if (said) return said;
    var react = reactTrace(node);
    said = {
      framework: react || vueTrace(node) || svelteTrace(node),
      written: attributeTrace(node),
      from: react ? 'react' : node.__svelte_meta ? 'svelte' : 'vue',
    };
    if (known) known.set(node, said);
    return said;
  }

  /**
   * Where an element was written, as far as the page says. Nothing is made up: a framework
   * that leaves no trace gives no file, and a file found on an element further out is marked as such.
   * `known`, when given, keeps what each element said, for many elements asked at once.
   */
  function traceOf(el, known) {
    var trace = { components: [], file: null, line: null, column: null, from: null, nearby: false };
    var steps = 0;
    for (var node = el; node && node.nodeType === 1 && steps < 25; node = node.parentElement, steps++) {
      var own = node === el;
      var said = ownTrace(node, known);
      var framework = said.framework;
      if (framework && !trace.components.length) trace.components = framework.components || [];
      var written = said.written;
      var found = written || (framework && framework.file ? framework : null);
      if (found) {
        trace.file = found.file;
        trace.line = found.line || null;
        trace.column = found.column || null;
        trace.from = written ? 'attribute' : said.from;
        // Vue names the file of the component an element belongs to, which is its place however deep the element is.
        trace.nearby = !own && trace.from !== 'vue';
        if (written && written.component && !trace.components.length) trace.components = [written.component];
        break;
      }
    }
    return trace;
  }

  // ---------- describing an element ----------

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
    if (!text && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) text = el.getAttribute('placeholder') || '';
    if (!text) text = el.innerText || el.textContent || '';
    text = String(text).replace(/\s+/g, ' ').trim();
    return text.length > 80 ? text.slice(0, 79) + '…' : text;
  }

  function describe(el) {
    var rect = el.getBoundingClientRect();
    var trace = traceOf(el);
    var classes = typeof el.className === 'string' ? el.className.split(/\s+/).filter(Boolean).slice(0, 3) : [];
    return {
      tag: el.tagName.toLowerCase(),
      id: el.id || null,
      classes: classes,
      role: el.getAttribute('role'),
      text: shortText(el),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
      selector: selectorOf(el),
      components: trace.components,
      file: trace.file,
      line: trace.line,
      column: trace.column,
      from: trace.from,
      nearby: trace.nearby,
    };
  }

  /** The short name drawn next to an element: its component when known, else its tag. */
  function nameOf(about) {
    var name = about.components.length
      ? about.components[about.components.length - 1]
      : about.tag + (about.id ? '#' + about.id : about.classes.length ? '.' + about.classes[0] : '');
    if (about.file && !about.nearby) {
      name += ' · ' + String(about.file).split(/[\\/]/).pop() + (about.line ? ':' + about.line : '');
    }
    return name;
  }

  // ---------- what is drawn over the page ----------

  var overlayHost = null;
  var overlay = null;
  var parts = {};

  function px(value) {
    return Math.round(value) + 'px';
  }

  /** Our own layer over the page, apart from the page's styles. Made the first time it is needed. */
  function ensureOverlay() {
    if (overlayHost && overlayHost.isConnected) return;
    overlayHost = document.createElement('div');
    overlayHost.setAttribute('data-ae-preview', '');
    overlayHost.style.cssText =
      'all: initial; position: fixed; left: 0; top: 0; width: 100%; height: 100%; z-index: 2147483647; pointer-events: none;';
    overlay = overlayHost.attachShadow ? overlayHost.attachShadow({ mode: 'open' }) : overlayHost;
    // Styles are set through the element, not written as attributes: a page with a strict
    // content policy forbids the second and allows the first.
    var fill = 'position: fixed; left: 0; top: 0; width: 100%; height: 100%;';
    var box = 'position: fixed; display: none; box-sizing: border-box; pointer-events: none;';
    var label =
      'position: fixed; display: none; padding: 2px 8px; border-radius: 4px; color: #fff; white-space: nowrap; ' +
      'font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; max-width: 90vw; overflow: hidden; ' +
      'text-overflow: ellipsis; pointer-events: none;';
    function make(id, css, tag) {
      var el = tag ? document.createElementNS(SVG, tag) : document.createElement('div');
      el.setAttribute('id', id);
      el.style.cssText = css;
      parts[id] = el;
      return el;
    }
    overlay.appendChild(make('catch', fill + ' display: none; pointer-events: auto;'));
    overlay
      .appendChild(make('ink', fill + ' overflow: visible; pointer-events: none;', 'svg'))
      .appendChild(make('strokes', '', 'g'));
    overlay.appendChild(make('badges', 'position: fixed; left: 0; top: 0; pointer-events: none;'));
    overlay.appendChild(make('speed', 'position: fixed; left: 0; top: 0; pointer-events: none;'));
    overlay.appendChild(make('seo', 'position: fixed; left: 0; top: 0; pointer-events: none;'));
    overlay.appendChild(make('mark', box));
    overlay.appendChild(make('mark-label', label + ' background: ' + BLUE + ';'));
    overlay.appendChild(make('hover', box + ' outline: 2px solid ' + BLUE + '; background: rgba(31, 111, 235, 0.10);'));
    overlay.appendChild(make('hover-label', label + ' background: #0B0D10;'));
    parts['catch'].addEventListener('mousemove', onCatchMove);
    parts['catch'].addEventListener('mouseleave', clearHover);
    parts['catch'].addEventListener('click', onCatchClick);
    parts['catch'].addEventListener('pointerdown', onDrawStart);
    parts['catch'].addEventListener('pointermove', onDrawMove);
    parts['catch'].addEventListener('pointerup', onDrawEnd);
    parts['catch'].addEventListener('pointercancel', onDrawEnd);
    document.documentElement.appendChild(overlayHost);
    showTool();
  }

  /** A page that draws its whole document anew can drop our layer with the rest. It is put back. */
  function keepOverlay() {
    if (!overlayHost || overlayHost.isConnected || !document.documentElement) return;
    var marking = (speedShown && speedMarks.length) || (seoShown && seoMarks.length);
    if (tool === 'none' && !markSpec && !ink.length && !marking) return;
    document.documentElement.appendChild(overlayHost);
  }

  /** Puts a box of ours exactly over an element, and a label under it (above, when there is no room under). */
  function place(box, label, el) {
    var rect = el.getBoundingClientRect();
    box.style.display = 'block';
    box.style.left = px(rect.left);
    box.style.top = px(rect.top);
    box.style.width = px(rect.width);
    box.style.height = px(rect.height);
    if (!label) return;
    label.style.display = 'block';
    var height = label.offsetHeight || 22;
    var under = rect.bottom + 8;
    var top = under + height > window.innerHeight ? Math.max(0, rect.top - height - 8) : under;
    label.style.left = px(Math.max(0, Math.min(rect.left, window.innerWidth - label.offsetWidth)));
    label.style.top = px(top);
  }

  /** The element of the page at a point of the window, looking through our own layer. */
  function elementAt(x, y) {
    var stack = document.elementsFromPoint ? document.elementsFromPoint(x, y) : [document.elementFromPoint(x, y)];
    for (var index = 0; index < stack.length; index++) {
      if (stack[index] && stack[index] !== overlayHost) return stack[index];
    }
    return null;
  }

  // ---------- picking an element ----------

  var tool = 'none';
  var hovered = null;
  /** The element this frame shows as picked, and whether it was picked here or in another frame. */
  var marked = null;
  var markSpec = null;

  function setTool(next) {
    next = next === 'pick' || next === 'draw' ? next : 'none';
    if (next === tool) return;
    tool = next;
    if (tool !== 'none') ensureOverlay();
    showTool();
    clearHover();
  }

  /** Lays the layer that catches the pointer over the page while a tool is on, and takes it off after. */
  function showTool() {
    if (!overlayHost) return;
    parts['catch'].style.display = tool === 'none' ? 'none' : 'block';
    parts['catch'].style.cursor = 'crosshair';
    // A finger scrolls the page while picking, and draws while drawing.
    parts['catch'].style.touchAction = tool === 'draw' ? 'none' : 'auto';
  }

  function clearHover() {
    hovered = null;
    if (!overlayHost) return;
    parts.hover.style.display = 'none';
    parts['hover-label'].style.display = 'none';
  }

  function onCatchMove(event) {
    if (tool !== 'pick') return;
    var el = elementAt(event.clientX, event.clientY);
    if (!el || el === hovered) return;
    hovered = el;
    var about = describe(el);
    parts['hover-label'].textContent = nameOf(about) + '  ' + about.width + ' × ' + about.height;
    place(parts.hover, parts['hover-label'], el);
  }

  function onCatchClick(event) {
    if (tool !== 'pick') return;
    event.preventDefault();
    event.stopPropagation();
    var el = elementAt(event.clientX, event.clientY);
    if (el) pick(el);
  }

  function pick(el) {
    clearHover();
    say('picked', { element: describe(el) });
  }

  function pickParent() {
    if (marked && marked.parentElement && marked !== document.documentElement) pick(marked.parentElement);
  }

  /** Shows the picked element: `mark` is `{ selector, own, label }`, or null to show none. */
  function setMark(mark) {
    markSpec = mark || null;
    marked = null;
    if (!markSpec) {
      if (overlayHost) {
        parts.mark.style.display = 'none';
        parts['mark-label'].style.display = 'none';
      }
      return;
    }
    ensureOverlay();
    drawMark(true);
  }

  var lastFound = null;
  function drawMark(tell) {
    if (!markSpec || !overlayHost) return;
    var el = null;
    try {
      el = document.querySelector(markSpec.selector);
    } catch (error) {
      el = null;
    }
    if (el !== marked || tell) {
      marked = el;
      var found = Boolean(el);
      if (tell || found !== lastFound) say('marked', { selector: markSpec.selector, found: found });
      lastFound = found;
    }
    if (!el) {
      parts.mark.style.display = 'none';
      parts['mark-label'].style.display = 'none';
      return;
    }
    // Picked here: a solid line. The same element on another width: a dashed one.
    parts.mark.style.outline = '3px ' + (markSpec.own ? 'solid ' : 'dashed ') + BLUE;
    parts.mark.style.outlineOffset = '3px';
    parts['mark-label'].textContent = markSpec.own ? markSpec.label || nameOf(describe(el)) : 'the same element here';
    place(parts.mark, parts['mark-label'], el);
  }

  // ---------- what a measurement of the page's speed named ----------
  //
  // The speed of a page is measured in a browser of its own (the frames of the Preview cannot
  // give those numbers in every engine), which names the elements it is about by a selector made
  // as `selectorOf` makes one. Here they are looked for in this frame: to say where each was
  // written, as for a picked element, and to outline them when the user asks to see them.

  /** The elements to show: `{ selector, kind, label }`, with `kind` 'largest' or 'moved'. */
  var speedMarks = [];
  var speedShown = false;
  var MOST_SPEED = 12;

  function speedElement(mark) {
    try {
      return document.querySelector(mark.selector);
    } catch (error) {
      return null;
    }
  }

  /** The number of the question the interface asked last, to answer under; and what it was last told. */
  var speedAsked = null;
  var speedTold = '';

  function setSpeed(id, marks, show) {
    speedMarks = marks
      .filter(function (mark) {
        return mark && typeof mark.selector === 'string' && mark.selector;
      })
      .slice(0, MOST_SPEED);
    speedShown = show;
    speedAsked = id;
    if (speedShown && speedMarks.length) ensureOverlay();
    drawSpeed();
    tellSpeed(true);
  }

  /**
   * Says which of the named elements this page has, and where each was written. Said when asked,
   * and again whenever the answer changes: a page is asked as soon as its script runs, which is
   * before it has drawn anything, and an app that builds itself in the browser adds its elements later still.
   */
  function tellSpeed(asked) {
    if (speedAsked === null) return;
    var elements = speedMarks.map(speedElement);
    var has = elements
      .map(function (el) {
        return el ? '1' : '0';
      })
      .join('');
    if (!asked && has === speedTold) return;
    speedTold = has;
    var found = speedMarks.map(function (mark, index) {
      var el = elements[index];
      return { selector: mark.selector, found: Boolean(el), element: el ? describe(el) : null };
    });
    say('speed', { id: speedAsked, found: found });
  }

  /** Outlines the named elements, each with what it is in words: a colour alone says nothing to some. */
  function drawSpeed() {
    if (!overlayHost) return;
    var layer = parts.speed;
    var wanted = speedShown ? speedMarks : [];
    // Two parts for each mark, a box and its label, made once and moved after that.
    while (layer.childNodes.length > wanted.length * 2) layer.removeChild(layer.lastChild);
    while (layer.childNodes.length < wanted.length * 2) {
      var part = document.createElement('div');
      var isLabel = layer.childNodes.length % 2 === 1;
      part.style.cssText = isLabel
        ? 'position: fixed; display: none; padding: 2px 8px; border-radius: 4px; color: #fff; white-space: nowrap; ' +
          'font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; max-width: 90vw; overflow: hidden; ' +
          'text-overflow: ellipsis; pointer-events: none;'
        : 'position: fixed; display: none; box-sizing: border-box; pointer-events: none;';
      layer.appendChild(part);
    }
    wanted.forEach(function (mark, index) {
      var box = layer.childNodes[index * 2];
      var label = layer.childNodes[index * 2 + 1];
      var el = speedElement(mark);
      if (!el) {
        box.style.display = 'none';
        label.style.display = 'none';
        return;
      }
      var colour = mark.kind === 'largest' ? PURPLE : ORANGE;
      box.setAttribute('data-speed', mark.kind === 'largest' ? 'largest' : 'moved');
      // The largest thing: a solid line. What moved: a dashed one.
      box.style.outline = '3px ' + (mark.kind === 'largest' ? 'solid ' : 'dashed ') + colour;
      box.style.outlineOffset = '2px';
      label.style.background = colour;
      label.textContent = String(mark.label || '').slice(0, 80);
      place(box, label, el);
    });
  }

  // ---------- the findings of the SEO check, on the page ----------
  //
  // The SEO check reads the page as it stands and numbers what it finds. A finding about an
  // element of the page is shown on that element, in every frame, with the number it has in the
  // list; the core names the element by a selector the page made as `selectorOf` makes one. What
  // is about the page as a whole (no title, no language) stands in the frame's top right corner.
  // A number pressed here picks the finding in the list, and one picked there is brought into sight.

  /** The findings to show: `{ n, selector, level, label }`, `selector` null for what is about the whole page. */
  var seoMarks = [];
  var seoShown = false;
  /** The number of the finding picked in the list, and the last one brought into sight here. */
  var seoChosen = null;
  var seoBrought = null;
  var MOST_SEO = 60;

  function setSeo(marks, show, chosen) {
    seoMarks = marks
      .filter(function (mark) {
        return mark && typeof mark.n === 'number' && mark.n > 0;
      })
      .slice(0, MOST_SEO);
    seoShown = show;
    seoChosen = typeof chosen === 'number' ? chosen : null;
    if (seoChosen === null) seoBrought = null;
    if (seoShown && seoMarks.length) ensureOverlay();
    buildSeo();
    drawSeo();
    bringSeo();
  }

  function seoElement(mark) {
    if (typeof mark.selector !== 'string' || !mark.selector) return null;
    try {
      return document.querySelector(mark.selector);
    } catch (error) {
      return null;
    }
  }

  /** A number to press: picks its finding in the list. Out of the page's own order of focus: the list has the keys. */
  function seoBadge(mark) {
    var badge = document.createElement('button');
    badge.type = 'button';
    badge.tabIndex = -1;
    badge.setAttribute('data-seo-n', String(mark.n));
    badge.setAttribute('aria-label', 'SEO finding ' + mark.n);
    badge.title = mark.n + ' · ' + String(mark.label || '').slice(0, 160);
    badge.textContent = String(mark.n);
    var colour = mark.level === 'error' ? RED : AMBER;
    var chosen = mark.n === seoChosen;
    badge.style.cssText =
      'all: initial; box-sizing: border-box; min-width: 20px; height: 20px; padding: 0 5px; border-radius: 10px; ' +
      'background: ' +
      colour +
      '; color: #fff; font: 700 11px/20px system-ui, -apple-system, sans-serif; text-align: center; ' +
      'cursor: pointer; pointer-events: auto; box-shadow: ' +
      (chosen ? '0 0 0 2px #fff, 0 0 0 4px ' + colour : '0 0 0 1.5px #fff') +
      ';';
    badge.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      say('seo-picked', { n: mark.n });
    });
    return badge;
  }

  /** Makes the marks anew: a box and a number for each finding about an element, and the corner for the rest. */
  function buildSeo() {
    if (!overlayHost) return;
    var layer = parts.seo;
    layer.textContent = '';
    if (!seoShown) return;
    var corner = document.createElement('div');
    corner.setAttribute('data-seo-corner', '');
    corner.style.cssText =
      'position: fixed; top: 8px; right: 8px; display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 4px; ' +
      'max-width: 60vw; pointer-events: none;';
    seoMarks.forEach(function (mark) {
      if (typeof mark.selector !== 'string' || !mark.selector) {
        corner.appendChild(seoBadge(mark));
        return;
      }
      var colour = mark.level === 'error' ? RED : AMBER;
      var chosen = mark.n === seoChosen;
      var box = document.createElement('div');
      box.setAttribute('data-seo-box', String(mark.n));
      if (chosen) box.setAttribute('data-chosen', '');
      box.style.cssText =
        'position: fixed; display: none; box-sizing: border-box; pointer-events: none; outline: ' +
        (chosen ? '3px solid ' : '2px dashed ') +
        colour +
        '; outline-offset: 2px;';
      var badge = seoBadge(mark);
      badge.style.position = 'fixed';
      badge.style.display = 'none';
      layer.appendChild(box);
      layer.appendChild(badge);
    });
    if (corner.childNodes.length) layer.appendChild(corner);
  }

  /** Puts each box over its element, and its number on the box's top right corner, as this frame has them. */
  function drawSeo() {
    if (!overlayHost || !seoShown) return;
    var layer = parts.seo;
    seoMarks.forEach(function (mark) {
      if (typeof mark.selector !== 'string' || !mark.selector) return;
      var box = layer.querySelector('[data-seo-box="' + mark.n + '"]');
      var badge = layer.querySelector('[data-seo-n="' + mark.n + '"]');
      if (!box || !badge) return;
      var el = seoElement(mark);
      var rect = el ? el.getBoundingClientRect() : null;
      // An element this frame does not have, or does not show, has nothing to point at.
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        box.style.display = 'none';
        badge.style.display = 'none';
        return;
      }
      box.style.display = 'block';
      box.style.left = px(rect.left);
      box.style.top = px(rect.top);
      box.style.width = px(rect.width);
      box.style.height = px(rect.height);
      badge.style.display = 'block';
      var width = badge.offsetWidth || 20;
      badge.style.left = px(Math.max(2, Math.min(rect.right - width / 2, window.innerWidth - width - 2)));
      badge.style.top = px(Math.max(2, Math.min(rect.top - 10, window.innerHeight - 22)));
    });
  }

  /** Brings the element of the finding picked in the list into sight, once for each pick. */
  function bringSeo() {
    if (!seoShown || seoChosen === null || seoChosen === seoBrought) return;
    var mark = null;
    seoMarks.forEach(function (one) {
      if (one.n === seoChosen) mark = one;
    });
    if (!mark) return;
    if (typeof mark.selector !== 'string' || !mark.selector) {
      seoBrought = seoChosen;
      return;
    }
    var el = seoElement(mark);
    if (!el) return;
    seoBrought = seoChosen;
    var rect = el.getBoundingClientRect();
    var inSight =
      rect.top >= 0 && rect.bottom <= window.innerHeight && rect.left >= 0 && rect.right <= window.innerWidth;
    if (!inSight && el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'nearest' });
    drawSeo();
  }

  // The page scrolls, grows and changes under the marks; they follow.
  window.addEventListener(
    'scroll',
    function () {
      drawMark(false);
      drawSpeed();
      drawSeo();
      placeInk();
      clearHover();
    },
    true,
  );
  window.addEventListener('resize', function () {
    drawMark(false);
    drawSpeed();
    drawSeo();
    placeInk();
  });
  setInterval(function () {
    keepOverlay();
    drawMark(false);
    drawSpeed();
    tellSpeed(false);
    drawSeo();
    bringSeo();
  }, 400);

  window.addEventListener(
    'keydown',
    function (event) {
      if (event.key === 'Escape' && tool !== 'none') say('escape', {});
    },
    true,
  );

  // ---------- drawing on the page ----------

  /** The marks drawn in this frame: `{ n, d }`, with `d` a path in the page's own coordinates. */
  var ink = [];
  var drawing = null;
  var SVG = 'http://www.w3.org/2000/svg';

  function scrollLeft() {
    return window.pageXOffset || document.documentElement.scrollLeft || 0;
  }
  function scrollTop() {
    return window.pageYOffset || document.documentElement.scrollTop || 0;
  }

  /** Keeps the drawings on the part of the page they were drawn on while the page scrolls. */
  function placeInk() {
    if (!overlayHost) return;
    parts.strokes.setAttribute('transform', 'translate(' + -scrollLeft() + ' ' + -scrollTop() + ')');
    parts.badges.style.transform = 'translate(' + -scrollLeft() + 'px, ' + -scrollTop() + 'px)';
  }

  function boxOf(points) {
    var box = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
    points.forEach(function (point) {
      box.left = Math.min(box.left, point[0]);
      box.top = Math.min(box.top, point[1]);
      box.right = Math.max(box.right, point[0]);
      box.bottom = Math.max(box.bottom, point[1]);
    });
    return box;
  }

  function pathOf(points) {
    return points
      .map(function (point, index) {
        return (index ? 'L' : 'M') + Math.round(point[0]) + ' ' + Math.round(point[1]);
      })
      .join(' ');
  }

  function pointsOf(d) {
    var numbers = String(d).match(/-?\d+(\.\d+)?/g) || [];
    var points = [];
    for (var index = 0; index + 1 < numbers.length; index += 2)
      points.push([Number(numbers[index]), Number(numbers[index + 1])]);
    return points;
  }

  function strokeElement(d) {
    var path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', d);
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', RED);
    path.setAttribute('stroke-width', '3');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    return path;
  }

  /** Shows exactly these drawings. The interface keeps them, so they survive a reload of the page. */
  function setInk(next) {
    ink = next.filter(function (stroke) {
      return stroke && typeof stroke.d === 'string';
    });
    if (!ink.length && !overlayHost) return;
    ensureOverlay();
    parts.strokes.textContent = '';
    parts.badges.textContent = '';
    ink.forEach(function (stroke) {
      parts.strokes.appendChild(strokeElement(stroke.d));
      var box = boxOf(pointsOf(stroke.d));
      var badge = document.createElement('span');
      badge.textContent = String(stroke.n);
      badge.style.cssText =
        'position: absolute; width: 22px; height: 22px; border-radius: 50%; background: ' +
        RED +
        '; color: #fff; ' +
        'font: 700 12px/22px system-ui, sans-serif; text-align: center; left: ' +
        px(box.right - 8) +
        '; top: ' +
        px(box.top - 14) +
        ';';
      parts.badges.appendChild(badge);
    });
    placeInk();
  }

  function onDrawStart(event) {
    if (tool !== 'draw' || event.button > 0) return;
    event.preventDefault();
    var point = [event.clientX + scrollLeft(), event.clientY + scrollTop()];
    drawing = { points: [point], path: strokeElement(pathOf([point])) };
    parts.strokes.appendChild(drawing.path);
    placeInk();
    try {
      parts['catch'].setPointerCapture(event.pointerId);
    } catch (error) {
      // Without capture a stroke simply ends at the edge of the frame.
    }
  }

  function onDrawMove(event) {
    if (!drawing) return;
    drawing.points.push([event.clientX + scrollLeft(), event.clientY + scrollTop()]);
    drawing.path.setAttribute('d', pathOf(drawing.points));
  }

  function onDrawEnd() {
    if (!drawing) return;
    var done = drawing;
    drawing = null;
    var box = boxOf(done.points);
    // A click without a stroke is not a drawing.
    if (box.right - box.left < 6 && box.bottom - box.top < 6) {
      if (done.path.parentNode) done.path.parentNode.removeChild(done.path);
      return;
    }
    // The interface numbers the drawing and sends back the whole set, which redraws them all.
    if (done.path.parentNode) done.path.parentNode.removeChild(done.path);
    say('drawn', {
      d: pathOf(done.points),
      box: {
        left: Math.round(box.left),
        top: Math.round(box.top),
        width: Math.round(box.right - box.left),
        height: Math.round(box.bottom - box.top),
      },
      element: describeAround(box),
    });
  }

  /**
   * The element a drawing is around: the one under its middle, widened to the largest
   * element that still fits inside the drawing (with a little room, for a loose circle).
   */
  function describeAround(box) {
    var x = (box.left + box.right) / 2 - scrollLeft();
    var y = (box.top + box.bottom) / 2 - scrollTop();
    var el = elementAt(
      Math.max(0, Math.min(x, window.innerWidth - 1)),
      Math.max(0, Math.min(y, window.innerHeight - 1)),
    );
    if (!el) return null;
    var roomX = Math.max(12, (box.right - box.left) * 0.15);
    var roomY = Math.max(12, (box.bottom - box.top) * 0.15);
    function fits(node) {
      var rect = node.getBoundingClientRect();
      return (
        rect.left + scrollLeft() >= box.left - roomX &&
        rect.right + scrollLeft() <= box.right + roomX &&
        rect.top + scrollTop() >= box.top - roomY &&
        rect.bottom + scrollTop() <= box.bottom + roomY
      );
    }
    while (el.parentElement && el.parentElement !== document.documentElement && fits(el.parentElement))
      el = el.parentElement;
    return describe(el);
  }

  // ---------- the mirror: what is done in one frame is done in the others ----------
  //
  // One frame leads. A click there, what is typed into a field, a box ticked, a choice made, a form
  // sent and a move to another page of the app are told to the interface, which has every frame
  // that follows do the same. The element is found again by what it is (its id, its test id, its
  // label, its role and name), never by where it stands on the screen: the frames have other widths.
  // A frame that follows tells nothing of its own, and nothing it repeats is told back.

  // mirror-kit:start
  /**
   * How an element is described in one frame and found again in another. Plain functions of
   * elements, without the window: the tests of the interface run them on elements of their own.
   */
  function aeMirrorKit() {
    var MAX_TEXT = 80;
    /** Elements whose own id says nothing lasting: frameworks number them as they are made. */
    var MADE_ID = /[:\s]|^\d|^(radix|headlessui|mui|rc|react-aria|ember|ext|downshift|mantine|chakra)[-_]/i;
    var CONTEXTS = /^(section|article|form|fieldset|li|tr|dialog|details)$/;
    var CONTEXT_ROLES = /^(group|dialog|listitem|row|region|tabpanel|form)$/;

    function attr(el, name) {
      var value = el && el.getAttribute ? el.getAttribute(name) : null;
      return value === null || value === undefined ? '' : String(value);
    }
    function squash(text) {
      return String(text || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, MAX_TEXT);
    }
    function tagOf(el) {
      return String((el && el.tagName) || '').toLowerCase();
    }
    function roleOf(el) {
      var own = attr(el, 'role').split(' ')[0];
      if (own) return own;
      var tag = tagOf(el);
      var type = attr(el, 'type').toLowerCase();
      if (tag === 'a') return attr(el, 'href') ? 'link' : '';
      if (tag === 'button' || tag === 'summary') return 'button';
      if (tag === 'select') return 'combobox';
      if (tag === 'textarea') return 'textbox';
      if (tag === 'input') {
        if (type === 'checkbox' || type === 'radio') return type;
        if (/^(submit|button|reset|image)$/.test(type)) return 'button';
        if (type === 'range') return 'slider';
        if (type === 'hidden') return '';
        return 'textbox';
      }
      if (/^h[1-6]$/.test(tag)) return 'heading';
      return '';
    }
    function nameOf(el) {
      var label = squash(attr(el, 'aria-label'));
      if (label) return label;
      var tag = tagOf(el);
      if (tag === 'input' || tag === 'textarea' || tag === 'select') {
        var labels = el.labels;
        if (labels && labels.length) return squash(labels[0].textContent);
        if (/^(submit|button|reset)$/.test(attr(el, 'type').toLowerCase())) return squash(attr(el, 'value'));
        return squash(attr(el, 'placeholder') || attr(el, 'title'));
      }
      return squash(el.textContent) || squash(attr(el, 'title')) || squash(attr(el, 'alt'));
    }
    function testIdOf(el) {
      return attr(el, 'data-testid') || attr(el, 'data-test-id') || attr(el, 'data-test') || attr(el, 'data-cy');
    }
    function idOf(el) {
      var id = attr(el, 'id');
      return id && !MADE_ID.test(id) ? id : '';
    }
    /** The name of what an element stands in: the nearest part around it with a label, or with a heading of its own. */
    function contextOf(el) {
      var at = el && el.parentElement;
      for (var depth = 0; at && depth < 12; at = at.parentElement, depth++) {
        var named = squash(attr(at, 'aria-label'));
        if (named) return named;
        if (CONTEXTS.test(tagOf(at)) || CONTEXT_ROLES.test(attr(at, 'role'))) {
          var head = at.querySelector ? at.querySelector('legend, h1, h2, h3, h4, h5, h6, [role="heading"]') : null;
          var said = head && head !== el ? squash(head.textContent) : '';
          if (said) return said;
        }
      }
      return '';
    }

    /** The ways an element is looked for, the surest first. Each gives the elements of a list that it fits. */
    var WAYS = {
      testid: function (desc, list) {
        return desc.testid
          ? list.filter(function (el) {
              return testIdOf(el) === desc.testid;
            })
          : [];
      },
      label: function (desc, list) {
        return desc.label
          ? list.filter(function (el) {
              return squash(attr(el, 'aria-label')) === desc.label && (!desc.role || roleOf(el) === desc.role);
            })
          : [];
      },
      role: function (desc, list) {
        return desc.role && desc.name
          ? list.filter(function (el) {
              return roleOf(el) === desc.role && nameOf(el) === desc.name;
            })
          : [];
      },
      field: function (desc, list) {
        return desc.field
          ? list.filter(function (el) {
              return tagOf(el) === desc.tag && attr(el, 'name') === desc.field;
            })
          : [];
      },
    };
    var ORDER = ['testid', 'label', 'role', 'field'];

    /** Of several that fit, the ones in the same part of the page, when that narrows them. */
    function narrowed(found, context) {
      if (found.length < 2 || !context) return found;
      var same = found.filter(function (el) {
        return contextOf(el) === context;
      });
      return same.length > 0 ? same : found;
    }

    /**
     * What an element is, as another frame can find it: `list` is every element of its page that
     * could be acted on. `null` for an element that has nothing to be found by.
     */
    function describe(el, list) {
      var desc = {
        id: idOf(el),
        testid: testIdOf(el),
        label: squash(attr(el, 'aria-label')),
        role: roleOf(el),
        name: nameOf(el),
        tag: tagOf(el),
        field: attr(el, 'name'),
        context: contextOf(el),
        by: '',
        index: 0,
      };
      for (var i = 0; i < ORDER.length; i++) {
        var found = narrowed(WAYS[ORDER[i]](desc, list), desc.context);
        var at = found.indexOf(el);
        if (at >= 0) {
          desc.by = ORDER[i];
          desc.index = at;
          return desc;
        }
      }
      return desc.id ? desc : null;
    }

    /**
     * The element of this page a description names: `list` is every element that could be acted on,
     * `byId` finds one by its id. Gives `{ el }`, or `{ el: null, why }` in a few words.
     */
    function find(desc, list, byId) {
      if (!desc) return { el: null, why: 'nothing to find it by' };
      if (desc.id && byId) {
        var own = byId(desc.id);
        if (own && (!desc.role || roleOf(own) === desc.role)) return { el: own };
      }
      // The way it was told by first, then the others.
      var ways = desc.by ? [desc.by].concat(ORDER.filter(function (one) { return one !== desc.by; })) : ORDER;
      for (var i = 0; i < ways.length; i++) {
        var found = narrowed(WAYS[ways[i]](desc, list), desc.context);
        if (found.length === 0) continue;
        var index = ways[i] === desc.by ? Math.min(desc.index || 0, found.length - 1) : 0;
        return { el: found[index] };
      }
      return { el: null, why: 'no such ' + kindWord(desc.role) };
    }

    /** "button", "field", "link": an element as it is spoken of. */
    function kindWord(role) {
      if (role === 'textbox' || role === 'combobox' || role === 'slider') return 'field';
      if (role === 'checkbox') return 'box to tick';
      if (role === 'radio') return 'choice';
      if (role === 'link' || role === 'button' || role === 'tab' || role === 'heading') return role;
      if (role === 'menuitem' || role === 'option') return 'item';
      return 'element';
    }

    return { describe: describe, find: find, roleOf: roleOf, nameOf: nameOf, contextOf: contextOf, kindWord: kindWord };
  }
  // mirror-kit:end

  var mirrorKit = aeMirrorKit();
  /** 'lead' while this frame's actions are repeated in the others, 'follow' while it repeats theirs, else 'off'. */
  var mirrorRole = 'off';
  /**
   * Until when what happens in this frame is what a repeated action set off, not the person: it is
   * not told back. A frame that is made to lead is the person's from that moment.
   */
  var repeatingUntil = 0;
  var REPEAT_TAIL = 300;
  function repeating() {
    return Date.now() < repeatingUntil;
  }
  /** The element the last click was on, to tell the click that sends a form from a form sent by Enter. */
  var lastClick = null;
  var lastPath = window.location.pathname + window.location.search + window.location.hash;
  var ACTABLE =
    'a[href], button, input, select, textarea, summary, label, [role], [data-testid], [data-test-id], [data-test], [data-cy], [aria-label], [id], [onclick], [tabindex], [contenteditable="true"]';
  var CLICKABLE =
    'a[href], button, summary, label, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="option"], [role="switch"], [data-testid], [data-test-id], [data-test], [data-cy], [onclick]';

  function setMirror(role) {
    var next = role === 'lead' || role === 'follow' ? role : 'off';
    if (next === 'lead' && mirrorRole !== 'lead') repeatingUntil = 0;
    mirrorRole = next;
    lastPath = window.location.pathname + window.location.search + window.location.hash;
  }

  /** Every element of the page that could be acted on, without what we draw over it. */
  function actable() {
    var all = document.querySelectorAll(ACTABLE);
    var list = [];
    for (var i = 0; i < all.length && list.length < 4000; i++) {
      if (!all[i].closest('[data-ae-preview]')) list.push(all[i]);
    }
    return list;
  }

  function byId(id) {
    return document.getElementById(id);
  }

  /** Tells the interface what was done here, while this frame leads and a person did it. */
  function told(event, kind, el, extra) {
    if (mirrorRole !== 'lead' || repeating() || !event.isTrusted || tool !== 'none') return;
    if (!el || el.closest('[data-ae-preview]')) return;
    var target = mirrorKit.describe(el, actable());
    if (!target) return;
    var action = { kind: kind, target: target };
    for (var key in extra || {}) action[key] = extra[key];
    say('mirrored', { action: action });
  }

  /** A field that takes what is typed, rather than a press. */
  function isField(el) {
    var tag = el.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag !== 'INPUT') return false;
    return !/^(submit|button|reset|image)$/i.test(el.type || '');
  }

  document.addEventListener(
    'click',
    function (event) {
      var hit = event.target && event.target.closest ? event.target.closest(CLICKABLE) : null;
      if (!hit && event.target && event.target.nodeType === 1) hit = event.target;
      if (!hit) return;
      // A field takes what is typed, a box is ticked: those are told by what changed, not by the press.
      if (isField(hit)) return;
      // A label that ticks a box or puts the cursor in a field: what changes is told instead.
      if (hit.tagName === 'LABEL' && hit.control) return;
      lastClick = { el: hit, at: Date.now() };
      told(event, 'click', hit);
    },
    true,
  );
  document.addEventListener(
    'input',
    function (event) {
      var el = event.target;
      if (!el || !isField(el) || /^(checkbox|radio)$/i.test(el.type || '') || el.tagName === 'SELECT') return;
      told(event, 'input', el, { value: String(el.value).slice(0, 2000) });
    },
    true,
  );
  document.addEventListener(
    'change',
    function (event) {
      var el = event.target;
      if (!el || !isField(el)) return;
      if (/^(checkbox|radio)$/i.test(el.type || '')) told(event, 'check', el, { checked: el.checked === true });
      else if (el.tagName === 'SELECT') told(event, 'choose', el, { value: String(el.value).slice(0, 2000) });
    },
    true,
  );
  document.addEventListener(
    'submit',
    function (event) {
      var form = event.target;
      if (!form || form.tagName !== 'FORM') return;
      // Sent by a press on its button: that press is told already, and sends it in the other frames too.
      if (event.submitter && lastClick && lastClick.el === event.submitter && Date.now() - lastClick.at < 1000) return;
      told(event, 'submit', form);
    },
    true,
  );

  /** Another page of the app, reached without loading anew: told while this frame leads. */
  function moved() {
    var now = window.location.pathname + window.location.search + window.location.hash;
    if (now === lastPath) return;
    lastPath = now;
    if (mirrorRole !== 'lead' || repeating()) return;
    say('mirrored', { action: { kind: 'route', path: now } });
  }
  window.addEventListener('popstate', moved);
  window.addEventListener('hashchange', moved);
  ['pushState', 'replaceState'].forEach(function (name) {
    var own = history[name];
    if (typeof own !== 'function') return;
    history[name] = function () {
      var result = own.apply(this, arguments);
      try {
        moved();
      } catch (error) {
        // Only telling failed: the page moved as it asked.
      }
      return result;
    };
  });

  /** Sets a field's value the way typing does, so the page's own code (React's included) hears it. */
  function typeInto(el, value) {
    var kind = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement : el.tagName === 'SELECT' ? HTMLSelectElement : HTMLInputElement;
    var setter = Object.getOwnPropertyDescriptor(kind.prototype, 'value');
    if (setter && setter.set) setter.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  /** Does here what was done in the frame that leads, and says whether it could. */
  function repeat(seq, action) {
    if (mirrorRole !== 'follow' || !action) return;
    var answer = function (ok, why) {
      say('repeated', { seq: seq, ok: ok, why: why || null });
    };
    repeatingUntil = Date.now() + REPEAT_TAIL;
    try {
      if (action.kind === 'route') {
        var path = String(action.path || '');
        // A press repeated a moment ago may have brought this frame there already.
        setTimeout(function () {
          var now = window.location.pathname + window.location.search + window.location.hash;
          if (now !== path && path.charAt(0) === '/' && mirrorRole === 'follow') {
            repeatingUntil = Date.now() + REPEAT_TAIL;
            history.pushState(null, '', path);
            window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
            lastPath = path;
          }
          answer(true);
        }, 250);
        return;
      }
      var found = mirrorKit.find(action.target, actable(), byId);
      if (!found.el) {
        answer(false, found.why);
        return;
      }
      var el = found.el;
      if (el.disabled) {
        answer(false, 'the ' + mirrorKit.kindWord(action.target.role) + ' is turned off here');
        return;
      }
      if (action.kind === 'click') el.click();
      else if (action.kind === 'input' || action.kind === 'choose') {
        if (el.focus) el.focus({ preventScroll: true });
        typeInto(el, String(action.value == null ? '' : action.value));
      } else if (action.kind === 'check') {
        if (el.checked !== (action.checked === true)) el.click();
      } else if (action.kind === 'submit') {
        if (el.requestSubmit) el.requestSubmit();
        else el.submit();
      }
      answer(true);
    } catch (error) {
      answer(false, String((error && error.message) || error).slice(0, 120));
    } finally {
      // What the repeated action sets off a moment later (a move to another page) is not this frame's own.
      repeatingUntil = Date.now() + REPEAT_TAIL;
    }
  }

  // ---------- on a device: talking to the core ----------
  //
  // On a simulator or an emulator the page is opened through a relay of the core's own, which
  // serves this script told so. There is no window around it to talk to: it talks over a WebSocket
  // at the relay's own address, and the core hands it to the interface. Only the Mirror travels
  // that way: the theme is the device's own setting, and picking and drawing are the frames'.

  var coreSocket = null;
  var toCore = [];
  var FROM_CORE = { mirror: true, repeat: true, hello: true };

  function sayToTheCore(message) {
    if (coreSocket && coreSocket.readyState === 1) coreSocket.send(JSON.stringify(message));
    else if (toCore.length < 20) toCore.push(message);
  }

  function talkToTheCore() {
    var tries = 0;
    function connect() {
      var socket;
      try {
        socket = new WebSocket('ws://' + window.location.host + config.device.path);
      } catch (error) {
        return;
      }
      socket.onopen = function () {
        tries = 0;
        coreSocket = socket;
        var path = window.location.pathname + window.location.search + window.location.hash;
        socket.send(JSON.stringify({ source: FROM_PAGE, type: 'ready', path: path }));
        var waiting = toCore;
        toCore = [];
        waiting.forEach(sayToTheCore);
      };
      socket.onmessage = function (event) {
        var message;
        try {
          message = JSON.parse(event.data);
        } catch (error) {
          return;
        }
        if (!message || message.source !== FROM_INTERFACE || !FROM_CORE[message.type]) return;
        try {
          handle(message);
        } catch (error) {
          // Nothing to tell it to: the core hears only the Mirror.
        }
      };
      socket.onclose = function () {
        if (coreSocket === socket) coreSocket = null;
        // The core went away for a moment: asked again a few times, each time after a longer while.
        if (tries < 8) setTimeout(connect, Math.min(10000, 500 * Math.pow(2, tries++)));
      };
    }
    connect();
  }

  /**
   * A device draws more slowly than a frame next door: the element to repeat on is looked for a
   * while before it is said not to be there.
   */
  function repeatOnDevice(seq, action) {
    var until = Date.now() + (Number(config.device.wait) || 0);
    (function look() {
      var there = !action || action.kind === 'route' || mirrorKit.find(action.target, actable(), byId).el;
      if (there || Date.now() >= until || mirrorRole !== 'follow') repeat(seq, action);
      else setTimeout(look, 150);
    })();
  }

  // The first word: only that the script is here. Whoever frames the page learns nothing more
  // until it has shown itself to be the interface.
  if (onDevice) talkToTheCore();
  else window.parent.postMessage({ source: FROM_PAGE, type: 'ready' }, '*');
})(typeof AE_PREVIEW_CONFIG === 'object' && AE_PREVIEW_CONFIG ? AE_PREVIEW_CONFIG : { parents: [] });
