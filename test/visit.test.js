import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../apps/extension/content.js', import.meta.url), 'utf8');

function detailPageContext(pathname = '/evanlong_me/status/1234567890') {
  const sent = [];
  let mutate;
  const article = { querySelector: () => null, querySelectorAll: () => [], innerText: '' };
  const context = {
    URL, Map, Set, Date, Promise, JSON, Math, String, Number, Boolean, Object, Array, Error, RegExp, console,
    innerHeight: 800,
    location: { href: `https://x.com${pathname}`, pathname, hostname: 'x.com' },
    document: {
      documentElement: {},
      querySelectorAll: () => [],
      querySelector: (selector) => selector === 'article[data-testid="tweet"]' ? article : null
    },
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
    MutationObserver: class { constructor(fn) { mutate = fn; } observe() {} disconnect() {} },
    setTimeout: (fn) => { fn(); return 1; },
    setInterval: () => 1,
    clearTimeout() {}, clearInterval() {},
    requestAnimationFrame: (fn) => fn(),
    chrome: { runtime: {
      id: 'test-extension-id',
      getManifest: () => ({}),
      onMessage: { addListener() {} },
      sendMessage: (message) => { sent.push(message); return Promise.resolve({ ok: true }); }
    } }
  };
  vm.runInNewContext(source, context);
  return {
    sent,
    mutate: () => mutate && mutate(),
    visits: () => sent.filter((message) => message.type === 'footprints.upsert')
  };
}

test('detail visit gets a unique id and keeps the numeric postId', () => {
  const first = detailPageContext();
  const second = detailPageContext();
  const a = first.visits();
  const b = second.visits();
  assert.equal(a.length, 1, 'a detail page should emit exactly one visit on load');
  assert.equal(a[0].visit.postId, '1234567890');
  assert.notEqual(a[0].visit.id, '1234567890', 'visit id must not be overwritten by post.id from spread');
  assert.notEqual(a[0].visit.id, b[0].visit.id, 'separate page loads must produce distinct visit ids');
});

test('repeated DOM mutations on the same detail page do not duplicate the visit', () => {
  const page = detailPageContext();
  assert.equal(page.visits().length, 1);
  page.mutate();
  page.mutate();
  page.mutate();
  assert.equal(page.visits().length, 1, 'same page + same post must be recorded once');
});

test('detail capture fills an initially empty visit after the post loads', async () => {
  let tick;
  let listener;
  let now = 10000;
  let text = '';
  const sent = [];
  const link = { href: 'https://x.com/example/status/1234567890' };
  const article = {
    querySelector: () => null,
    querySelectorAll: (selector) => {
      if (selector === 'a[href*="/status/"]') return [link];
      if (selector === '[data-testid="tweetText"]') return text ? [{ innerText: text }] : [];
      return [];
    }
  };
  let loaded = false;
  class FakeDate extends Date { static now() { return now; } }
  const context = {
    URL, Map, Set, Date: FakeDate, Promise, JSON, Math, String, Number, Boolean, Object, Array, Error, RegExp,
    innerHeight: 800,
    location: { href: link.href, pathname: '/example/status/1234567890', hostname: 'x.com' },
    document: { documentElement: {}, querySelectorAll: () => loaded ? [article] : [], querySelector: () => null },
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout: () => 1, setInterval: (fn) => { tick = fn; return 1; },
    clearTimeout() {}, clearInterval() {}, requestAnimationFrame: (fn) => fn(),
    chrome: { runtime: { id: 'test', getManifest: () => ({}),
      onMessage: { addListener: (fn) => { listener = fn; } },
      sendMessage: async (message) => { sent.push(message); return { ok: true }; }
    } }
  };
  vm.runInNewContext(source, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 1);
  loaded = true;
  now += 1500;
  tick();
  await new Promise((resolve) => setImmediate(resolve));
  text = '正文加载完成';
  now += 1500;
  tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.at(-1).visit.text, text);
  assert.equal(sent.at(-1).visit.id, sent[0].visit.id);
  assert.equal(sent.at(-1).visit.visitedAt, sent[0].visit.visitedAt);
  const count = sent.length;
  now += 1500;
  tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, count);
  assert.equal(listener({ type: 'memory.capture.current' }, {}, () => {}), true);
});

test('captures an article read view without a tweet container', async () => {
  const sent = [];
  const richText = { innerText: '文章第一段\n\n文章第二段' };
  const title = { innerText: '文章标题' };
  const readView = {
    matches: () => true,
    querySelector: (selector) => {
      if (selector.includes('twitterArticleRichTextView')) return richText;
      if (selector.includes('twitter-article-title')) return title;
      return null;
    },
    querySelectorAll: () => []
  };
  const context = {
    URL, Map, Set, Date, Promise, JSON, Math, String, Number, Boolean, Object, Array, Error, RegExp,
    innerHeight: 800,
    location: { href: 'https://x.com/example/status/1234567890', pathname: '/example/status/1234567890', hostname: 'x.com' },
    document: { documentElement: {}, querySelectorAll: () => [],
      querySelector: (selector) => selector === 'main [data-testid="twitterArticleReadView"]' ? readView : null },
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout: () => 1, setInterval: () => 1, clearTimeout() {}, clearInterval() {},
    requestAnimationFrame: (fn) => fn(),
    chrome: { runtime: { id: 'test', getManifest: () => ({}), onMessage: { addListener() {} },
      sendMessage: async (message) => { sent.push(message); return { ok: true }; } } }
  };
  vm.runInNewContext(source, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent[0].visit.postId, '1234567890');
  assert.equal(sent[0].visit.text, '文章标题\n\n文章第一段\n\n文章第二段');
});

test('captures the modern article body only when its link matches the current post', async () => {
  const sent = [];
  const body = { innerText: '完整正文' };
  const title = { innerText: '文章标题' };
  const makeArticle = (id) => ({
    querySelector: (selector) => selector === '.x-article-body' || selector.includes('twitterArticleRichTextView') ? body
      : selector.includes('data-article-part') ? title : null,
    querySelectorAll: (selector) => selector.includes('a[href*="/status/"]')
      ? [{ href: `https://x.com/example/article/${id}/media/1` }] : []
  });
  const context = {
    URL, Map, Set, Date, Promise, JSON, Math, String, Number, Boolean, Object, Array, Error, RegExp,
    innerHeight: 800,
    location: { href: 'https://x.com/example/status/1234567890', pathname: '/example/status/1234567890', hostname: 'x.com' },
    document: { documentElement: {}, querySelector: () => null,
      querySelectorAll: (selector) => selector === 'main article' ? [makeArticle('99'), makeArticle('1234567890')] : [] },
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout: () => 1, setInterval: () => 1, clearTimeout() {}, clearInterval() {}, requestAnimationFrame: (fn) => fn(),
    chrome: { runtime: { id: 'test', getManifest: () => ({}), onMessage: { addListener() {} },
      sendMessage: async (message) => { sent.push(message); return { ok: true }; } } }
  };
  vm.runInNewContext(source, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent[0].visit.text, '文章标题\n\n完整正文');
});

test('captures the author and text of a modern detail post', async () => {
  const sent = [];
  const author = { href: 'https://x.com/example', innerText: '作者名字' };
  const post = {
    querySelector: (selector) => selector === 'div[lang][dir="auto"].whitespace-pre-wrap' ? { innerText: '帖子正文' } : null,
    querySelectorAll: (selector) => selector === 'a[href]' ? [author]
      : selector.includes('a[href*="/status/"]') ? [{ href: 'https://x.com/example/status/1234567890' }] : []
  };
  const context = {
    URL, Map, Set, Date, Promise, JSON, Math, String, Number, Boolean, Object, Array, Error, RegExp,
    innerHeight: 800,
    location: { href: 'https://x.com/example/status/1234567890', pathname: '/example/status/1234567890', hostname: 'x.com' },
    document: { documentElement: {}, querySelector: () => null,
      querySelectorAll: (selector) => selector === 'main article' ? [post] : [] },
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout: () => 1, setInterval: () => 1, clearTimeout() {}, clearInterval() {}, requestAnimationFrame: (fn) => fn(),
    chrome: { runtime: { id: 'test', getManifest: () => ({}), onMessage: { addListener() {} },
      sendMessage: async (message) => { sent.push(message); return { ok: true }; } } }
  };
  vm.runInNewContext(source, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent[0].visit.text, '帖子正文');
  assert.equal(sent[0].visit.authorName, '作者名字');
  assert.equal(sent[0].visit.authorHandle, 'example');
});
