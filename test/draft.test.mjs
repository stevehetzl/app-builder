import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDraft } from '../lib/draft.ts';
import { MAX_PAGE_BYTES } from '../lib/pages.ts';

test('a new app has no page until it is written', () => {
    const draft = createDraft(null);
    assert.throws(() => draft.read(), /no page yet/);
    assert.throws(() => draft.edit('a', 'b'), /no page yet/);
    assert.equal(draft.changed(), null);
    draft.write('<p>Hi</p>');
    assert.equal(draft.read(), '<p>Hi</p>');
    assert.equal(draft.changed(), '<p>Hi</p>');
});

test('a page that ends as it began hasn’t changed', () => {
    const draft = createDraft('<p>Hi</p>');
    draft.edit('Hi', 'Bye');
    assert.equal(draft.changed(), '<p>Bye</p>');
    draft.edit('Bye', 'Hi');
    assert.equal(draft.changed(), null);
});

test('an edit replaces one exact piece, as it is written', () => {
    const draft = createDraft('<p>one</p><p>aaa</p>');
    draft.edit('one', "$& $1 $' two");
    assert.equal(draft.read(), "<p>$& $1 $' two</p><p>aaa</p>");
    assert.throws(() => draft.edit('three', 'x'), /doesn’t have that exact text/);
    assert.throws(() => draft.edit('<p>', 'x'), /more than once/);
    // Also when the two overlap
    assert.throws(() => draft.edit('aa', 'x'), /more than once/);
    assert.throws(() => draft.edit('', 'x'), /can’t be empty/);
    assert.equal(draft.read(), "<p>$& $1 $' two</p><p>aaa</p>");
});

test('a page over the limit, counted in bytes, or an empty one is refused and the draft stays', () => {
    const draft = createDraft('<p>Hi</p>');
    const tooLarge = new RegExp(`${MAX_PAGE_BYTES + 2} bytes, and the most is ${MAX_PAGE_BYTES}`);
    assert.throws(() => draft.write('é'.repeat(MAX_PAGE_BYTES / 2 + 1)), tooLarge);
    assert.throws(() => draft.edit('Hi', 'x'.repeat(MAX_PAGE_BYTES)), /the most is/);
    assert.throws(() => draft.write(' \n'), /can’t be empty/);
    assert.throws(() => draft.edit('<p>Hi</p>', ''), /can’t be empty/);
    assert.equal(draft.changed(), null);
    draft.write('x'.repeat(MAX_PAGE_BYTES));
    assert.equal(draft.changed().length, MAX_PAGE_BYTES);
});
