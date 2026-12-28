import { expect, test } from 'vite-plus/test';
import { stillPaired, toggleMachine } from './machine-filter';

const machines = [
  { id: 'laptop', host: 'work-laptop' },
  { id: 'build', host: 'build-server' },
];

test('the first pick shows only that machine, and more can be added or taken away', () => {
  expect(toggleMachine([], 'laptop', machines)).toEqual(['laptop']);
  expect(toggleMachine(['laptop'], '', machines)).toEqual(['laptop', '']);
  expect(toggleMachine(['laptop', ''], 'laptop', machines)).toEqual(['']);
});

test('no machine and every machine both mean all of them', () => {
  expect(toggleMachine([''], '', machines)).toEqual([]);
  expect(toggleMachine(['', 'laptop'], 'build', machines)).toEqual([]);
});

test('a machine that is not paired any more stops filtering, so its choice cannot hide every chat', () => {
  expect(stillPaired(['', 'build'], machines)).toEqual(['', 'build']);
  expect(stillPaired(['gone', 'build'], machines)).toEqual(['build']);
  expect(stillPaired(['gone'], machines)).toEqual([]);
  // With nothing paired there is no filter to turn off.
  expect(stillPaired([''], [])).toEqual([]);
});
