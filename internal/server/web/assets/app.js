/* ghome — single page navigation UI.
   No framework and no build step: the file is served straight from the Go
   binary. Everything is built with DOM APIs and textContent, never innerHTML,
   so a hostile nav.yaml cannot inject markup. */
(function () {
  'use strict';

  var POLL_INTERVAL = 60000;   // safety net when SSE is unavailable
  var RECONNECT_DELAY = 5000;  // after the SSE connection is closed
  var STALE_AFTER = 20000;     // refresh on tab focus if older than this
  var HEARTBEAT_TIMEOUT = 70000; // two server heartbeats (25s) plus slack
  var FETCH_TIMEOUT = 15000;   // a hung request must not hold the page forever
  var LOAD_RETRY_BASE = 3000;  // retry a failed/hung load with backoff
  var LOAD_RETRY_MAX = 60000;
  var PRIVATE_RECHECK_INTERVAL = 60000; // token verdicts expire on the server
  var HUE_COUNT = 10;
  var MAX_BANNER_ITEMS = 4;

  var els = {
    content: document.getElementById('content'),
    title: document.getElementById('siteTitle'),
    subtitle: document.getElementById('siteSubtitle'),
    logo: document.getElementById('brandLogo'),
    searchBar: document.getElementById('searchBar'),
    searchInput: document.getElementById('searchInput'),
    searchHint: document.getElementById('searchHint'),
    footer: document.getElementById('siteFooter'),
    meta: document.getElementById('metaLine'),
    toast: document.getElementById('toast'),
    themeToggle: document.getElementById('themeToggle'),
    themeSheet: document.getElementById('themeSheet'),
    banner: document.getElementById('banner'),
    healthPill: document.getElementById('healthPill'),
    healthDot: document.getElementById('healthDot'),
    healthText: document.getElementById('healthText'),
    pinned: document.getElementById('pinned'),
    pinnedRow: document.getElementById('pinnedRow'),
    lockToggle: document.getElementById('lockToggle'),
    unlockForm: document.getElementById('unlockForm'),
    unlockToken: document.getElementById('unlockToken'),
    unlockCancel: document.getElementById('unlockCancel')
  };

  var stateBox = document.getElementById('stateBox');
  var stateText = document.getElementById('stateText');
  var retryButton = document.getElementById('retryButton');
  var stateDetail = document.createElement('p');
  stateDetail.className = 'state-detail';
  stateDetail.hidden = true;
  stateBox.appendChild(stateDetail);

  // Groups live in a host we can swap in and out, so the state box survives a
  // re-render.
  var gridHost = document.createElement('div');
  els.content.replaceChildren(gridHost);

  var state = {
    config: null,
    status: { enabled: false, results: {} },
    query: '',
    onlyProblems: false,
    visible: [],      // rendered <a> nodes, in DOM order, pinned first
    selected: -1,
    dotNodes: [],     // { url, el } so status updates can patch in place
    renderedRev: null,
    renderedThemeRev: null,
    // Which enabled/disabled state the last full render used. Status arrives in
    // its own response, so it can be enabled after a render that drew no dots
    // (or disabled after one that did). Patching existing dot nodes cannot fix
    // either direction; the transition has to re-render.
    renderedStatusEnabled: null,
    // The private view is per request and deliberately not part of the
    // revision, so it needs a key of its own: unlocking changes the response
    // without moving meta.revision, and gating the redraw on the revision alone
    // then reports "unlocked" while the page stays locked.
    renderedViewKey: null,
    // Same reasoning for the warnings the banner shows: they can change while
    // the revision does not.
    renderedWarnings: null,
    // Bumped by every load(), so a response that arrives after a newer one can
    // be dropped instead of dragging the page back to a stale revision.
    loadSeq: 0,
    lastFetch: 0,
    // The last notification counter this page has acted on. hello/changed carry
    // it; comparing it on reconnect catches a changed stylesheet or probe result
    // that moved neither revision. The counter restarts with the process, which
    // is why hello also compares both revisions.
    serverChanges: null,
    pollTimer: null,
    source: null,
    reconnectTimer: null,
    watchdogTimer: null,
    toastTimer: null,
    loadRetryTimer: null,
    loadRetryDelay: 0,
    privateRecheckTimer: null
  };

  /* ---------- small helpers ---------- */

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function hostOf(rawURL) {
    try {
      var u = new URL(rawURL, window.location.href);
      return (u.protocol === 'http:' || u.protocol === 'https:') ? u.hostname : null;
    } catch (e) {
      return null;
    }
  }

  function isImageURL(value) {
    return /^https?:\/\//i.test(value) || /^data:image\//i.test(value) || value.charAt(0) === '/';
  }

  // A short, whitespace-free string is treated as a glyph (an emoji, usually).
  function isGlyph(value) {
    return value.length > 0 && !/\s/.test(value) && Array.from(value).length <= 4;
  }

  function avatarFor(name) {
    var text = (name || '?').trim();
    var h = 0;
    for (var i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) >>> 0;
    // Array.from keeps a surrogate pair (an emoji name, for example) intact;
    // charAt(0) would return half a code point and render a replacement glyph.
    var first = Array.from(text)[0] || '?';
    return el('span', 'link-icon avatar hue-' + (h % HUE_COUNT),
      first.toUpperCase() || '?');
  }

  // Icons normally come from our own /api/icon, which resolves and caches the
  // site's real icon server side. That is what makes hashed icon paths and
  // internal hosts without a /favicon.ico still show something.
  function iconFor(link, revision) {
    var icon = (link.icon || '').trim();

    if (icon && icon !== 'auto') {
      if (isImageURL(icon)) return imageIcon(link, icon);
      if (isGlyph(icon)) return el('span', 'link-icon', icon);
    }

    var host = hostOf(link.url);
    if (host) return imageIcon(link, iconEndpoint(host, revision));
    return avatarFor(link.name);
  }

  function iconEndpoint(host, revision) {
    return 'api/icon?h=' + encodeURIComponent(host) +
      '&v=' + encodeURIComponent((revision || '').slice(0, 12));
  }

  function imageIcon(link, src) {
    var box = el('span', 'link-icon');
    var img = el('img');
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    // Fall back to a letter avatar when nothing could be resolved.
    img.addEventListener('error', function () {
      if (box.parentNode) box.parentNode.replaceChild(avatarFor(link.name), box);
    });
    img.src = src;
    box.appendChild(img);
    return box;
  }

  function toast(message) {
    els.toast.textContent = message;
    els.toast.classList.add('show');
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () {
      els.toast.classList.remove('show');
    }, 2600);
  }

  function formatTime(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var now = new Date();
    var hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    if (d.toDateString() === now.toDateString()) return hm;
    return (d.getMonth() + 1) + '-' + d.getDate() + ' ' + hm;
  }

  /* ---------- state box ---------- */

  function showState(title, detail, canRetry) {
    stateText.textContent = title;
    stateDetail.textContent = detail || '';
    stateDetail.hidden = !detail;
    retryButton.hidden = !canRetry;
    els.content.replaceChildren(stateBox);
  }

  function hideState() {
    if (gridHost.parentNode !== els.content) els.content.replaceChildren(gridHost);
  }

  // A skeleton grid reads as "content is coming" far better than a lone
  // spinner, and it costs nothing.
  function renderSkeletons() {
    var grid = el('div', 'skeleton-grid');
    for (var i = 0; i < 6; i++) {
      var card = el('div', 'skeleton-card');
      card.appendChild(el('div', 'sk-line sk-head'));
      for (var j = 0; j < 3; j++) {
        card.appendChild(el('div', 'sk-line' + (j === 2 ? ' sk-short' : '')));
      }
      grid.appendChild(card);
    }
    gridHost.replaceChildren(grid);
    hideState();
  }

  /* ---------- status ---------- */

  function statusFor(url) {
    if (!state.status || !state.status.enabled) return null;
    return (state.status.results || {})[url] || null;
  }

  function statusState(url) {
    var result = statusFor(url);
    if (result && result.state) return result.state;
    return state.status && state.status.enabled ? 'checking' : null;
  }

  // A target nobody has probed yet arrives as a zero Go time, which is a
  // truthy string: "0001-01-01T00:00:00Z". Treating that as a check time would
  // have every unprobed service claim it was checked in the year 1.
  function realTime(iso) {
    if (!iso) return false;
    var d = new Date(iso);
    return !isNaN(d.getTime()) && d.getFullYear() > 2000;
  }

  // How many distinct services will get a result at all. Missing results are
  // not in the count, so a denominator built from them would report "9/9 在线"
  // while three targets had never answered.
  function targetCount() {
    var cfg = state.config;
    if (!cfg || !cfg.groups) return 0;
    var seen = {}, n = 0;
    cfg.groups.forEach(function (group) {
      (group.links || []).forEach(function (link) {
        if (!probeable(link) || seen[link.url]) return;
        seen[link.url] = true;
        n++;
      });
    });
    return n;
  }

  function statusTitle(url) {
    var result = statusFor(url);
    if (!result) return state.status.enabled ? '正在探测…' : '';
    var parts = [];
    if (result.state === 'up') parts.push('在线');
    else if (result.state === 'down') parts.push('无法访问');
    else parts.push('状态未知');
    // undefined guards are for code/latency: omitted JSON fields, or a failure
    // that happened before either was known.
    if (typeof result.code === 'number') parts.push('HTTP ' + result.code);
    if (result.latencyMs) parts.push(result.latencyMs + ' ms');
    if (result.error) parts.push(result.error);
    if (realTime(result.checkedAt)) parts.push('探测于 ' + formatTime(result.checkedAt));
    return parts.join(' · ');
  }

  function renderHealthPill() {
    var enabled = !!(state.status && state.status.enabled);
    els.healthPill.hidden = !enabled;
    if (!enabled) return;

    var results = state.status.results || {};
    var total = 0, up = 0, down = 0;
    Object.keys(results).forEach(function (url) {
      total++;
      if (results[url].state === 'up') up++;
      else if (results[url].state === 'down') down++;
    });
    // The denominator is every target the server will probe, not just the ones
    // with a result yet, or the first minute of a fresh page reads "全部正常".
    var known = Math.max(targetCount(), total);

    // Status can be enabled with nothing probeable (every link is ssh:, mailto:
    // or probe: false). Showing "探测中…" forever for a set that will never be
    // probed is worse than hiding an affordance that has nothing to say.
    if (known === 0) {
      els.healthPill.hidden = true;
      return;
    }

    var problems = known - up;
    els.healthText.textContent = total ? up + '/' + known + ' 在线' : '探测中…';
    els.healthDot.className = 'dot ' + (down > 0 ? 'down' : (problems > 0 ? 'unknown' : 'up'));
    els.healthPill.title = problems > 0
      ? problems + ' 个服务未在线，点击只看异常'
      : '全部正常，点击只看异常';
    els.healthPill.setAttribute('aria-pressed', state.onlyProblems ? 'true' : 'false');
  }

  // Status updates patch the existing dots instead of re-rendering, so a probe
  // round every minute does not disturb scroll position or selection.
  function applyStatus() {
    var enabled = !!(state.status && state.status.enabled);
    if (enabled !== state.renderedStatusEnabled) {
      // Status was enabled (or disabled) after the last full render. Existing
      // dots cannot be patched into existence or removed here: a status
      // response that failed during the first load used to leave the page with
      // no lights for good, because every later response found zero dotNodes
      // and the config revision had not moved.
      if (state.config) renderContent();
      renderHealthPill();
      return;
    }
    state.dotNodes.forEach(function (entry) {
      // A dot only exists when status is enabled (statusDot), and loading a
      // config with it disabled goes through render(), which drops them.
      entry.el.className = 'dot ' + statusState(entry.url);
      // Unconditional: clearing the title matters as much as setting it, or a
      // link keeps describing a state that no longer applies.
      entry.el.title = statusTitle(entry.url);
    });
    renderHealthPill();
    if (state.onlyProblems) renderContent();
  }

  /* ---------- rendering ---------- */

  function render() {
    var cfg = state.config;
    if (!cfg) return;
    renderHeader(cfg);
    renderLock();
    renderBanner(cfg);
    renderContent();
    renderHealthPill();
    renderMeta(cfg);
  }

  // The lock only appears when the config actually has private entries, so a nav
  // with none never grows a button that does nothing.
  function renderLock() {
    var view = (state.config && state.config.private) || null;
    if (!view || !view.total) {
      els.lockToggle.hidden = true;
      els.unlockForm.hidden = true;
      return;
    }
    els.lockToggle.hidden = false;
    els.lockToggle.classList.toggle('unlocked', !view.locked);
    els.lockToggle.title = view.locked
      ? '显示 ' + view.total + ' 个私密链接'
      : '已解锁 ' + view.total + ' 个私密链接，点此隐藏';
    if (!view.locked) els.unlockForm.hidden = true;
  }

  // The view's key changes with the token, so the redraw gate catches an
  // unlock by itself; forceRender covers the case where the server answers with
  // the same key (a token that turned out not to unlock anything) and the lock
  // state still has to be redrawn. The result says whether the view could be
  // fetched at all: "still locked" is only a refusal when the server answered.
  function reloadView() {
    return load({ notify: false, forceRender: true });
  }

  function wireUnlock() {
    els.lockToggle.addEventListener('click', function () {
      var view = state.config && state.config.private;
      if (view && !view.locked) {
        setStoredToken('');
        reloadView();
        return;
      }
      els.unlockForm.hidden = !els.unlockForm.hidden;
      if (!els.unlockForm.hidden) els.unlockToken.focus();
    });

    els.unlockCancel.addEventListener('click', function () {
      els.unlockForm.hidden = true;
    });

    els.unlockForm.addEventListener('submit', async function (event) {
      event.preventDefault();
      var value = els.unlockToken.value.trim();
      if (!value) return;

      setStoredToken(value);
      // The request reads the token back out of sessionStorage, so a browser
      // that refuses to keep it (private mode, storage disabled) would send no
      // token at all -- and the server answers "rejected" when there was
      // nothing to ask about, so the viewer is told their token is bad when it
      // was never sent. Say what actually happened instead.
      if (storedToken() !== value) {
        els.unlockToken.value = value;
        els.unlockForm.hidden = false;
        els.unlockToken.focus();
        toast('这个浏览器不允许保存令牌，无法解锁私密链接');
        return;
      }
      els.unlockToken.value = '';
      var answered = await reloadView();

      // reloadView() is false only when /api/nav could not be fetched at all.
      // The config still in hand is then the anonymous one from before the
      // token was pasted, whose check is "rejected" -- reading that as this
      // token's verdict deleted a good token on every network hiccup, which is
      // exactly what the "rejected vs unavailable" split exists to prevent.
      if (!answered) {
        els.unlockToken.value = value; // stored already; let the retry resubmit
        els.unlockForm.hidden = false;
        els.unlockToken.focus();
        toast('暂时无法确认令牌，请重试');
        return;
      }

      var view = (state.config && state.config.private) || null;
      // The server says why the tier stayed shut: "rejected" means the forge
      // answered and refused this token; "unavailable" means the check could
      // not be run at all. Treating the second as a refusal threw away a good
      // token whenever the forge hiccupped, and named the wrong cause.
      var check = view ? view.check : '';
      if (view && view.locked && check === 'rejected') {
        setStoredToken('');
        await reloadView();
        els.unlockForm.hidden = false;
        els.unlockToken.focus();
        toast('令牌被拒绝：它不能读取配置仓');
        return;
      }
      if (view && view.locked) {
        // Either the server could not check the token, or the request never got
        // an answer (restarting, network blip). Keep the token: making the user
        // re-paste a good one while debugging the wrong thing is worse.
        els.unlockForm.hidden = false;
        els.unlockToken.focus();
        toast(check === 'unavailable'
          ? '暂时无法确认令牌（配置仓不可达），请稍后重试'
          : '暂时无法确认令牌，请重试');
        return;
      }
      els.unlockForm.hidden = true;
      toast('已解锁私密链接');
    });
  }

  // Footer text supports simple Markdown links [text](url) and inline images
  // ![alt](image-url). Build real elements (never innerHTML), and refuse the
  // same executable URL schemes as link validation does server-side.
  function footerHref(raw) {
    try {
      var u = new URL(raw, window.location.href);
      var scheme = u.protocol.toLowerCase();
      if (scheme === 'javascript:' || scheme === 'data:' ||
          scheme === 'vbscript:' || scheme === 'blob:') return null;
      return u.href;
    } catch (err) {
      return null;
    }
  }

  // Return the contents of a balanced open/close pair starting at `start`, so
  // URL parentheses and an image inside a link label both stay one token.
  function balancedAt(text, start, open, close) {
    if (text.charAt(start) !== open) return null;
    var depth = 0;
    for (var i = start; i < text.length; i++) {
      if (text.charAt(i) === '\\') {
        i++;
        continue;
      }
      if (text.charAt(i) === open) depth++;
      else if (text.charAt(i) === close && --depth === 0) {
        return { body: text.slice(start + 1, i), end: i + 1 };
      }
    }
    return null;
  }

  function appendFooterInline(parent, text, allowLinks) {
    var plain = '';
    var i = 0;
    function flush() {
      if (plain) {
        parent.appendChild(document.createTextNode(plain));
        plain = '';
      }
    }
    while (i < text.length) {
      if (text.charAt(i) === '!' && text.charAt(i + 1) === '[') {
        var alt = balancedAt(text, i + 1, '[', ']');
        var src = alt && balancedAt(text, alt.end, '(', ')');
        if (src) {
          if (isImageURL(src.body)) {
            flush();
            var img = document.createElement('img');
            img.className = 'footer-icon';
            img.alt = alt.body;
            img.src = src.body;
            img.loading = 'lazy';
            img.decoding = 'async';
            img.referrerPolicy = 'no-referrer';
            parent.appendChild(img);
          } else {
            plain += text.slice(i, src.end);
          }
          i = src.end;
          continue;
        }
        plain += text.charAt(i++);
        continue;
      }
      if (allowLinks && text.charAt(i) === '[') {
        var label = balancedAt(text, i, '[', ']');
        var dest = label && balancedAt(text, label.end, '(', ')');
        if (dest) {
          var href = footerHref(dest.body);
          if (href) {
            flush();
            var a = document.createElement('a');
            a.href = href;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            appendFooterInline(a, label.body, false);
            parent.appendChild(a);
          } else {
            plain += text.slice(i, dest.end);
          }
          i = dest.end;
          continue;
        }
      }
      plain += text.charAt(i++);
    }
    flush();
  }

  function renderFooter(text) {
    var frag = document.createDocumentFragment();
    appendFooterInline(frag, text, true);
    els.footer.replaceChildren(frag);
    els.footer.hidden = !text;
  }

  function renderHeader(cfg) {
    var site = cfg.site || {};
    var title = site.title || '导航';
    document.title = title;
    els.title.textContent = title;

    els.subtitle.textContent = site.subtitle || '';
    els.subtitle.hidden = !site.subtitle;

    els.logo.replaceChildren();
    if (site.logo) {
      if (isImageURL(site.logo)) {
        var img = el('img');
        img.alt = '';
        img.src = site.logo;
        els.logo.appendChild(img);
      } else {
        els.logo.textContent = site.logo;
      }
      els.logo.hidden = false;
    } else {
      els.logo.hidden = true;
    }

    renderFooter(site.footer || '');

    var search = cfg.search || {};
    var engines = search.engines || [];
    var searchHotkey = search.hotkey || '/';
    els.searchBar.hidden = search.enabled === false;
    els.searchHint.textContent = searchHotkey;
    els.searchInput.placeholder = engines.length
      ? '搜索，或按 ' + searchHotkey + ' 聚焦…'
      : '搜索…';

    document.documentElement.setAttribute('data-layout', cfg.layout || 'grid');
  }

  // Warnings are non-fatal config problems (a typo'd key, an unusable colour).
  // Surfacing them here is what keeps "we tolerated it" from meaning "you never
  // find out".
  function renderBanner(cfg) {
    var warnings = (cfg.meta && cfg.meta.warnings) || [];
    if (!warnings.length) {
      els.banner.hidden = true;
      els.banner.replaceChildren();
      return;
    }

    els.banner.replaceChildren();
    els.banner.appendChild(el('span', 'banner-icon', '⚠'));

    var body = el('div');
    var head = el('div');
    head.appendChild(el('strong', null, '配置有 ' + warnings.length + ' 处被忽略，页面其余部分正常'));
    body.appendChild(head);

    var list = el('ul');
    warnings.slice(0, MAX_BANNER_ITEMS).forEach(function (warning) {
      list.appendChild(el('li', null, warning));
    });
    if (warnings.length > MAX_BANNER_ITEMS) {
      // /healthz is unauthenticated and no longer carries warnings, so the log
      // is where the rest of them are.
      list.appendChild(el('li', null, '还有 ' + (warnings.length - MAX_BANNER_ITEMS) + ' 处，详见进程日志'));
    }
    body.appendChild(list);
    els.banner.appendChild(body);
    els.banner.hidden = false;
  }

  function renderContent() {
    var cfg = state.config;
    var tokens = state.query.toLowerCase().split(/\s+/).filter(Boolean);
    var revision = cfg.meta && cfg.meta.revision;

    // "Only problems" is a status view. If status is off, or the config has
    // nothing probeable, there is no way to toggle it back from the (hidden)
    // health pill, so leaving the flag set would permanently filter the page.
    if (state.onlyProblems &&
        (!state.status || !state.status.enabled || targetCount() === 0)) {
      state.onlyProblems = false;
    }

    state.renderedStatusEnabled = !!(state.status && state.status.enabled);
    state.visible = [];
    state.dotNodes = [];
    state.selected = -1;

    // Pinned links are lifted out of the groups, so they are not part of
    // `shown`. Counting only group links made a query that matches just a
    // pinned entry report "nothing matched" while showing that entry.
    var pinned = renderPinned(cfg, tokens, revision);

    var grid = el('div', 'group-grid');
    var shown = 0;

    (cfg.groups || []).forEach(function (group) {
      var links = (group.links || []).filter(function (link) {
        if (link.pinned) return false; // pinned links live in the strip above
        return matches(link, tokens);
      });
      if (!links.length) return;
      shown += links.length;

      var card = el('section', 'group');
      if (group.color) card.style.setProperty('--group-accent', group.color);

      var head = el('div', 'group-head');
      if (group.icon) head.appendChild(el('span', 'group-icon', group.icon));
      head.appendChild(el('span', 'group-name', group.name));

      var meta = el('span', 'group-meta');
      if (group.description) meta.appendChild(el('span', 'group-desc', group.description));
      meta.appendChild(el('span', 'group-count', String(links.length)));
      head.appendChild(meta);
      card.appendChild(head);

      var list = el('div', 'links');
      links.forEach(function (link) {
        var node = renderLink(link, revision);
        state.visible.push(node);
        list.appendChild(node);
      });
      card.appendChild(list);
      grid.appendChild(card);
    });

    if (!shown && !pinned) grid.appendChild(el('div', 'empty', emptyMessage()));

    gridHost.replaceChildren(grid);
    hideState();
  }

  function emptyMessage() {
    if (state.onlyProblems) {
      return state.query ? '没有既异常又匹配「' + state.query + '」的服务' : '没有异常的服务';
    }
    if (state.query) return '没有匹配「' + state.query + '」的链接';
    return '配置里还没有链接';
  }

  function renderPinned(cfg, tokens, revision) {
    var pinned = [];
    (cfg.groups || []).forEach(function (group) {
      (group.links || []).forEach(function (link) {
        if (link.pinned && matches(link, tokens)) pinned.push(link);
      });
    });

    if (!pinned.length) {
      els.pinned.hidden = true;
      els.pinnedRow.replaceChildren();
      return 0;
    }

    els.pinnedRow.replaceChildren();
    pinned.forEach(function (link) {
      var a = el('a', 'tile');
      applyLinkTarget(a, link);
      a.title = link.description ? link.name + ' — ' + link.description : link.name;
      a.appendChild(iconFor(link, revision));
      var tileName = el('span', 'tile-name');
      tileName.appendChild(el('span', 'nm', link.name));
      // The tile has to carry the hotkey element too: the global handler finds
      // a link's key by looking for this node, so a hotkey on a pinned entry
      // was silently dead (and a pinned "t" fell through to the theme toggle).
      if (link.hotkey) tileName.appendChild(el('kbd', 'hotkey', link.hotkey));
      a.appendChild(tileName);
      var tileDot = statusDot(link);
      if (tileDot) a.appendChild(tileDot);
      els.pinnedRow.appendChild(a);
      state.visible.push(a);
    });
    els.pinned.hidden = false;
    return pinned.length;
  }

  function renderLink(link, revision) {
    var a = el('a', 'link');
    applyLinkTarget(a, link);
    a.title = link.description ? link.name + ' — ' + link.description : link.name;

    a.appendChild(iconFor(link, revision));

    var body = el('span', 'link-body');
    var name = el('span', 'link-name');
    name.appendChild(el('span', 'nm', link.name));
    if (link.hotkey) name.appendChild(el('kbd', 'hotkey', link.hotkey));
    body.appendChild(name);
    if (link.description) body.appendChild(el('span', 'link-desc', link.description));
    a.appendChild(body);

    if (link.tags && link.tags.length) {
      // Every tag is rendered: the cap belongs on the server, where exceeding
      // it produces a warning, rather than here where it silently dropped chips
      // that the search box still matched.
      var tags = el('span', 'link-tags');
      link.tags.forEach(function (tag) {
        tags.appendChild(el('span', 'tag', tag));
      });
      a.appendChild(tags);
    }

    var dot = statusDot(link);
    if (dot) a.appendChild(dot);
    return a;
  }

  function applyLinkTarget(a, link) {
    a.href = link.url;
    // Default to a new tab: a nav page is a launchpad, not a destination.
    if (link.newTab !== false) {
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    }
  }

  // Only a link the server will actually probe gets a dot. The server answers
  // this in link.probeTarget because "there is no result for this URL" is
  // ambiguous on its own: it means both "not probed yet" (show "checking") and
  // "cannot be probed" (show nothing). Deciding it here as well is how a mailto:
  // entry ended up with a light that spun forever.
  function probeable(link) {
    return link.probeTarget === true;
  }

  function statusDot(link) {
    if (!state.status || !state.status.enabled) return null;
    if (!probeable(link)) return null;
    var wrap = el('span', 'link-status');
    // statusState never returns null once status is enabled, which is the only
    // way a dot exists at all.
    var dot = el('span', 'dot ' + statusState(link.url));
    var title = statusTitle(link.url);
    if (title) dot.title = title;
    wrap.appendChild(dot);
    state.dotNodes.push({ url: link.url, el: dot });
    return wrap;
  }

  function renderMeta(cfg) {
    var meta = cfg.meta || {};
    var parts = [];
    if (meta.linkCount) parts.push(meta.linkCount + ' 个链接');
    if (meta.groupCount) parts.push(meta.groupCount + ' 个分组');
    if (meta.updatedAt) parts.push('更新于 ' + formatTime(meta.updatedAt));
    els.meta.textContent = parts.join(' · ');
    els.meta.title = meta.revision ? 'revision ' + meta.revision : '';
  }

  function matches(link, tokens) {
    if (state.onlyProblems && state.status && state.status.enabled) {
      // A link nobody probes has no state to be wrong. Without this an ssh: or
      // mailto: entry -- which can never be "up" -- lands in the problems view.
      if (!probeable(link)) return false;
      if (statusState(link.url) === 'up') return false;
    }
    if (!tokens.length) return true;
    var haystack = [
      link.name,
      link.description || '',
      (link.tags || []).join(' '),
      link.url
    ].join(' ').toLowerCase();
    for (var i = 0; i < tokens.length; i++) {
      if (haystack.indexOf(tokens[i]) === -1) return false;
    }
    return true;
  }

  /* ---------- keyboard selection ---------- */

  function select(index) {
    if (state.selected >= 0 && state.visible[state.selected]) {
      state.visible[state.selected].classList.remove('selected');
    }
    state.selected = index;
    var node = state.visible[index];
    if (node) {
      node.classList.add('selected');
      node.scrollIntoView({ block: 'nearest' });
    }
  }

  function move(delta) {
    var n = state.visible.length;
    if (!n) return;
    if (state.selected < 0) {
      select(delta > 0 ? 0 : n - 1);
      return;
    }
    select((state.selected + delta + n) % n);
  }

  function openSelected() {
    var node = state.visible[state.selected >= 0 ? state.selected : 0];
    if (node) node.click();
  }

  function isTyping(target) {
    if (!target) return false;
    var tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
  }

  // Enter on a focused link/button must stay that control's native activation,
  // not jump to whatever arrow-key selection was left behind. Typing targets
  // are already excluded by isTyping.
  function isActivatable(target) {
    return !!(target && target.closest &&
      target.closest('a, button, summary, [role="button"], [role="link"]'));
  }

  function focusSearch() {
    if (els.searchBar.hidden) return;
    els.searchInput.focus();
    els.searchInput.select();
  }

  /* ---------- web search ---------- */

  function engines() {
    var search = (state.config && state.config.search) || {};
    return search.engines || [];
  }

  // "g some words" uses the engine whose keyword is "g".
  function keywordMatch(query) {
    var m = /^(\S+)\s+([\s\S]+)$/.exec(query.trim());
    if (!m) return null;
    var list = engines();
    for (var i = 0; i < list.length; i++) {
      if (list[i].keyword && list[i].keyword.toLowerCase() === m[1].toLowerCase()) {
        return { engine: list[i], query: m[2] };
      }
    }
    return null;
  }

  function webSearch(query) {
    var list = engines();
    if (!list.length || !query.trim()) return false;
    var match = keywordMatch(query);
    var engine = match ? match.engine : list[0];
    var term = match ? match.query : query;
    window.open(engine.url.split('{q}').join(encodeURIComponent(term)), '_blank', 'noopener');
    return true;
  }

  /* ---------- theme ---------- */

  function cycleTheme() {
    var theme = window.ghomeTheme;
    if (!theme) return;
    var pref = theme.stored();
    var next = pref === '' ? 'light' : (pref === 'light' ? 'dark' : '');
    theme.set(next);
    updateThemeLabel();
    toast('主题：' + themeLabel());
  }

  function themeLabel() {
    var theme = window.ghomeTheme;
    var pref = theme ? theme.stored() : '';
    return pref === '' ? '跟随系统' : (pref === 'light' ? '浅色' : '深色');
  }

  function updateThemeLabel() {
    els.themeToggle.title = '主题：' + themeLabel() + '（点击切换，快捷键 T）';
  }

  // The stylesheet is generated from the config plus the repository's
  // custom.css, so a push that changes either has to bust the browser's copy.
  function applyThemeSheet(marker) {
    if (!els.themeSheet) return;
    els.themeSheet.setAttribute('href', 'theme.css?v=' + encodeURIComponent(marker || '0'));
  }

  /* ---------- data loading ---------- */

  // The private tier is unlocked with a Forgejo token that can read the config
  // repository. It lives in sessionStorage rather than a cookie: nothing is
  // attached automatically, so there is no CSRF surface, and closing the tab is
  // the logout.
  var TOKEN_KEY = 'ghome.token';

  function storedToken() {
    try { return sessionStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; }
  }

  function setStoredToken(value) {
    try {
      if (value) sessionStorage.setItem(TOKEN_KEY, value);
      else sessionStorage.removeItem(TOKEN_KEY);
    } catch (e) { /* private mode: the unlock simply will not persist */ }
    // Whoever is asking has changed, so what was fetched for the previous
    // identity is not ours to keep. Dropping the probe results matters most on
    // logout: if the next /api/status request failed, the old ones would keep a
    // private service's state in the health pill.
    state.status = { enabled: false, results: {} };
  }

  async function fetchJSON(path) {
    var headers = { Accept: 'application/json' };
    var token = storedToken();
    // Only these two answers depend on who is asking, and a token never belongs
    // in a URL.
    if (token && (path === 'api/nav' || path === 'api/status')) {
      headers.Authorization = 'Bearer ' + token;
    }
    var request = { cache: 'no-store', headers: headers };
    // A fetch that never settles used to hold Promise.all(load) forever -- the
    // page could keep a skeleton with no error and no retry. AbortSignal.timeout
    // turns that into a normal failure; older browsers keep the old behaviour.
    if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) {
      request.signal = AbortSignal.timeout(FETCH_TIMEOUT);
    }
    var res = await fetch(path, request);
    var body = null;
    try {
      body = await res.json();
    } catch (e) {
      body = null;
    }
    if (!res.ok) {
      var message = (body && body.error) || ('HTTP ' + res.status);
      if (body && body.detail) message += '：' + body.detail;
      throw new Error(message);
    }
    // A 200 whose body is not JSON (a captive portal, a proxy error page) used
    // to reach load() as null and throw there, which left the page on its
    // skeleton with no stream, no poll and no retry button.
    if (!body || typeof body !== 'object') {
      throw new Error('服务端返回了非预期的响应');
    }
    return body;
  }

  // The private view is not part of revision, so it needs its own change key.
  // Without it an unlock (or a revocation, once the server's cached verdict
  // expires) replaces the payload while the redraw gate says "same revision,
  // nothing to do" -- the page then keeps the old DOM and the old padlock.
  function viewKey(cfg) {
    var view = cfg && cfg.private;
    if (!view || !view.total) return 'none';
    return (view.locked ? 'locked:' : 'open:') + view.total;
  }

  // A failed or timed-out load must not depend on the next SSE frame to try
  // again: an update-triggered load that fails while the stream stays healthy
  // would otherwise leave the page on the old revision forever. Retry with
  // backoff and reset the backoff only after a fully successful load.
  function clearLoadRetry() {
    if (state.loadRetryTimer) {
      clearTimeout(state.loadRetryTimer);
      state.loadRetryTimer = null;
    }
    state.loadRetryDelay = 0;
  }

  function scheduleLoadRetry() {
    if (state.loadRetryTimer) return;
    var delay = state.loadRetryDelay || LOAD_RETRY_BASE;
    state.loadRetryDelay = Math.min(delay * 2, LOAD_RETRY_MAX);
    state.loadRetryTimer = setTimeout(function () {
      state.loadRetryTimer = null;
      load({ silent: true });
    }, delay);
  }

  // The server caches an OK verdict for five minutes, but a verdict only gets
  // rechecked when the browser asks again. Once SSE is open the fallback poll is
  // stopped, so an unlocked page that is simply left open would keep showing
  // entries after the token was revoked. Revalidate while the private view is
  // open -- and while a stored token is only waiting out a forge outage
  // ("unavailable" keeps the token precisely so a later retry can succeed).
  // Locked/public pages with no pending token pay nothing for this.
  function syncPrivateRecheck() {
    var view = state.config && state.config.private;
    var unlocked = !!(view && !view.locked);
    var waiting = !!(view && view.locked && storedToken() && view.check === 'unavailable');
    if ((unlocked || waiting) && !state.privateRecheckTimer) {
      state.privateRecheckTimer = setInterval(function () {
        load({ silent: true });
      }, PRIVATE_RECHECK_INTERVAL);
    } else if (!unlocked && !waiting && state.privateRecheckTimer) {
      clearInterval(state.privateRecheckTimer);
      state.privateRecheckTimer = null;
    }
  }

  // load() has many callers (SSE, the fallback poll, tab focus, retry, unlock)
  // and none of them are ordered. A response that arrives after a newer one is
  // dropped: rendering it would move the page back to an older revision, and
  // since the newer change was already consumed and reported, nothing would
  // correct it until some unrelated push.
  //
  // What arrives is therefore held locally until that check has passed. Writing
  // it into state.config on arrival parked the losing response in shared state
  // even though it was never rendered -- and the next renderContent (a keystroke
  // in the search box, a click on the health pill) then painted the older
  // revision while renderedRev still named the newer one, so nothing corrected
  // it either. The same window let a token-scoped /api/status response land
  // after a logout had dropped the results it belongs to.
  async function load(options) {
    options = options || {};
    var seq = ++state.loadSeq;

    var navError = null;
    var fetchedConfig = null;
    var fetchedStatus = null;
    var statusFailed = false;

    var navPromise = fetchJSON('api/nav').then(function (body) {
      fetchedConfig = body;
    }).catch(function (err) {
      navError = err;
    });

    // Status is optional for rendering, but a failed status fetch still needs
    // to be retried: the page may be missing its whole status layer otherwise.
    var statusPromise = fetchJSON('api/status').then(function (body) {
      if (body && typeof body.enabled === 'boolean') fetchedStatus = body;
    }).catch(function () { statusFailed = true; /* leave the previous status in place */ });

    await Promise.all([navPromise, statusPromise]);

    var stale = seq !== state.loadSeq;
    state.lastFetch = Date.now();

    if (stale) {
      // This response lost a race. It must not overwrite a newer render, but it
      // may still be holding a stylesheet revision the newer request never saw
      // -- the theme revision moves on its own, so an SSE event that changes the
      // config can beat the browser's copy of custom.css. Handing that marker
      // back to "unknown" costs one extra applyThemeSheet and closes the window.
      var seen = (fetchedConfig && fetchedConfig.meta && fetchedConfig.meta.themeRevision) || null;
      if (seen && seen !== state.renderedThemeRev) state.renderedThemeRev = null;
      // The one exception to "newer wins": nothing is on screen yet and this
      // older response actually succeeded. That happens when the initial load
      // races the hello frame and the newer request fails -- dropping a usable
      // config would leave the page on the retry screen for no reason.
      if (state.config || navError) return false;
    }

    if (navError) {
      scheduleLoadRetry();
      if (state.config) {
        if (!options.silent) toast('刷新失败：' + navError.message);
      } else {
        showState('导航配置尚未就绪，正在重试…', navError.message, true);
      }
      return false;
    }

    state.config = fetchedConfig;

    // A background load can be the first to learn that the token is no longer
    // accepted: the server's cached verdict expires after five minutes, or the
    // token was revoked. The DOM re-locks by itself, because the payload is
    // filtered -- but the dead token would otherwise stay in sessionStorage and
    // keep being sent, and the previous unlocked probe results would keep
    // feeding the health pill. Only the unlock form used to act on this.
    var revoked = state.config.private;
    if (revoked && revoked.locked && revoked.check === 'rejected' && storedToken()) {
      setStoredToken('');
      if (options.notify) toast('令牌已失效，私密链接重新隐藏');
    }

    if (fetchedStatus) state.status = fetchedStatus;
    syncPrivateRecheck();

    var meta = state.config.meta || {};
    var revision = meta.revision;
    var themeRevision = meta.themeRevision;

    // The stylesheet is tracked separately from the document on purpose: a
    // push that only touches custom.css leaves the config revision untouched,
    // so gating the stylesheet on it would leave a live page showing stale
    // styling until somebody reloaded.
    var themeChanged = themeRevision !== state.renderedThemeRev;
    var key = viewKey(state.config);
    var viewChanged = key !== state.renderedViewKey;
    // Warnings are part of what the page shows -- the banner above the cards --
    // and the server can change them without moving the revision, because a
    // stylesheet it refused to swap in leaves the fingerprint alone. Without a
    // key of their own a banner once drawn would keep describing a stylesheet
    // that has since recovered, until some unrelated push redrew the page.
    var warningsKey = (meta.warnings || []).join('\u0000');
    var navChanged = revision !== state.renderedRev || viewChanged ||
      warningsKey !== state.renderedWarnings || options.forceRender === true;

    if (themeChanged) {
      state.renderedThemeRev = themeRevision;
      applyThemeSheet(themeRevision);
      // A stylesheet that never arrives leaves the page on the built-in tokens,
      // and the marker has already been recorded, so nothing would ever retry.
      // Clearing it lets the next load that sees the same revision refetch.
      els.themeSheet.addEventListener('error', function () {
        if (state.renderedThemeRev === themeRevision) state.renderedThemeRev = null;
      }, { once: true });
    }

    if (navChanged) {
      state.renderedRev = revision;
      state.renderedViewKey = key;
      state.renderedWarnings = warningsKey;
      var scrollY = window.scrollY;
      render();
      window.scrollTo(0, scrollY);
      if (options.notify) toast('导航已更新');
    } else {
      applyStatus();
      if (options.notify && themeChanged) toast('样式已更新');
    }
    hideState();
    if (statusFailed || !fetchedStatus) {
      scheduleLoadRetry();
    } else {
      clearLoadRetry();
    }
    return true;
  }

  /* ---------- live updates ---------- */

  function startPolling() {
    if (state.pollTimer) return;
    state.pollTimer = setInterval(function () {
      load({ silent: true });
    }, POLL_INTERVAL);
  }

  function stopPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function scheduleReconnect() {
    if (state.reconnectTimer) return;
    state.reconnectTimer = setTimeout(function () {
      state.reconnectTimer = null;
      connect();
    }, RECONNECT_DELAY);
  }

  // A connection can die without saying so: a NAT or proxy that drops the state
  // table leaves the socket open and raises no error event, so EventSource keeps
  // reporting OPEN while nothing arrives. The server sends a named ping every
  // 25s precisely because a comment frame is invisible to JavaScript -- this
  // timer is what turns that into "the stream is dead, fall back to polling and
  // reconnect".
  function armWatchdog() {
    // Any frame proves the stream is alive, so a reconnect scheduled by the
    // watchdog is no longer needed.
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    clearTimeout(state.watchdogTimer);
    state.watchdogTimer = setTimeout(function () {
      state.watchdogTimer = null;
      startPolling();
      scheduleReconnect();
    }, HEARTBEAT_TIMEOUT);
  }

  function disarmWatchdog() {
    clearTimeout(state.watchdogTimer);
    state.watchdogTimer = null;
  }

  // frameInfo reads the notification counter and both revisions every state
  // frame carries. A frame we cannot read is treated as "unknown", which the
  // caller answers with a re-read rather than with silence.
  function frameInfo(event) {
    try {
      var payload = JSON.parse(event.data);
      return {
        changes: typeof payload.changes === 'number' ? payload.changes : null,
        revision: typeof payload.revision === 'string' ? payload.revision : null,
        themeRevision: typeof payload.themeRevision === 'string' ? payload.themeRevision : null
      };
    } catch (err) {
      return { changes: null, revision: null, themeRevision: null };
    }
  }

  function connect() {
    // Start the safety net now, and stop it only once a stream is actually
    // established. Waiting for the stream to fail first is not enough: a
    // connection that never completes leaves EventSource retrying forever, and
    // a reconnect every few seconds keeps resetting the poll timer, so the page
    // ends up with neither events nor polls and never notices a change.
    startPolling();

    if (!window.EventSource) return;
    if (state.source) state.source.close();

    var es = new EventSource('api/events');
    state.source = es;

    es.addEventListener('open', function () {
      stopPolling();
      armWatchdog();
    });

    // The server tells us whether anything happened that this page has not
    // acted on yet, so a page that loaded in the middle of a refresh -- or that
    // was not listening while one landed -- catches up without waiting for the
    // next push.
    es.addEventListener('hello', function (event) {
      armWatchdog();
      var frame = frameInfo(event);
      // The counter is not enough across a server restart: it starts again at
      // zero and can equal the value this page recorded before the restart.
      // The hello frame also carries both revisions, so compare all three.
      var revisionMoved = frame.revision === null || state.renderedRev === null ||
        frame.revision !== state.renderedRev;
      var themeMoved = frame.themeRevision === null || state.renderedThemeRev === null ||
        frame.themeRevision !== state.renderedThemeRev;
      if (frame.changes === null || frame.changes !== state.serverChanges ||
          revisionMoved || themeMoved) {
        state.serverChanges = frame.changes;
        load({ silent: true });
      }
    });

    // One event type means "re-read": config and probe results both live
    // behind it, so a dropped notification cannot leave one of them stale.
    es.addEventListener('changed', function (event) {
      armWatchdog();
      var frame = frameInfo(event);
      if (frame.changes !== null) state.serverChanges = frame.changes;
      load({ silent: true, notify: true });
    });

    es.addEventListener('ping', armWatchdog);

    es.addEventListener('error', function () {
      // startPolling is a no-op while a timer is already running, which is what
      // keeps a failing reconnect from pushing the next poll a further minute
      // away every five seconds.
      disarmWatchdog();
      startPolling();
      if (es.readyState === 2) { // CLOSED: the browser will not retry for us
        scheduleReconnect();
      }
    });
  }

  /* ---------- events ---------- */

  function bindEvents() {
    els.searchInput.addEventListener('input', function () {
      state.query = els.searchInput.value;
      if (state.config) renderContent();
    });

    els.searchInput.addEventListener('keydown', function (event) {
      switch (event.key) {
        case 'ArrowDown':
          event.preventDefault();
          move(1);
          break;
        case 'ArrowUp':
          event.preventDefault();
          move(-1);
          break;
        case 'Enter':
          event.preventDefault();
          if ((event.metaKey || event.ctrlKey) && webSearch(state.query)) return;
          if (keywordMatch(state.query) && webSearch(state.query)) return;
          if (state.visible.length) openSelected();
          else webSearch(state.query);
          break;
        case 'Escape':
          event.preventDefault();
          if (els.searchInput.value) {
            els.searchInput.value = '';
            state.query = '';
            if (state.config) renderContent();
          } else {
            els.searchInput.blur();
          }
          break;
      }
    });

    document.addEventListener('keydown', function (event) {
      if (isTyping(event.target)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) {
        if (event.key.toLowerCase() === 'k' && !els.searchBar.hidden) {
          event.preventDefault();
          focusSearch();
        }
        return;
      }

      var key = event.key;

      if (key === 'Escape') {
        select(-1);
        return;
      }
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        event.preventDefault();
        move(key === 'ArrowDown' ? 1 : -1);
        return;
      }
      if (key === 'Enter') {
        if (isActivatable(event.target)) return;
        if (state.selected >= 0) {
          event.preventDefault();
          openSelected();
        }
        return;
      }
      // A single character, counted in code points rather than UTF-16 code
      // units: an emoji is one character to the config validator but length 2
      // to String#length, and the old check silently made such a hotkey dead.
      if (Array.from(key).length !== 1) return;

      // A link's own hotkey wins over the global ones, so a config can claim
      // any key it likes.
      var lower = key.toLowerCase();
      for (var i = 0; i < state.visible.length; i++) {
        var node = state.visible[i];
        var hotkey = node.querySelector('.hotkey');
        if (hotkey && hotkey.textContent.toLowerCase() === lower) {
          event.preventDefault();
          node.click();
          return;
        }
      }

      var searchHotkey = (state.config && state.config.search && state.config.search.hotkey) || '/';
      if (!els.searchBar.hidden && key === searchHotkey) {
        event.preventDefault();
        focusSearch();
        return;
      }
      if (lower === 't') {
        event.preventDefault();
        cycleTheme();
      }
    });

    retryButton.addEventListener('click', function () {
      showState('重新加载中…', '', false);
      load({ silent: false });
    });

    els.healthPill.addEventListener('click', function () {
      state.onlyProblems = !state.onlyProblems;
      if (state.config) renderContent();
      renderHealthPill();
    });

    els.themeToggle.addEventListener('click', cycleTheme);

    // Come back to a stale tab and it catches up immediately.
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && Date.now() - state.lastFetch > STALE_AFTER) {
        load({ silent: true });
      }
    });
    window.addEventListener('online', function () {
      load({ silent: true });
    });
  }

  /* ---------- init ---------- */

  function init() {
    bindEvents();
    wireUnlock();
    updateThemeLabel();
    renderSkeletons();
    // Start live updates without waiting for the first fetch. Chaining them off
    // load() meant a first response that *hung* (rather than failed) left the
    // page with no stream and no fallback poll, so it could never recover on
    // its own. Both calls are async; neither blocks the other.
    load({ silent: false }).catch(function () {});
    connect();
  }

  init();
})();
