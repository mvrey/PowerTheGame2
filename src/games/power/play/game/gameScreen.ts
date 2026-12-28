import { MERC, Match, Order, RoundReport, Snapshot, orderTimeMinutes, snapshot } from '../../api';
import { audio } from '../audio';
import { BoardView } from '../boardView';
import { clear, h, wait } from '../dom';
import { ARMY_COLORS } from '../icons';
import { armyName, nodeLabel, t } from '../i18n';
import { closeAllModals, modal, toast } from '../modal';
import { SavedGame, Setup, Speed, clearSave, saveGame, settings } from '../settings';
import { AiSeats } from './aiSeats';
import { GameClock } from './clock';
import { openPauseMenu, showEliminatedDialog, showGameOverDialog, showPlayersOutDialog } from './dialogs';
import { GameNames, NOBODY, seatNames } from './names';
import { ArmyCards } from './panels/armyCards';
import { GameLog } from './panels/gameLog';
import { RoundHeader } from './panels/header';
import { OrderPanel } from './panels/orderPanel';
import { NodeTooltip } from './panels/tooltip';
import { PlanningController } from './planning';
import { PlaybackHost, RoundPlayback } from './playback';
import { Popover } from './popover';

export interface AppApi {
  showMenu(): void;
  startGame(setup: Setup): void;
  openOptions(onClose?: () => void): void;
  openRules(onClose?: () => void): void;
}

/** 'handover': the computer is changing hands between two humans. */
type Phase = 'handover' | 'plan' | 'play' | 'over';

/** Playback speed factor of each speed setting. */
const PLAYBACK_SPEED: Record<Speed, number> = { 1: 1, 2: 2.2, 3: 5 };
/** A spectator only watches: rounds go by faster. */
const SPECTATOR_SPEEDUP = 1.6;
const SAVED_LOG_LINES = 80;

/**
 * The game in the browser. It hosts the Match: the human writes orders (PlanningController),
 * the bots think meanwhile (AiSeats), then the screen plays the round and animates it
 * (RoundPlayback). Everything else is drawn by the panels.
 *
 * Several humans share the computer (hot seat): they write their orders one after another, with
 * the board covered in between, and the round is played once all of them have handed theirs in.
 */
export class GameScreen {
  readonly el: HTMLElement;
  private readonly match: Match;
  /** Every seat played by a person, dead or alive. */
  private readonly humans: readonly number[];
  /** Several people share the computer: they go by their names, and nobody is "you". */
  private readonly hotSeat: boolean;
  /** The human giving orders (or about to, during a handover). */
  private me: number;
  /** Humans still to give their orders this round, after `me`. */
  private queue: number[] = [];
  private readonly names: GameNames;
  private readonly clock: GameClock;
  private readonly ai: AiSeats;
  private readonly board: BoardView;
  private readonly planning: PlanningController;
  private readonly playback: RoundPlayback;
  private readonly header = new RoundHeader();
  private readonly cards: ArmyCards;
  private readonly orderPanel = new OrderPanel();
  private readonly log: GameLog;
  private readonly tooltip: NodeTooltip;

  private phase: Phase = 'plan';
  private phaseLabel = '';
  private spectating = false;
  /** False once the screen is closed: pending work must stop. */
  private alive = true;
  /** Round and referee being shown; the engine state is already one round ahead during playback. */
  private shownRound = 1;
  private shownReferee = 0;

  private readonly hintEl = h('div.hint');
  private readonly bannerEl = h('div.banner');
  private readonly popoverEl = h('div.popover');
  private readonly handoverEl = h('div.handover');
  private readonly flyLayer = h('div.fly-layer');
  private readonly boardWrap = h('div.board-wrap');
  private bannerTimer = 0;

  constructor(
    private readonly app: AppApi,
    private readonly setup: Setup,
    saved?: SavedGame,
  ) {
    this.match = saved ? Match.restore(saved.state) : Match.create(setup);
    this.humans = setup.players.flatMap((p, i) => (p.kind === 'human' ? [i] : []));
    this.hotSeat = this.humans.length > 1;
    this.me = this.humans[0];
    this.names = new GameNames(this.match, this.solo, this.hotSeat ? seatNames(setup.players) : []);
    this.ai = new AiSeats(this.match, setup.players);
    this.log = new GameLog(saved?.log ?? []);
    this.clock = new GameClock({
      elapsedMs: saved?.elapsedMs ?? 0,
      gameLimit: setup.gameLimit,
      isRunning: () => this.canGiveOrders,
      onTick: () => this.renderHeader(),
      onLastRound: () => this.showBanner(t('banner.last'), 1800),
      onTimeUp: () => {
        toast(this.hotSeat ? t('game.timeUpOf', this.names.playerName(this.me)) : t('game.timeUp'));
        void this.submit(true);
      },
    });
    this.board = new BoardView(this.match.board, {
      click: (node) => this.planning.onNode(node),
      hover: (node, event) => this.onHover(node, event),
      label: nodeLabel,
    });
    this.planning = new PlanningController({
      match: this.match,
      me: () => this.me,
      board: this.board,
      names: this.names,
      popover: new Popover(this.popoverEl, this.boardWrap),
      isPlanning: () => this.phase === 'plan',
      canGiveOrders: () => this.canGiveOrders,
      submitLabel: () => this.submitLabel,
      changed: () => this.renderAll(),
      pause: () => this.clock.pause(),
      resume: () => this.clock.resume(),
    });
    this.cards = new ArmyCards(this.planning);
    this.tooltip = new NodeTooltip(this.names);
    this.playback = new RoundPlayback(this.playbackHost(), snapshot(this.match.state));

    this.boardWrap.append(this.board.root, this.bannerEl, this.popoverEl, this.handoverEl);
    this.boardWrap.style.setProperty('--ratio', String(this.board.ratio));
    this.el = h(
      'div.game',
      null,
      h('aside.left', null, this.cards.el),
      h('main.center', null, this.boardWrap),
      h(
        'aside.right',
        null,
        this.header.el,
        this.hintEl,
        this.orderPanel.sheetEl,
        this.orderPanel.actionsEl,
        this.log.titleEl,
        this.log.el,
      ),
      this.flyLayer,
      this.tooltip.el,
    );
    this.el.addEventListener('contextmenu', (e) => {
      if (!this.planning.hasSelection) return;
      e.preventDefault();
      this.planning.cancelSelection();
    });
    window.addEventListener('keydown', this.onKey);
    this.clock.start();
    audio.setMood('game');
    if (!saved) audio.sfx('strtgame');
    if (!this.livingHumans.length) this.spectating = true;
    queueMicrotask(() => this.startRound());
  }

  destroy(): void {
    this.alive = false;
    this.ai.stop();
    this.clock.stop();
    window.removeEventListener('keydown', this.onKey);
  }

  // ------------------------------------------------------------------- flow

  private get livingHumans(): number[] {
    return this.humans.filter((p) => this.match.state.players[p].alive);
  }

  /** The human playing alone, or NOBODY in a hot seat game. */
  private get solo(): number {
    return this.hotSeat ? NOBODY : this.humans[0];
  }

  /** The round is being planned, even if the computer is changing hands right now. */
  private get isPlanningRound(): boolean {
    return this.phase === 'plan' || this.phase === 'handover';
  }

  /** The orders are carried out at once only when nobody else has to give theirs. */
  private get submitLabel(): string {
    return t(this.queue.length ? 'game.handIn' : 'game.submit');
  }

  /** Debug aid: #autoplay in the URL. */
  private get isAutoplay(): boolean {
    return location.hash.includes('autoplay');
  }

  private get canGiveOrders(): boolean {
    return this.phase === 'plan' && !this.spectating;
  }

  private startRound(): void {
    if (!this.alive) return;
    const state = this.match.state;
    this.shownRound = state.round;
    this.shownReferee = state.referee;
    const heading = t('log.round', state.round);
    if (this.log.last !== heading) this.log.push(heading);
    else this.log.render();
    this.persist();
    this.ai.startThinking(() => {
      if (this.alive && this.isPlanningRound) this.renderCards();
    });
    if (state.round > 1) audio.sfx('new_rnd');
    this.queue = this.spectating ? [] : this.livingHumans;
    if (this.spectating) this.plan();
    else this.nextHuman();
    // A handover announces the round itself.
    if (this.phase !== 'handover') this.showBanner(this.roundTitle(), 1100);
    if (this.spectating) void this.submit(true);
  }

  private roundTitle(): string {
    return this.clock.isLastRound ? t('banner.last') : t('banner.round', this.shownRound);
  }

  /** The next human's turn to give orders. With others around, the board is covered until they are ready. */
  private nextHuman(): void {
    this.me = this.queue.shift()!;
    if (this.livingHumans.length === 1 || this.isAutoplay) {
      this.plan();
      return;
    }
    this.phase = 'handover';
    this.phaseLabel = t('game.phase.plan');
    // Nothing of the previous player's orders may stay on screen.
    this.planning.reset();
    this.tooltip.hide();
    this.renderAll();
  }

  /** The current human starts writing orders, on a clock of their own. */
  private plan(): void {
    this.phase = 'plan';
    this.phaseLabel = t('game.phase.plan');
    this.planning.reset();
    const minutes = orderTimeMinutes(this.match.state.mode);
    this.clock.startOrderTimer(this.setup.orderTimer ? minutes * 60 * 1000 : Infinity);
    this.renderAll();
    if (this.isAutoplay && !this.spectating) void this.autoplay();
  }

  /** Debug aid (#autoplay in the URL): the balanced general plays the human seats. */
  private async autoplay(): Promise<void> {
    const round = this.match.state.round;
    const me = this.me;
    const stillPlanning = () =>
      this.alive && this.phase === 'plan' && this.match.state.round === round && this.me === me;
    await this.ai.done;
    await wait(300);
    if (!stillPlanning()) return;
    try {
      const orders = await this.ai.standIn(me);
      if (!stillPlanning()) return;
      for (const o of orders) this.planning.tryAdd(o);
      void this.submit(true);
    } catch {
      // Aborted: the screen was closed.
    }
  }

  private persist(): void {
    saveGame({
      v: 3,
      setup: this.setup,
      state: this.match.exportState(),
      elapsedMs: this.clock.elapsedMs,
      log: this.log.recent(SAVED_LOG_LINES),
    });
  }

  /** Hands in the human's orders. After the last human: waits for the bots, plays the round and shows it. */
  private async submit(auto = false): Promise<void> {
    if (this.phase !== 'plan') return;
    if (!auto && !this.planning.orders.length && !this.spectating && this.planning.anyOrderPossible) {
      this.confirmNoOrders();
      return;
    }
    this.phase = 'play';
    this.planning.cancelSelection();
    closeAllModals();
    this.clock.clearPauses();
    if (!this.spectating) {
      const result = this.match.submit(this.me, this.planning.orders);
      if (!result.accepted) console.error('Orders refused', result);
    }
    if (this.queue.length) {
      this.nextHuman();
      return;
    }

    const playing = this.livingHumans;
    this.phaseLabel = t('game.phase.exec');
    this.playback.skipping = false;
    this.playback.frame = snapshot(this.match.state);
    this.renderAll();
    if (this.ai.anyThinking) this.setHint(t('game.waitingAi'));
    await this.ai.done;
    if (!this.alive) return;

    const report = this.match.resolveRound({ snapshots: true, lastRound: this.clock.isLastRound });
    if (import.meta.env.DEV) (window as unknown as Record<string, unknown>).__round = report;
    if (this.match.state.over) clearSave();
    await this.playRound(report);
    if (!this.alive) return;

    if (this.match.state.over) {
      this.phase = 'over';
      this.renderAll();
      this.showGameOver();
      return;
    }
    const living = this.livingHumans;
    if (!living.length && !this.spectating) {
      this.renderAll();
      this.showEliminated();
    } else if (living.length < playing.length) {
      this.renderAll();
      const out = playing.filter((p) => !living.includes(p));
      showPlayersOutDialog(
        out.map((p) => this.names.playerName(p)),
        () => this.startRound(),
      );
    } else {
      this.startRound();
    }
  }

  /** Giving no orders costs a Power: make sure it is on purpose. */
  private confirmNoOrders(): void {
    this.clock.pause();
    modal(
      this.submitLabel,
      [h('p', null, t('game.noneWarning'))],
      [
        { label: t('common.cancel') },
        {
          label: t('common.confirm'),
          primary: true,
          action: () => {
            void this.submit(true);
          },
        },
      ],
      { onClose: () => this.clock.resume() },
    );
  }

  private async playRound(report: RoundReport): Promise<void> {
    const speed = PLAYBACK_SPEED[settings.speed] * (this.spectating ? SPECTATOR_SPEEDUP : 1);
    this.renderSheet();
    this.setHint('');
    await this.playback.play(report.before, report.events, speed);
    this.playback.showFrame(snapshot(this.match.state));
    this.renderSheet();
    this.renderHeader();
  }

  private onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Enter' && e.repeat) {
      // A held key must not run on into the next player's turn, or confirm a dialog it opened.
      e.preventDefault();
      return;
    }
    if (document.querySelector('.backdrop')) return;
    if (e.key === 'Escape') {
      if (this.planning.hasSelection) this.planning.cancelSelection();
      else if (this.phase !== 'over') this.openPause();
    } else if (this.phase === 'handover' && e.key === 'Enter') {
      e.preventDefault();
      this.plan();
    } else if (this.phase === 'play' && (e.key === ' ' || e.key === 'Enter')) {
      e.preventDefault();
      this.playback.skipping = true;
    } else if (this.canGiveOrders) {
      if (e.key === 'Enter') {
        e.preventDefault();
        void this.submit();
      } else if (e.key === 'Backspace' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z')) {
        e.preventDefault();
        this.planning.undoLast();
      }
    }
  };

  // -------------------------------------------------------------- rendering

  /** What the board shows: the draft of the human's orders while planning, the playback frame otherwise. */
  private get view(): Snapshot {
    return this.isPlanningRound ? snapshot(this.planning.draft) : this.playback.frame;
  }

  private renderAll(): void {
    const view = this.view;
    this.board.render(view);
    this.renderMarks();
    this.renderCards(view);
    this.renderHeader();
    this.renderSheet();
    this.renderHint();
    this.renderHandover();
  }

  /** The cover between two humans: who is next, and nothing about anybody's orders. */
  private renderHandover(): void {
    const open = this.phase === 'handover';
    this.handoverEl.classList.toggle('open', open);
    clear(this.handoverEl);
    if (!open) return;
    const name = this.names.playerName(this.me);
    this.handoverEl.append(
      h('p.muted', null, this.roundTitle()),
      h('h2', null, t('game.handOver', name)),
      h(
        'div',
        null,
        ...this.match.state.players[this.me].armies.map((a) =>
          h('span.army-tag', { style: `--fill:${ARMY_COLORS[a].fill};--ink:${ARMY_COLORS[a].ink}` }, armyName(a)),
        ),
      ),
      h('p.muted', null, t('game.handOver.text')),
      h('button.btn.primary.big', { onclick: () => this.plan() }, t('game.handOver.ready', name)),
    );
  }

  private renderMarks(): void {
    const planning = this.phase === 'plan';
    const { marks, arrows } = planning ? this.planning.marks() : { marks: new Map(), arrows: [] };
    this.board.setMarks(marks);
    this.board.setArrows(arrows);
    this.boardWrap.classList.toggle('targeting', planning && this.planning.isTargeting);
  }

  private renderCards(view: Snapshot = this.view): void {
    this.cards.render({
      view,
      state: this.match.state,
      // While a round is played, the cards of a hot seat game are nobody's in particular.
      me: this.isPlanningRound ? this.me : this.solo,
      canGiveOrders: this.canGiveOrders,
      activePlayer: this.playback.activePlayer,
      referee: this.shownReferee,
      statusOf: (controller) => this.planningStatus(controller),
      ownerName: (army) => this.names.ownerName(army),
    });
  }

  /** "Ready" next to the armies of whoever has handed in orders while the round is planned; bots are "thinking" until then. */
  private planningStatus(controller: number): string {
    if (controller === MERC || !this.isPlanningRound) return '';
    if (this.match.hasSubmitted(controller)) return t('game.ready');
    return this.ai.isAi(controller) ? t('game.thinking') : '';
  }

  private renderHeader(): void {
    this.header.render({
      round: this.shownRound,
      phase: this.phaseLabel,
      orderMsLeft: this.canGiveOrders && this.setup.orderTimer ? this.clock.orderMsLeft : null,
      gameLimit: this.setup.gameLimit ? { lastRound: this.clock.isLastRound, msLeft: this.clock.gameMsLeft } : null,
      mapId: this.match.state.map,
      refereeName: this.names.playerName(this.shownReferee),
      onMenu: () => this.openPause(),
    });
  }

  private renderSheet(): void {
    const describe = (o: Order) => this.names.orderText(o);
    if (this.canGiveOrders) {
      this.orderPanel.showPlanning({
        title: this.hotSeat ? t('game.ordersOf', this.names.playerName(this.me)) : t('game.orders'),
        submitLabel: this.submitLabel,
        orders: this.planning.orders,
        max: this.planning.maxOrders,
        describe,
        onRemove: (index) => this.planning.removeOrder(index),
        onUndo: () => this.planning.undoLast(),
        onClear: () => this.planning.clearOrders(),
        onSubmit: () => void this.submit(),
      });
      return;
    }
    const active = this.playback.activePlayer;
    this.orderPanel.showPlayback({
      title:
        active === -1
          ? null
          : active === this.solo
            ? t('game.ordersYours')
            : t('game.ordersOf', this.names.playerName(active)),
      played: this.playback.played,
      describe,
      onSkip:
        this.phase === 'play'
          ? () => {
              this.playback.skipping = true;
            }
          : null,
    });
  }

  private renderHint(): void {
    this.setHint(this.canGiveOrders ? this.planning.hint() : '');
  }

  private setHint(text: string): void {
    this.hintEl.textContent = text;
    this.hintEl.classList.toggle('open', !!text && settings.hints);
  }

  private setPhase(label: string): void {
    if (this.phaseLabel === label) return;
    this.phaseLabel = label;
    this.renderHeader();
  }

  private showBanner(text: string, ms: number): void {
    this.bannerEl.textContent = text;
    this.bannerEl.classList.add('open');
    clearTimeout(this.bannerTimer);
    this.bannerTimer = window.setTimeout(() => this.bannerEl.classList.remove('open'), ms);
  }

  private onHover(node: number | null, event?: MouseEvent): void {
    if (node === null || !event) this.tooltip.hide();
    else this.tooltip.show(node, this.view, event);
  }

  private playbackHost(): PlaybackHost {
    return {
      board: this.board,
      boardWrap: this.boardWrap,
      flyLayer: this.flyLayer,
      cards: this.cards,
      log: this.log,
      names: this.names,
      me: this.solo,
      isHuman: (player) => this.humans.includes(player),
      state: () => this.match.state,
      isAlive: () => this.alive,
      isPaused: () => this.clock.paused,
      setPhase: (label) => this.setPhase(label),
      showBanner: (text, ms) => this.showBanner(text, ms),
      showFrame: (view) => {
        this.board.render(view);
        this.renderCards(view);
      },
      showOrders: () => this.renderSheet(),
    };
  }

  // ----------------------------------------------------------------- dialogs

  private openPause(): void {
    openPauseMenu({
      pause: () => this.clock.pause(),
      resume: () => this.clock.resume(),
      isOpen: () => this.alive,
      openOptions: (onClose) => this.app.openOptions(onClose),
      openRules: (onClose) => this.app.openRules(onClose),
      onOptionsClosed: () => {
        this.board.relabel();
        this.renderAll();
        this.log.relabel();
      },
      onQuit: () => {
        if (!this.match.state.over) this.persist();
        this.app.showMenu();
      },
    });
  }

  private showEliminated(): void {
    audio.setMood('lose');
    showEliminatedDialog(
      this.hotSeat,
      () => {
        this.spectating = true;
        audio.setMood('game');
        this.startRound();
      },
      () => void this.finishInstantly(),
    );
  }

  /** Plays the rest of the game without animation and shows the result. */
  private async finishInstantly(): Promise<void> {
    await this.ai.finishGame();
    if (!this.alive) return;
    clearSave();
    this.phase = 'over';
    this.playback.frame = snapshot(this.match.state);
    this.renderAll();
    this.showGameOver();
  }

  private showGameOver(): void {
    const won = this.match.state.winners.some((p) => this.humans.includes(p));
    audio.setMood(won ? 'win' : 'lose');
    if (!won) audio.voice('pwr_crpt', true);
    showGameOverDialog({
      state: this.match.state,
      humans: this.humans,
      elapsedMs: this.clock.elapsedMs,
      playerName: (p) => this.names.playerName(p),
      subject: (p) => this.names.subject(p),
      onMenu: () => this.app.showMenu(),
      onRematch: () => this.app.startGame(this.setup),
    });
  }
}
