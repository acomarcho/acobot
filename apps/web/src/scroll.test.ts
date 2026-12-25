import { expect, test } from 'vite-plus/test';
import { follows, markerPreview, markerWindow } from './scroll';

test('jump window follows the reader and clamps at both ends, including shorter touch lists', () => {
  const turns = Array.from({ length: 200 }, (_, i) => i + 1);
  expect(markerWindow(turns, 0, 31)).toEqual(turns.slice(0, 31));
  expect(markerWindow(turns, 99, 31)).toEqual(turns.slice(84, 115));
  expect(markerWindow(turns, 199, 31)).toEqual(turns.slice(169));
  expect(markerWindow(turns, 99, 5)).toEqual([98, 99, 100, 101, 102]);
  expect(markerWindow([1, 2], 1, 31)).toEqual([1, 2]);
});
test('the message list shows what another chat sent, not its header', () => {
  const relayed =
    'From acobot chat 7f0e7ae2-e7aa-409d-b19e-61fe82130c91:\nIdea: Pull tab + list (worktree ~/rail-work/pull-tab)';
  expect(markerPreview(relayed)).toEqual({
    relayed: true,
    text: 'Idea: Pull tab + list (worktree ~/rail-work/pull-tab)',
  });
  expect(markerPreview('From acobot chat acobox:28d85209-36b8-4086-87d1-40ecc5f9f956:\nDone.').text).toBe('Done.');
  expect(markerPreview('pull tab + list is nice actually')).toEqual({
    relayed: false,
    text: 'pull tab + list is nice actually',
  });
  expect(markerPreview('From acobot chat is a phrase I typed myself')).toEqual({
    relayed: false,
    text: 'From acobot chat is a phrase I typed myself',
  });
  expect(markerPreview('')).toEqual({ relayed: false, text: 'Attachment' });
});

test('a chat follows the reply until the reader moves up, and again once they come down near the bottom', () => {
  // Was it following, where the view is, where it was, and how far the bottom is.
  const cases: [boolean, number, number, number, boolean][] = [
    // Nothing moved, as when our own jump is reported after the reader's wheel already stopped it.
    [true, 1000, 1000, 0, true],
    [false, 1000, 1000, 24, false],
    // A trackpad moves a few pixels at a time, so any move up counts.
    [true, 992, 1000, 8, false],
    // The page got shorter and pulled the view up with it: still at the bottom, so not the reader.
    [true, 800, 1000, 0, true],
    // Coming down follows again near the bottom, which moves away while the reply grows.
    [false, 1400, 1000, 119, true],
    [false, 1400, 1000, 120, false],
  ];
  for (const [was, top, lastTop, fromBottom, now] of cases)
    expect(follows(was, top, lastTop, fromBottom), `${was} ${lastTop} to ${top}, ${fromBottom} left`).toBe(now);
});
