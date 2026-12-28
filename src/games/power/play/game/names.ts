import { Board, MERC, Order, PIECES, RESERVE, ReadonlyGameState } from '../../api';
import { IconName } from '../icons';
import { armyName, nodeName, pieceName, t } from '../i18n';
import type { SeatConfig } from '../settings';

/** As `me`: nobody is "you" (a hot seat game, a replay). Not -1, which is the mercenaries (MERC). */
export const NOBODY = -2;

/** The players' names: as typed, "Player 1", "Player 2"... for the people who typed none, and the bots' own. */
export function seatNames(seats: readonly SeatConfig[]): string[] {
  let humans = 0;
  return seats.map((seat) => {
    if (seat.kind !== 'human') return seat.name;
    humans++;
    return seat.name.trim() || t('player.default', humans);
  });
}

/** Where the names come from: a live game (a Match fits), or a replay being watched. */
export interface NameSource {
  readonly state: ReadonlyGameState;
  readonly board: Board;
}

/**
 * How the screens name places, players, armies and orders. The human playing alone is "you" (`me`;
 * NOBODY for none); `names` overrides the players' in-game names (bots play anonymously; viewers
 * show who they are; people sharing the computer go by their names).
 */
export class GameNames {
  constructor(
    private readonly match: NameSource,
    private readonly me: number,
    private readonly names: readonly string[] = [],
  ) {}

  place(node: number): string {
    return nodeName(node < 0 ? undefined : this.match.board.nodes[node]);
  }

  playerName(player: number): string {
    if (player === MERC) return t('game.mercs');
    return player === this.me ? t('common.you') : (this.names[player] ?? this.match.state.players[player].name);
  }

  /** Name used as the subject of a sentence: "you" are referred to by colour. */
  subject(player: number): string {
    if (player !== this.me) return this.playerName(player);
    return `${this.match.state.players[player].armies.map(armyName).join(' + ')} (${t('common.you').toLowerCase()})`;
  }

  ownerName(army: number): string {
    return this.playerName(this.match.state.armies[army].controller);
  }

  armyTitle(army: number): string {
    const owner = this.ownerName(army);
    return `${armyName(army)} (${this.match.state.armies[army].controller === this.me ? owner.toLowerCase() : owner})`;
  }

  orderText(o: Order): string {
    switch (o.kind) {
      case 'move':
        return t('order.move', pieceName(o.type), this.place(o.from), this.place(o.to));
      case 'buy':
        return t('order.buy', pieceName(o.type), PIECES[o.type].power);
      case 'tradeUp':
        return t('order.tradeUp', pieceName(o.type), pieceName(PIECES[o.type].up!), this.place(o.at));
      case 'makeMissile':
        return t('order.makeMissile', this.place(o.at));
      case 'launch':
        return t(
          'order.launch',
          o.target === RESERVE ? t('node.reserveOf', armyName(o.targetArmy)) : this.place(o.target),
        );
    }
  }
}

/** The piece an order is about: what moves, is bought or comes out of it. */
export function orderIcon(o: Order): IconName {
  switch (o.kind) {
    case 'move':
    case 'buy':
      return o.type;
    case 'tradeUp':
      return PIECES[o.type].up!;
    case 'makeMissile':
    case 'launch':
      return 'M';
  }
}
