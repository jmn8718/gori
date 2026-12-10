import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { clear, h, icon } from '../public/js/dom.js';

const { window } = new JSDOM('<!doctype html><body></body>');
globalThis.document = window.document;

test('string children become text nodes and are never parsed as HTML', () => {
  const p = h('p', {}, '<b>bold</b><img src=x onerror=alert(1)>');
  assert.equal(p.children.length, 0);
  assert.equal(p.textContent, '<b>bold</b><img src=x onerror=alert(1)>');
});

test('attributes, classes, dataset, booleans and arrays', () => {
  const el = h(
    'button',
    {
      class: 'ds-btn',
      dataset: { id: '7' },
      'aria-label': 'Close',
      disabled: true,
      hidden: false,
      title: null,
      type: 'button',
    },
    ['a', ['b', null, false, 'c']],
  );
  assert.equal(el.className, 'ds-btn');
  assert.equal(el.dataset.id, '7');
  assert.equal(el.getAttribute('aria-label'), 'Close');
  assert.ok(el.hasAttribute('disabled'));
  assert.ok(!el.hasAttribute('hidden') && !el.hasAttribute('title'));
  assert.equal(el.textContent, 'abc');
});

test('event handlers are attached and nodes are appended as children', () => {
  let clicks = 0;
  const child = h('span', {}, 'x');
  const el = h(
    'button',
    {
      onClick: () => {
        clicks += 1;
      },
    },
    child,
  );
  el.click();
  assert.equal(clicks, 1);
  assert.equal(el.firstChild, child);
});

test('dangerous props are refused', () => {
  for (const props of [
    { innerHTML: '<b>x</b>' },
    { outerHTML: 'x' },
    { srcdoc: '<p>' },
    { onclick: 'alert(1)' },
    { onClick: 'alert(1)' },
  ]) {
    assert.throws(() => h('div', props), TypeError, JSON.stringify(props));
  }
});

test('clear empties a node and icon builds a sprite reference', () => {
  const el = h('div', {}, h('span'), 'text');
  clear(el);
  assert.equal(el.childNodes.length, 0);
  const decorative = icon('plus');
  assert.equal(decorative.getAttribute('aria-hidden'), 'true');
  assert.equal(
    decorative.querySelector('use').getAttribute('href'),
    'vendor/sprite.svg#plus',
  );
  assert.ok(decorative.classList.contains('ds-icon'));
  const labelled = icon('x', 'Close');
  assert.equal(labelled.getAttribute('role'), 'img');
  assert.equal(labelled.getAttribute('aria-label'), 'Close');
  assert.ok(!labelled.hasAttribute('aria-hidden'));
});
