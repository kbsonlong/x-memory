(() => {
  const MAX_CAPTURED_TEXT_LENGTH = 12000;
  let runtime;
  let extensionId;
  try {
    runtime = globalThis.chrome?.runtime;
    extensionId = runtime?.id;
  } catch {
    return;
  }
  if (!extensionId) return;

  const previousController = globalThis.__xMemoryCaptureController;
  if (previousController) {
    let previousContextAlive = false;
    try {
      previousContextAlive = previousController.isAlive?.() === true;
    } catch {}
    if (previousController.extensionId === extensionId && previousContextAlive) return;
    try { previousController.stop?.(); } catch {}
  }

  const captured = new Map();
  const pending = new Map();
  let captureTimer = null;
  let routeTimer = null;
  let mutationObserver = null;
  let visibility = null;
  const watched = new Set();
  const recordedDetailVisits = new Set();
  const detailVisitIds = new Map();
  const detailCaptureAttempts = new Map();
  const detailFingerprints = new Map();
  const detailPending = new Map();
  const detailVisitTimes = new Map();
  const controller = { extensionId, runtime, isAlive: null, stop: null };
  globalThis.__xMemoryCaptureController = controller;

  function contextIsAlive() {
    try {
      return Boolean(runtime?.id && typeof runtime.sendMessage === 'function' && runtime.getManifest());
    } catch {
      return false;
    }
  }

  function stopCapture() {
    try { visibility?.disconnect(); } catch {}
    try { mutationObserver?.disconnect(); } catch {}
    if (captureTimer) clearTimeout(captureTimer);
    if (routeTimer) clearInterval(routeTimer);
    captureTimer = null;
    routeTimer = null;
    watched.clear();
    recordedDetailVisits.clear();
    detailVisitIds.clear();
    detailCaptureAttempts.clear();
    detailFingerprints.clear();
    detailPending.clear();
    detailVisitTimes.clear();
    if (globalThis.__xMemoryCaptureController === controller) {
      delete globalThis.__xMemoryCaptureController;
    }
  }

  controller.isAlive = () => contextIsAlive();
  controller.stop = stopCapture;

  function sendRuntimeMessage(message) {
    try {
      if (!contextIsAlive()) {
        stopCapture();
        return Promise.reject(new Error('Extension context is unavailable'));
      }
      return Promise.resolve(runtime.sendMessage(message)).catch((error) => {
        if (!contextIsAlive() || /extension context invalidated/i.test(error?.message || '')) stopCapture();
        throw error;
      });
    } catch (error) {
      if (!contextIsAlive() || /extension context invalidated/i.test(error?.message || '')) stopCapture();
      return Promise.reject(error);
    }
  }

  function statusIdFromUrl(url = location.href) {
    const match = String(url).match(/\/status\/(\d+)/);
    return match?.[1] ?? null;
  }

  function absoluteUrl(value) {
    try {
      const url = new URL(value, location.href);
      return /^https?:$/.test(url.protocol) ? url.href : '';
    } catch {
      return '';
    }
  }

  function textFrom(article) {
    const articleBody = article.querySelector(
      '[data-testid="twitterArticleRichTextView"], [data-testid="longformRichText"], [data-testid="articleBody"], .longform-unstyled, .x-article-body'
    ) || (article.matches?.('[data-testid="twitterArticleReadView"]') ? article : article.querySelector('[data-testid="twitterArticleReadView"]'));
    if (articleBody) {
      const body = cleanText(articleBody.innerText || articleBody.textContent || '');
      const titleNode = article.querySelector(
        '[data-testid="twitter-article-title"], [data-testid="twitterArticleTitle"], [data-article-part="title"]'
      ) || articleBody.querySelector('h1');
      const title = cleanText(titleNode?.innerText || titleNode?.textContent || '');
      const text = title && body && !body.startsWith(title) ? `${title}\n\n${body}` : body || title;
      if (text) return text.slice(0, MAX_CAPTURED_TEXT_LENGTH);
    }

    const text = [...article.querySelectorAll('[data-testid="tweetText"]')]
      .map((node) => cleanText(node.innerText || node.textContent || ''))
      .filter(Boolean)
      .join('\n\n');
    const modernText = article.querySelector('div[lang][dir="auto"].whitespace-pre-wrap');
    return (text || cleanText(modernText?.innerText || modernText?.textContent || '')).slice(0, MAX_CAPTURED_TEXT_LENGTH);
  }

  function cleanText(value) {
    return String(value)
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function authorFrom(article) {
    const block = article.querySelector('[data-testid="User-Name"]');
    const links = [...(block?.querySelectorAll('a[href]') ?? [])];
    const profileLink = links.find((link) => {
      try {
        return /^\/[^/]+$/.test(new URL(link.href).pathname);
      } catch {
        return false;
      }
    });
    const routeHandle = location.pathname.match(/^\/([^/]+)\/status\/\d+(?:\/|$)/)?.[1] || '';
    const modernLinks = routeHandle && routeHandle !== 'i'
      ? [...article.querySelectorAll('a[href]')].filter((link) => {
        try { return new URL(link.href, location.href).pathname.toLowerCase() === `/${routeHandle.toLowerCase()}`; }
        catch { return false; }
      }) : [];
    const profileLinks = modernLinks.length ? modernLinks : [...article.querySelectorAll('a[href]')].filter((link) => {
      try { return /^\/[^/]+$/.test(new URL(link.href, location.href).pathname); }
      catch { return false; }
    });
    const modernName = profileLinks.map((link) => cleanText(link.innerText || link.textContent || ''))
      .find((value) => value && !value.startsWith('@')) || '';
    const handle = profileLink?.getAttribute('href')?.replace(/^\//, '') ||
      (modernLinks.length ? routeHandle : profileLinks[0]?.getAttribute('href')?.replace(/^\//, '') || '');
    const lines = (block?.innerText || '').split('\n').map((line) => line.trim()).filter(Boolean);
    return {
      authorName: lines[0] || modernName,
      authorHandle: handle,
      avatarUrl: absoluteUrl(article.querySelector('img[src*="profile_images"]')?.src || '')
    };
  }

  function mediaFrom(article) {
    const result = [];
    const seen = new Set();
    for (const image of article.querySelectorAll('img')) {
      const url = absoluteUrl(image.currentSrc || image.src || '');
      if (!url || !/pbs\.twimg\.com\/(media|amplify_video)/.test(url) || seen.has(url)) continue;
      seen.add(url);
      result.push({ url, alt: image.alt?.trim() || image.getAttribute('aria-label')?.trim() || '帖子图片' });
    }
    return result.slice(0, 4);
  }

  function postFrom(article, postId, link) {
    return {
      id: postId,
      url: link,
      text: textFrom(article),
      ...authorFrom(article),
      media: mediaFrom(article),
      capturedAt: new Date().toISOString()
    };
  }

  function captureArticle(article) {
    if (!contextIsAlive()) {
      stopCapture();
      return;
    }
    if (location.pathname !== '/home') return;
      const time = [...article.querySelectorAll('a[href*="/status/"] time')].find((node) => {
        const quote = node.closest('div[role="link"]');
        return !quote || !article.contains(quote);
      });
      const legacyLink = time?.closest('a');
      const permalink = article.closest?.('[data-href*="/status/"]')?.getAttribute('data-href') || legacyLink?.href ||
        [...article.querySelectorAll('a[href*="/status/"]')].map((link) => link.href).find((href) => /\/status\/\d+/.test(href));
      const postId = permalink?.match(/\/status\/(\d+)/)?.[1];
      if (!postId) return;
      const link = absoluteUrl(permalink) || `https://x.com/i/status/${postId}`;
      const post = postFrom(article, postId, link);
      const fingerprint = JSON.stringify([post.text, post.authorName, post.media.map((item) => item.url)]);
      if (pending.has(postId)) {
        return pending.get(postId).then(() => article.isConnected ? captureArticle(article) : undefined);
      }
      if (captured.get(postId) === fingerprint) return;
      const request = sendRuntimeMessage({
        type: 'rewind.capture',
        post,
        observationId: `page:${Date.now()}:${postId}`
      }).then((response) => {
        if (!response?.ok) throw new Error(response?.error?.message || '保存失败');
        captured.set(postId, fingerprint);
      }).finally(() => pending.delete(postId));
      pending.set(postId, request);
      return request;
  }

  visibility = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      captureArticle(entry.target)?.catch(() => {});
      setTimeout(() => {
        if (entry.target.isConnected) captureArticle(entry.target)?.catch(() => {});
      }, 1500);
    }
  }, { threshold: [0, 0.25, 0.5, 0.75, 1] });

  function captureVisibleTimeline() {
    if (!contextIsAlive()) {
      stopCapture();
      return;
    }
    for (const article of watched) {
      if (!article.isConnected) {
        visibility.unobserve(article);
        watched.delete(article);
      }
    }
    if (location.pathname !== '/home') return;
    for (const article of document.querySelectorAll('main article, article[data-testid="tweet"]')) {
      if (!watched.has(article)) {
        watched.add(article);
        visibility.observe(article);
      }
      const rect = article.getBoundingClientRect();
      if (rect.bottom > 0 && rect.top < innerHeight) captureArticle(article)?.catch(() => {});
    }
  }

  async function captureDetail({ force = false } = {}) {
    if (!contextIsAlive()) {
      stopCapture();
      return false;
    }
    const postId = statusIdFromUrl();
    if (!postId) return false;
    // X is a SPA: MutationObserver and the route timer fire captureDetail many times
    // for the same detail view. Record one visit per post per page lifecycle, but allow
    // a new visit when the user navigates away and comes back via a different path cycle.
    const visitKey = `${location.pathname}:${postId}`;
    if (detailPending.has(visitKey)) return detailPending.get(visitKey);
    const lastAttempt = detailCaptureAttempts.get(visitKey) || 0;
    if (recordedDetailVisits.has(visitKey) && !force && Date.now() - lastAttempt < 1000) return true;
    recordedDetailVisits.add(visitKey);
    detailCaptureAttempts.set(visitKey, Date.now());
    const readView = document.querySelector('main [data-testid="twitterArticleReadView"]');
    const modernArticle = [...document.querySelectorAll('main article')].find((node) =>
      (node.querySelector('.x-article-body') || node.querySelector('div[lang][dir="auto"].whitespace-pre-wrap')) &&
      [...node.querySelectorAll('a[href*="/status/"], a[href*="/article/"]')].some((link) =>
        link.href.match(/\/(?:status|article)\/(\d+)(?:[/?#]|$)/)?.[1] === postId)
    );
    const article = readView || modernArticle || [...document.querySelectorAll('article[data-testid="tweet"]')].find((node) =>
      [...node.querySelectorAll('a[href*="/status/"]')].some((link) => link.href.match(/\/status\/(\d+)/)?.[1] === postId)
    );
    const link = absoluteUrl(location.href);
    const post = article ? postFrom(article, postId, link) : { url: link };
    const visitId = detailVisitIds.get(visitKey) || `${location.hostname}:${postId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
    detailVisitIds.set(visitKey, visitId);
    const visitedAt = detailVisitTimes.get(visitKey) || new Date().toISOString();
    detailVisitTimes.set(visitKey, visitedAt);
    const fingerprint = JSON.stringify([post.url, post.text, post.authorName, post.authorHandle, post.avatarUrl, post.media]);
    if (detailFingerprints.get(visitKey) === fingerprint) return true;
    // Spread post first so its `id` (equal to postId) cannot overwrite the unique visit id.
    const request = (async () => {
      const response = await sendRuntimeMessage({
        type: 'footprints.upsert',
        visit: { ...post, postId, id: visitId, visitedAt }
      });
      if (!response?.ok) throw new Error(response?.error?.message || '保存失败');
      if (detailVisitIds.get(visitKey) === visitId) detailFingerprints.set(visitKey, fingerprint);
      return true;
    })();
    detailPending.set(visitKey, request);
    try {
      return await request;
    } catch (error) {
      detailCaptureAttempts.delete(visitKey);
      throw error;
    } finally {
      if (detailPending.get(visitKey) === request) detailPending.delete(visitKey);
    }
  }

  let scanQueued = false;
  function scheduleCapture() {
    if (!contextIsAlive()) {
      stopCapture();
      return;
    }
    if (!scanQueued) {
      scanQueued = true;
      requestAnimationFrame(() => {
        scanQueued = false;
        captureVisibleTimeline();
      });
    }
    if (captureTimer) return;
    captureTimer = setTimeout(() => {
      captureTimer = null;
      captureDetail().catch(() => {});
    }, 350);
  }

  captureVisibleTimeline();
  captureDetail().catch(() => {});
  mutationObserver = new MutationObserver(scheduleCapture);
  mutationObserver.observe(document.documentElement, { childList: true, subtree: true });
  let lastPath = location.pathname;
  routeTimer = setInterval(() => {
    if (!contextIsAlive()) {
      stopCapture();
      return;
    }
    if (location.pathname !== lastPath) {
      lastPath = location.pathname;
      // Clear per-view dedup state on navigation so returning to a post counts as a new visit.
      recordedDetailVisits.clear();
      detailVisitIds.clear();
      detailCaptureAttempts.clear();
      detailFingerprints.clear();
      detailPending.clear();
      detailVisitTimes.clear();
      scheduleCapture();
    }
    captureDetail().catch(() => {});
  }, 500);
  try {
    runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (!contextIsAlive()) {
        stopCapture();
        return;
      }
      if (message?.type !== 'memory.capture.current') return;
      if (statusIdFromUrl()) {
        captureDetail({ force: true }).then(
          () => sendResponse({ ok: true }),
          (error) => sendResponse({ ok: false, error: error.message })
        );
        return true;
      }
      if (location.pathname !== '/home') {
        sendResponse({ ok: false, error: '请打开 X 首页或帖子详情页' });
        return;
      }
      const articles = [...document.querySelectorAll('main article, article[data-testid="tweet"]')];
      const requests = articles.filter((article) => {
        const rect = article.getBoundingClientRect();
        return rect.bottom > 0 && rect.top < innerHeight;
      }).map(captureArticle).filter(Boolean);
      Promise.all(requests).then(() => sendResponse({ ok: true })).catch((error) => sendResponse({ ok: false, error: error.message }));
      return true;
    });
  } catch {
    stopCapture();
  }
})();
