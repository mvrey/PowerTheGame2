import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MERC } from '../../src/games/power/api';
import { GameNames, NOBODY, seatNames } from '../../src/games/power/play/game/names';
import { setLang } from '../../src/games/power/play/i18n';
import { SeatConfig } from '../../src/games/power/play/settings';
import { newMatch } from './helpers';

beforeAll(() => {
  vi.stubGlobal('document', { documentElement: {} });
  setLang('en');
});
afterAll(() => vi.unstubAllGlobals());

const human = (name: string): SeatConfig => ({ name, kind: 'human', armies: [] });
const bot = (name: string): SeatConfig => ({ name, kind: 'ai', armies: [], bot: 'okoye' });

describe('seat names', () => {
  it('number the people who typed no name, and skip the bots', () => {
    expect(seatNames([human(''), bot('Okoye'), human('  '), human(' Ana ')])).toEqual([
      'Player 1',
      'Okoye',
      'Player 2',
      'Ana',
    ]);
  });
});

describe('game names', () => {
  it('call a lone human "you"', () => {
    const names = new GameNames(newMatch(4), 0);
    expect(names.playerName(0)).toBe('You');
    expect(names.subject(0)).toBe('Green (you)');
    expect(names.playerName(1)).toBe('P1');
  });

  it('call everybody by name when nobody is "you"', () => {
    const names = new GameNames(newMatch(4), NOBODY, ['Ana', 'Leo', 'Eva', 'Max']);
    expect([0, 1, 2, 3].map((p) => names.playerName(p))).toEqual(['Ana', 'Leo', 'Eva', 'Max']);
    expect(names.subject(0)).toBe('Ana');
    expect(names.armyTitle(0)).toBe('Green (Ana)');
  });

  it('name the mercenaries, who are never "you"', () => {
    const names = new GameNames(newMatch(3), NOBODY, ['Ana', 'Leo', 'Eva']);
    expect(names.playerName(MERC)).toBe('Mercenaries');
    expect(names.subject(MERC)).toBe('Mercenaries');
    expect(names.armyTitle(3)).toBe('Red (Mercenaries)');
  });
});
