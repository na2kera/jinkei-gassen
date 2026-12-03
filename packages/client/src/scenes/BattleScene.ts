// 戦闘の画面。BattleSource から届く場面と出来事だけを描く（engine の状態は読まない。design §2、§5.2）。
// 向きが変わっても source と補間はそのままにして、表示物だけを組み直す（作り直すと戦いが最初に戻るため）。
// 演出（火花・矢・突入・敗走・全滅・号令の旗）も、場面と出来事から見た目だけを作る。場面の値は変えない。
// チュートリアル（design §8.6）では、進み具合（session.tutorial）を毎フレーム見て、指示の一行と押せるボタンを直す。

import {
  DT,
  MAX_ORDERS,
  ORDER_KINDS,
  ROUT_TICKS,
  ORDER_TARGETS,
  TUTORIAL_ORDER,
  type BattleEvent,
  type BattleSummary,
  type Field,
  type OrderKind,
  type OrderTarget,
  type ReserveFrom,
  type Side,
  type UnitView,
} from '@jinkei/engine';
import Phaser from 'phaser';
import { arrowLife, effectCounts, Effects } from '../art/effects.ts';
import { countFor, DRAW_MS, LOOSE_JITTER_MS, LOOSE_MS, unitStruck } from '../art/stack/squad.ts';
import { drawFieldFrame } from '../art/field.ts';
import { Forest, Ground, Scenery } from '../art/stack/ground.ts';
import { fieldHeight } from '../art/stack/height.ts';
import { gateFromWalls, terrainGroups, type GateCell } from '../art/stack/props.ts';
import { SquadSprite } from '../art/stack/SquadSprite.ts';
import { stackTextures } from '../art/stack/stackTextures.ts';
import { drawDrum, drawSurviveIcon } from '../art/icons.ts';
import { COLOR, css } from '../art/palette.ts';
import {
  playArrow,
  playClash,
  playDraw,
  playFogClear,
  playGateBreak,
  playImpact,
  playLose,
  playOrderDrum,
  playRout,
  playWin,
} from '../audio/sfx.ts';
import type { BattleFrame, BattleSource } from '../battle/BattleSource.ts';
import { BoardView, type Cam } from '../battle/BoardView.ts';
import { BattleCamera } from '../battle/camera.ts';
import { pickSquad } from '../battle/pick.ts';
import { nextView, type ViewMode } from '../battle/viewMode.ts';
import { followInspect, type Inspect } from '../battle/inspect.ts';
import { FrameInterpolator, type UnitSample } from '../battle/interp.ts';
import { MELEE_DIST, pairKey, SPARK_WAIT_MS, StrikeTracker, type FightUnit, type Relation } from '../battle/fight.ts';
import { debug, pushCapped } from '../debug.ts';
import { battlePanel, battleReserveButtons, CELL, getLayout, LAYOUT_EVENT, tutorialLine, tutorialNext, type Rect } from '../layout.ts';
import { reserveNoticeAt, summonShown } from '../battle/reserveUi.ts';
import { pvp } from '../net/pvp.ts';
import { RemoteBattleSource } from '../net/RemoteBattleSource.ts';
import { savedView, saveView } from '../save.ts';
import { session } from '../session.ts';
import { Button } from '../ui/Button.ts';
import { addHitObstacle, FIELD_FRAME, padRect } from '../ui/hitRegistry.ts';
import { holdWake, releaseWake } from '../wake.ts';
import { ORDER_LABEL, RESERVE_FROM_LABEL, RESERVE_LABEL, TARGET_LABEL, VIEW_LABEL, VIEW_LABEL_SHORT, wingForViewer } from '../ui/labels.ts';
import { addMuteButton } from '../ui/mute.ts';
import { drawBox } from '../ui/panel.ts';
import { unitBoxAt } from '../ui/unitBox.ts';
import { addText } from '../ui/text.ts';
import { checkFit } from '../ui/overflow.ts';
import { blinkOn, resumeTutorialBattle, tutorialAct } from '../tutorial/run.ts';
import { line, lit, type TutorialAction } from '../tutorial/steps.ts';

/** 号令の表示を出しておく長さ（ミリ秒） */
const ANNOUNCE_MS = 2000;
/** 号令がかかった部隊の旗がはためく長さ（ミリ秒） */
const WAVE_MS = 900;
/** 決着の表示を出してから結果の画面へ移るまで（ミリ秒） */
const END_DELAY_MS = 2200;
/** 「やめる」を2回押すまでの猶予（ミリ秒）。押し間違いで戦いが消えないよう、1回目は確かめるだけにする */
const QUIT_ARM_MS = 2500;

/**
 * 戦闘の画面に渡すもの。BattleSource を作るのは呼ぶ側（1人用は配置の画面、対戦は部屋の画面）。
 * viewer は見る側の陣営で、自軍かどうか・色・号令・上下の向きはすべてこれで決める。
 */
export interface BattleSceneData {
  source: BattleSource;
  field: Field;
  viewer: Side;
  /** 号令の欄を出すか（第1章の前半の面は出さない） */
  orders: boolean;
  /**
   * 「やめる」を確かめたあとに呼ぶ（1人用は配置の画面へ、対戦は部屋を出る）。
   * 呼ぶ側のシーンはもう止まっているので、戦闘の画面自身を渡して、そこから次の画面を始めてもらう。
   */
  onQuit: (battle: Phaser.Scene) => void;
  /** 「やめる」のボタンの文字（対戦では「出る」） */
  quitLabel?: string;
  /** 決着の表示を出し終えたら呼ぶ。省略すると結果の画面（Result）へ移る */
  onFinished?: (battle: Phaser.Scene) => void;
  /**
   * 戦場を上下左右に返して描くか。省略すると viewer が 1 のとき返す（1人用で陣営1から見るとき）。
   * 対戦の場面はサーバーが「自分が下」に返し済みなので false を渡す（二重に返さない）。
   */
  flip?: boolean;
  /** 結果の画面に渡す面の id（対戦では空） */
  stageId: string;
  /** 配置中に霧で隠していたマス。開戦の瞬間に晴れる演出を出す */
  fog?: { col: number; row: number }[];
  /** 時間切れまで守り切れば勝ちの面（win が survive）。残り時間の所に小さな印を付ける */
  survive?: boolean;
  /**
   * チュートリアルの戦い（design §8.6）。視点は真上に固定し、視点・倍速・遊軍のボタンを隠し、「やめる」の場所に「飛ばす」を出す。
   * 号令は進み具合（session.tutorial）が許すものだけ。決着のあとは結果を残さず、onFinished を呼ぶ
   */
  tutorial?: boolean;
}

export class BattleScene extends Phaser.Scene {
  private source: BattleSource | null = null;
  private field!: Field;
  private viewer: Side = 0;
  private lastMarksLeft = -1;
  private interp = new FrameInterpolator();
  private speed = 1;
  private totalOrders = MAX_ORDERS;
  private ordersShown = true;
  private onQuit: BattleSceneData['onQuit'] = (b) => b.scene.start('Deploy');
  private quitLabel = 'やめる';
  private onFinished: BattleSceneData['onFinished'] | null = null;
  private flip = false;
  private fog: { col: number; row: number }[] = [];
  private fogCleared = false;
  private survive = false;
  /** 視点（design §5.7、§5.8）。選んだ視点は保存し、次の戦いでも使う */
  private mode: ViewMode = 'right';
  /** カメラの状態（表示物の作り直しとは別に持つ。design §14.4） */
  private camera = new BattleCamera('right');
  /** 前のコマのカメラ（変わったときだけ、地面と木を描き直す） */
  private lastCam: Cam | null = null;
  private ground: Ground | null = null;
  private forest: Forest | null = null;
  /** 立った地形（柵・城壁・城門。design §16.5） */
  private scenery: Scenery | null = null;
  /** 地形の揃いを頼んだか（頼んだときだけ、終わりで捨てる。design §16.4） */
  private terrainRequested = false;
  /** 門が破れたことを、もう地面に描いたか（作り直しでは演出を出さない） */
  private gateBroken = false;
  private soldierLayer!: Phaser.GameObjects.Container;
  private markLayer!: Phaser.GameObjects.Container;
  /** 現れた遊軍の「遊軍」の知らせ（部隊の id と、消す時刻。0 はまだ出していない）。作り直しても続けて出すよう、表示物とは別に持つ */
  private reserveNotices: { unit: number; until: number }[] = [];
  /** 戦場の描き場所（標準の戦場 10 列 × 12 行ぶん。斜めや横からのときは戦場より縦に広い） */
  private area: Rect = { x: 0, y: 0, w: 0, h: 0 };
  private viewButton: Button | null = null;
  private fogLayer!: Phaser.GameObjects.Container;
  private stageId = '';
  private quitArmedUntil = 0;
  private quitButton: Button | null = null;
  private selectedTarget: OrderTarget | null = null;
  private routStart = new Map<number, number>();
  private announceQueue: { text: string; until: number }[] = [];
  /** 描く刻みが追いつくまで待っている出来事（場面より先に届くので、絵と合わせて出す） */
  private pendingEvents: BattleEvent[] = [];
  private waveUntil = new Map<number, number>();
  /** 弓兵が次に一斉射を決める時刻（リズムの時計。design §17.5） */
  private nextShot = new Map<number, number>();
  private nextSpark = new Map<number, number>();
  /** リズムの時計（実時間 × 倍速を足したもの）と、前のコマの値（design §17.4） */
  private beat = 0;
  private prevBeat = 0;
  /** 近接の攻めの関係と、短い途切れの保ち（design §17.4） */
  private readonly strikes = new StrikeTracker();
  /** 火花の出す番（組の鍵 → 番になったときのリズムの時計。design §17.7） */
  private sparkDue = new Map<number, number>();
  /** 弓兵の一斉射の予定（部隊 → 放つ時刻（リズムの時計）と相手。design §17.5） */
  private volleys = new Map<number, { at: number; target: number; tx: number; ty: number; fired: boolean }>();
  private readonly fightUnits: FightUnit[] = [];
  private readonly fightById = new Map<number, FightUnit>();
  private readonly byId = new Map<number, UnitSample>();
  private ended = false;
  private endShownAt = 0;
  private summary: BattleSummary | null = null;
  private inspect: Inspect | null = null;
  private tutorial = false;
  /** 最後に画面へ映したチュートリアルの手順（変わったら、一行とボタンを直す） */
  private tutorialShown = '';
  private tutorialText: Phaser.GameObjects.Text | null = null;
  private nextButton: Button | null = null;

  // 表示物（向きが変わると作り直す）
  private fv!: BoardView;
  private root!: Phaser.GameObjects.Container;
  /** 戦場の障害物を名簿から外す（design §9.9-3） */
  private fieldHit: (() => void) | null = null;
  private effects: Effects | null = null;
  private sprites = new Map<number, SquadSprite>();
  private timeText!: Phaser.GameObjects.Text;
  private marks!: Phaser.GameObjects.Graphics;
  private markRects: Rect[] = [];
  private speedButton: Button | null = null;
  private targetButtons = new Map<OrderTarget, Button>();
  private orderButtons = new Map<OrderKind, Button>();
  /** 「遊軍 左から」「遊軍 右から」。自分に遊軍がいる戦いだけ作る */
  private reserveButtons = new Map<ReserveFrom, Button>();
  private noticeBox!: Phaser.GameObjects.Graphics;
  private noticeTexts: Phaser.GameObjects.Text[] = [];
  private announceBox!: Phaser.GameObjects.Graphics;
  private announceText!: Phaser.GameObjects.Text;
  private infoBox!: Phaser.GameObjects.Graphics;
  private infoText!: Phaser.GameObjects.Text;
  private endBox!: Phaser.GameObjects.Graphics;
  private endText!: Phaser.GameObjects.Text;

  constructor() {
    super('Battle');
  }

  init(data: Partial<BattleSceneData>): void {
    this.source = data.source ?? null;
    if (data.field) this.field = data.field;
    this.viewer = data.viewer ?? 0;
    this.ordersShown = data.orders ?? true;
    this.onQuit = data.onQuit ?? ((b) => b.scene.start('Deploy'));
    this.quitLabel = data.quitLabel ?? 'やめる';
    this.onFinished = data.onFinished ?? null;
    this.flip = data.flip ?? this.viewer === 1;
    this.fog = data.fog ?? [];
    this.fogCleared = this.fog.length === 0;
    this.survive = data.survive ?? false;
    this.tutorial = data.tutorial === true && session.tutorial !== null;
    // チュートリアルは右斜めに固定し、保存した視点は読まない・書かない（design §14.11）
    this.mode = this.tutorial ? 'right' : savedView();
    // 戦闘の画面に入ったとき・途中に入り直したときは、保存してある向きの止まったカメラから始める（回さない）
    this.camera = new BattleCamera(this.mode);
    this.gateBroken = false;
    this.stageId = data.stageId ?? '';
  }

  create(): void {
    debug.scene = 'Battle';
    // 対戦で pvp.ts が予約した画面が始まったことを知らせる（1人用では何もしない）
    pvp.arrived('Battle');
    debug.view = null;
    debug.frameTicks = [];
    debug.events = [];
    debug.announcements = [];
    this.interp = new FrameInterpolator();
    this.speed = 1;
    this.selectedTarget = null;
    this.routStart = new Map();
    this.announceQueue = [];
    this.reserveNotices = [];
    this.pendingEvents = [];
    this.waveUntil = new Map();
    this.nextShot = new Map();
    this.nextSpark = new Map();
    this.beat = 0;
    this.prevBeat = 0;
    this.strikes.clear();
    this.sparkDue = new Map();
    this.volleys = new Map();
    this.ended = false;
    this.endShownAt = 0;
    this.summary = null;
    this.inspect = null;
    this.sprites = new Map();
    this.targetButtons = new Map();
    this.orderButtons = new Map();
    this.reserveButtons = new Map();
    this.fieldHit = null;
    // 画面を消さないのは1人用の戦闘のあいだだけ（design §9.5）。シーンを出るとき（結果の画面へ進むときも）外す。
    // 下の早い戻りの前に受け手を付ける（配置の画面が押した流れで入れた理由を、残さないため）
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => releaseWake('battle'));

    const source = this.source;
    if (!source || !this.field) {
      // 開発中の読み込み直しなどで渡すものがないときは、配置の画面へ戻す
      this.scene.start('Deploy');
      return;
    }

    // 1人用（対戦の source でない）なら、始まったときにも頼む（配置の画面の「開戦」で入れた理由と同じなので重ならない）。
    // 対戦は、部屋にいるあいだ pvp.ts が持つ
    if (!(source instanceof RemoteBattleSource)) holdWake('battle');
    this.build();
    source.onFrame((f) => this.onFrame(f));
    source.onEnd((s) => this.onEnd(s));
    source.onControls?.(() => this.refreshControls());

    this.input.on(Phaser.Input.Events.POINTER_DOWN, this.onDown, this);
    this.input.on(Phaser.Input.Events.POINTER_UP, this.onUp, this);
    this.input.on(Phaser.Input.Events.POINTER_UP_OUTSIDE, this.onUp, this);

    const onLayout = (): void => this.rebuild();
    this.game.events.on(LAYOUT_EVENT, onLayout);
    // 木の絵が戦闘の途中で届いたら描き直す（兵は毎コマ apply するので、次のコマで替わる）。シーンの終わりでやめる
    const offReady = stackTextures.onReady(() => {
      this.forest?.update();
      this.scenery?.update();
    });
    // 柵・城壁・城門の揃いを頼む（配置から引き継いだ絵があれば何も起きない。直に始めたときは、ここで焼く。対戦では頼まない。design §16.4）
    const groups = source instanceof RemoteBattleSource ? [] : terrainGroups(this.field, this.gateCell(), this.flip);
    this.terrainRequested = groups.length > 0;
    if (this.terrainRequested) stackTextures.request('terrain', { groups });
    // 公開の揃いは戦闘では使わない。公開の画面を通らずに戦闘へ進んだとき（タブを裏に回して公開の 3 秒が過ぎた、など）も残さない
    // （公開の画面を通ったときは、その終わりで捨ててある。何度捨てても困らない）
    stackTextures.release('reveal');
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
      this.game.events.off(LAYOUT_EVENT, onLayout);
      offReady();
      this.source?.dispose();
      this.source = null;
      debug.order = null;
      debug.setSpeed = null;
      debug.toggleView = null;
      debug.summon = null;
      debug.tutorialAct = null;
      debug.tutorialSkip = null;
      debug.cameraFreeze = null;
      this.ground?.destroy();
      this.ground = null;
      this.forest = null;
      this.scenery?.destroy();
      this.scenery = null;
      // 地形の揃いは、戦闘の終わりで捨てる（結果へ・やめる。もう一度の配置が頼み直す）
      if (this.terrainRequested) stackTextures.release('terrain');
      this.terrainRequested = false;
    });
    // 確かめ用：カメラの向きの切り替えを、決まった進み具合で止める（null で止めない）・すぐ止まる先に飛ばす
    debug.cameraFreeze = (p) => {
      if (p === 'jump') this.camera.jump();
      else this.camera.freeze = p;
    };
    debug.order = (t, k) => {
      // チュートリアルの号令は、tutorialAct の口から（画面と同じ道筋で）だけ
      if (this.tutorial) return false;
      if (!this.source || !this.source.canOrder(t, k)) return false;
      this.source.order(t, k);
      return true;
    };
    debug.setSpeed = (n) => this.setSpeed(n);
    debug.toggleView = () => this.toggleView();
    debug.summon = (from) => {
      if (!this.source || !this.source.canSummon()) return false;
      this.summon(from);
      return true;
    };
    if (this.tutorial) {
      debug.tutorialAct = (a) => this.tutorialInput(a);
      debug.tutorialSkip = () => this.onQuit(this);
    }
  }

  // ---- 表示物の組み立て ----

  private build(): void {
    const layout = getLayout();
    this.cameras.main.setSize(layout.width, layout.height);
    const field = this.field;
    // 陣営1の人が見るときは上下左右を返し、自軍がいつも下に映るようにする
    this.area = layout.field;
    this.fv = new BoardView(layout.field, field, { flipped: this.flip, hm: fieldHeight(field), cam: this.camera.camAt(this.time.now, layout.field, field) });
    this.lastCam = this.fv.cam;
    // 部隊を押して見る範囲（uiBounds。onDown が受ける所）と枠 4px には、ボタンの押せる範囲を広げない（design §9.9-3）。
    // 範囲は視点で変わり、rebuild（視点・向き・最初の場面）のたびにここを通るので、外してから入れ直す
    this.fieldHit?.();
    this.fieldHit = addHitObstacle(this, padRect(this.fv.uiBounds(this.area), FIELD_FRAME));
    this.root = this.add.container(0, 0);
    const frame = this.add.graphics();
    drawFieldFrame(frame, this.fv, layout.field);
    // 層の並び（下から）：枠 → 地面 → 影 → 兵（兵・木・棒） → 火花などと矢 → 霧の入れ物 → 印（design §14.4）
    const groundLayer = this.add.container(0, 0);
    const shadowLayer = this.add.container(0, 0);
    const soldierLayer = this.add.container(0, 0);
    this.soldierLayer = soldierLayer;
    const effectLayer = this.add.container(0, 0);
    const markLayer = this.add.container(0, 0);
    this.markLayer = markLayer;
    this.fogLayer = this.add.container(0, 0);
    this.root.add([frame, groundLayer, shadowLayer, soldierLayer, effectLayer, this.fogLayer, markLayer]);
    this.ground?.destroy();
    const gate = this.gateCell();
    this.ground = new Ground(this, this.fv, field, groundLayer, this.fogLayer, gate);
    this.forest = new Forest(this, this.fv, field, soldierLayer);
    // 立った地形。作り直すたびに「破れていない・段 0」で作り、すぐ下の syncGate でいまの門の様子を当てる（design §16.6）
    this.scenery = new Scenery(this, this.fv, field, gate, soldierLayer);
    this.syncGate(this.time.now, false);
    // 霧は、最初の場面が届いて部隊の絵を作ったあと（作り直し）に出す。最初の build で出すと、
    // 直後の作り直しで霧ごと壊れて、晴れる絵が見えずに音だけ鳴るため。晴れたあとの作り直しでは出さない（fogCleared）
    if (this.interp.latest) this.buildFog();
    this.effects = new Effects(this, effectLayer, shadowLayer);

    this.sprites = new Map();
    // 場面が届く前（最初の build）は部隊の絵を作らず、最初の場面が届いたときに作り直す
    const units = this.interp.latest?.view.units ?? [];
    for (const u of units) {
      this.sprites.set(u.id, new SquadSprite(this, u.side === this.viewer ? 0 : 1, u.kind, u.id, soldierLayer, markLayer, this.fv, 'battle'));
    }

    const panel = battlePanel(layout);
    this.timeText = addText(this, panel.time.x, panel.time.y + Math.round((panel.time.h - 16) / 2) - 2, '');
    if (this.survive) {
      // 守り切れば勝ちの面：残り時間の左に盾の印を付け、時間の文字を金にしてずらす
      const icon = this.add.graphics();
      drawSurviveIcon(icon, panel.time.x, Math.round(panel.time.y + panel.time.h / 2 - 5));
      this.root.add(icon);
      this.timeText.setX(panel.time.x + 12).setColor(css(COLOR.goldHi));
    }
    this.marks = this.add.graphics();
    this.markRects = panel.marks;
    this.root.add([this.timeText, this.marks]);
    this.lastMarksLeft = -1;
    addMuteButton(this, panel.mute).addTo(this.root);
    // 早送りは、source が対応しているときだけ出す（対戦では出さない。チュートリアルは1倍に固定する）
    this.speedButton = this.source?.setSpeed && !this.tutorial
      ? new Button(this, panel.speed, '', () => this.setSpeed(this.speed === 1 ? 2 : 1)).addTo(this.root)
      : null;
    // やめる：1回目は「やめる？」に変わるだけで、猶予のうちにもう一度押すと抜ける。
    // チュートリアルの「飛ばす」は確かめずに1度で抜ける（決着の表示の間も、done でも押せる。design §8.10-3）
    this.quitButton = this.tutorial
      ? new Button(this, panel.quit, '飛ばす', () => this.onQuit(this)).addTo(this.root)
      : new Button(this, panel.quit, this.quitLabel, () => this.pressQuit()).addTo(this.root);
    // 視点の切り替え（各自の画面だけに効く。戦闘の中身は変わらない）。チュートリアルでは出さない
    this.viewButton = this.tutorial ? null : new Button(this, panel.view, viewLabel(this.mode), () => this.toggleView()).addTo(this.root);
    this.targetButtons = new Map();
    this.orderButtons = new Map();
    this.reserveButtons = new Map();
    this.nextButton = null;
    this.tutorialText = null;
    this.tutorialShown = '';
    // 号令を教える前の面では、号令の欄を出さない。チュートリアルの done では号令のボタンを消し、「次へ」を出す
    if (this.ordersShown && !(this.tutorial && session.tutorial?.step === 'done')) this.buildOrders(panel);

    this.announceBox = this.add.graphics();
    this.announceText = addText(this, 0, 0, '').setOrigin(0, 0.5);
    this.infoBox = this.add.graphics();
    this.infoText = addText(this, 0, 0, '');
    this.endBox = this.add.graphics();
    this.endText = addText(this, 0, 0, '', 32).setOrigin(0.5, 0.5).setVisible(false);
    // 遊軍の知らせは、号令の知らせと同じ層（切り抜きの板より上、数字の箱と決着より下）
    this.noticeBox = this.add.graphics();
    this.noticeTexts = [];
    this.root.add([this.announceBox, this.announceText, this.noticeBox, this.infoBox, this.infoText, this.endBox, this.endText]);
    if (this.tutorial) {
      // 指示の一行：視点のボタンがあった行に、左寄せで
      const r = tutorialLine(layout, 'battle');
      this.tutorialText = addText(this, r.x, Math.round(r.y + r.h / 2), '', 16, COLOR.cream).setOrigin(0, 0.5);
      this.root.add(this.tutorialText);
      this.syncTutorial();
    }

    this.refreshControls();
    this.render();
  }

  // ---- チュートリアル（design §8.6、§8.10） ----

  /** 手順が変わっていたら、一行・号令のボタン・「次へ」・決着の表示を、いまの手順に合わせる */
  private syncTutorial(): void {
    const run = session.tutorial;
    if (!this.tutorial || !run || !this.tutorialText) return;
    const key = `${run.step}:${run.targetPicked}`;
    if (key === this.tutorialShown) return;
    this.tutorialShown = key;
    const text = line(run);
    this.tutorialText.setText(text);
    const r = tutorialLine(getLayout(), 'battle');
    checkFit(this.scene.key, text, this.tutorialText.width, this.tutorialText.height, r.w + 8, r.h + 4);
    if (run.step === 'done' && !this.nextButton) {
      // 決着の表示（「勝ち」の箱）を片付け、号令のボタンの代わりに「次へ」を出す（design §8.10-4）
      this.endBox.clear();
      this.endText.setVisible(false);
      for (const b of this.targetButtons.values()) b.destroy();
      for (const b of this.orderButtons.values()) b.destroy();
      this.targetButtons = new Map();
      this.orderButtons = new Map();
      this.selectedTarget = null;
      this.nextButton = new Button(this, tutorialNext(getLayout()), '次へ', () => this.onQuit(this), { primary: true }).addTo(this.root);
    }
    this.refreshControls();
  }

  /** 毎フレーム：目立たせるボタンを 0.5 秒ごとに、ふつうの見た目と選択中の見た目で入れ替える */
  private blinkTutorial(): void {
    const run = session.tutorial;
    if (!this.tutorial || !run) return;
    const on = blinkOn(this.time.now);
    const l = lit(run);
    for (const [t, b] of this.targetButtons) b.setSelected(this.selectedTarget === t || (on && l.targets.includes(t)));
    for (const [k, b] of this.orderButtons) b.setSelected(on && l.orders.includes(k));
    // 主のボタン（次へ）は、主の見た目とふつうのボタンの見た目を入れ替える
    this.nextButton?.setPrimary(!l.next || on);
  }

  /** 号令の翼のボタンを押した */
  private pressTarget(t: OrderTarget): void {
    if (this.tutorial) {
      if (!tutorialAct({ type: 'target', target: t })) return;
      this.selectedTarget = t;
      this.refreshControls();
      return;
    }
    this.selectedTarget = this.selectedTarget === t ? null : t;
    this.refreshControls();
  }

  /** 開発用の口：TutorialAction を、画面の操作と同じ道筋で当てはめる。受け付けたら true */
  private tutorialInput(a: TutorialAction): boolean {
    const before = session.tutorial;
    if (!before) return false;
    if (a.type === 'target') {
      const b = this.targetButtons.get(a.target);
      if (b?.isEnabled) this.pressTarget(a.target);
    } else if (a.type === 'order') {
      const b = this.orderButtons.get(a.kind);
      if (b?.isEnabled) this.giveOrder(a.kind);
    }
    return session.tutorial !== before;
  }

  private buildOrders(panel: ReturnType<typeof battlePanel>): void {
    ORDER_TARGETS.forEach((t, i) => {
      const r = panel.targets[i];
      if (!r) return;
      const b = new Button(this, r, TARGET_LABEL[t], () => this.pressTarget(t)).addTo(this.root);
      this.targetButtons.set(t, b);
    });
    ORDER_KINDS.forEach((k, i) => {
      const r = panel.orders[i];
      if (!r) return;
      const b = new Button(this, r, ORDER_LABEL[k], () => this.giveOrder(k)).addTo(this.root);
      this.orderButtons.set(k, b);
    });
  }

  private pressQuit(): void {
    const now = this.time.now;
    if (now < this.quitArmedUntil) {
      this.onQuit(this);
      return;
    }
    this.quitArmedUntil = now + QUIT_ARM_MS;
    this.quitButton?.setText(`${this.quitLabel}？`).setSelected(true);
    this.time.delayedCall(QUIT_ARM_MS, () => {
      if (this.time.now >= this.quitArmedUntil) this.quitButton?.setText(this.quitLabel).setSelected(false);
    });
  }

  private rebuild(): void {
    if (!this.source && !this.summary) return;
    for (const s of this.sprites.values()) s.destroy();
    this.effects?.destroy();
    this.effects = null;
    this.root.destroy();
    this.build();
    // チュートリアルの done では、決着の表示は戻さない（design §8.10-4）
    if (this.endShownAt > 0 && !(this.tutorial && session.tutorial?.step === 'done')) this.drawEnd();
  }

  // ---- 場面の受け取り ----

  private onFrame(frame: BattleFrame): void {
    const first = !this.interp.latest;
    this.interp.push(frame);
    if (first) {
      this.totalOrders = MAX_ORDERS;
      // build のときは場面がまだないので、ここで部隊の絵を作る
      this.rebuild();
    }
    debug.view = frame.view;
    pushCapped(debug.frameTicks, frame.tick, 400);
    for (const e of frame.events) {
      pushCapped(debug.events, `${e.tick}:${e.type}`, 200);
      this.pendingEvents.push(e);
    }
    this.refreshControls();
  }

  /** 描く刻みが出来事の刻みに追いついたら、演出と音を出す */
  private flushEvents(samples: UnitSample[], now: number): void {
    if (this.pendingEvents.length === 0) return;
    const tick = this.interp.tick;
    const due = this.pendingEvents.filter((e) => e.tick <= tick + 1);
    if (due.length === 0) return;
    this.pendingEvents = this.pendingEvents.filter((e) => e.tick > tick + 1);
    const at = (id: number): { x: number; y: number } | null => {
      const s = samples.find((v) => v.view.id === id);
      return s ? this.fv.toScreen(s.x, s.y) : null;
    };
    for (const e of due) {
      switch (e.type) {
        case 'order': {
          // 敵の翼は、見ている人から見た左右に直して出す（画面の左側にいる敵の翼なら「敵 左翼」）
          const target = wingForViewer(e.target, e.side, this.viewer);
          const enemy = e.side !== this.viewer;
          const text = `${enemy ? `敵 ${TARGET_LABEL[target]}` : TARGET_LABEL[target]}、${ORDER_LABEL[e.kind]}`;
          this.announceQueue.push({ text, until: 0 });
          pushCapped(debug.announcements, text, 50);
          playOrderDrum(enemy);
          // 号令がかかった部隊の旗を少しのあいだはためかせる
          for (const s of samples) {
            const u = s.view;
            if (u.side !== e.side || u.status !== 'active') continue;
            if (e.target !== 'all' && u.wing !== e.target) continue;
            if (e.kind === 'charge' && u.kind === 'hq') continue;
            this.waveUntil.set(u.id, now + WAVE_MS);
          }
          break;
        }
        case 'impact': {
          const p = at(e.defender);
          if (p) this.effects?.impact(p.x, p.y, now);
          playImpact();
          break;
        }
        case 'rout': {
          const p = at(e.unit);
          if (p) this.effects?.dust(p.x, p.y, now, 4);
          playRout();
          break;
        }
        case 'destroyed': {
          // その場に倒れた兵を残す（部隊の絵はこのあと消える）
          const sprite = this.sprites.get(e.unit);
          const s = samples.find((v) => v.view.id === e.unit);
          if (sprite && s) this.effects?.fall(sprite.soldierCenters(), s.view.side === this.viewer ? 0 : 1, now);
          playRout();
          break;
        }
        case 'reserve': {
          // 現れた遊軍の上に「遊軍」と短く出す（自軍でも敵軍でも）。音は号令の太鼓と同じ
          this.reserveNotices.push({ unit: e.unit, until: 0 });
          pushCapped(debug.announcements, `${RESERVE_LABEL}:${e.side}:${e.from}`, 50);
          playOrderDrum(e.side !== this.viewer);
          break;
        }
        case 'end':
          break;
      }
    }
  }

  private onEnd(summary: BattleSummary): void {
    this.summary = summary;
    this.ended = true;
    this.selectedTarget = null;
    this.refreshControls();
  }

  /** 決着の表示。描く刻みが決着に追いついてから出し、少し間を置いて結果の画面へ */
  private showEnd(now: number): void {
    const s = this.summary;
    if (!s || this.endShownAt > 0) return;
    this.endShownAt = now;
    this.drawEnd();
    if (s.winner === 'draw') playDraw();
    else if (s.winner === this.viewer) playWin();
    else playLose();
    this.time.delayedCall(END_DELAY_MS, () => {
      // チュートリアルは結果を残さない（design §8.10-4）
      if (!this.tutorial) {
        const units = this.interp.latest?.view.units ?? [];
        session.result = { stageId: this.stageId, summary: s, viewer: this.viewer, units };
        debug.result = session.result;
      }
      if (this.onFinished) this.onFinished(this);
      else this.scene.start('Result');
    });
  }

  private drawEnd(): void {
    const s = this.summary;
    if (!s) return;
    const text = s.winner === 'draw' ? '引き分け' : s.winner === this.viewer ? '勝ち' : '負け';
    this.endText.setText(text);
    // 戦場の矩形の中央
    const f = this.fv.rect;
    const w = Math.ceil(this.endText.width / 2) * 2 + 48;
    const r = { x: Math.round((f.x + f.w / 2 - w / 2) / 2) * 2, y: f.y + f.h / 2 - 28, w, h: 56 };
    this.endBox.clear();
    drawBox(this.endBox, r);
    this.endText.setPosition(Math.round(r.x + r.w / 2), Math.round(r.y + r.h / 2)).setVisible(true);
  }

  // ---- 操作 ----

  private setSpeed(n: number): void {
    // チュートリアルは1倍に固定する（design §8.4）
    if (this.tutorial) return;
    this.speed = n;
    this.source?.setSpeed?.(n);
    this.refreshControls();
  }

  /** 遊軍を呼ぶ（左右は見ている人から見た左右。engine・server へは返さずにそのまま渡す） */
  private summon(from: ReserveFrom): void {
    if (!this.source || !this.source.canSummon()) return;
    this.source.summon(from);
    this.refreshControls();
  }

  /** 自分に遊軍がいる戦いだけ、「遊軍 左から」「遊軍 右から」を作る（対戦では最初の場面が届いてから分かる） */
  private ensureReserveButtons(): void {
    if (this.tutorial || this.reserveButtons.size > 0 || !this.source || !summonShown(this.source.reserve())) return;
    const [left, right] = battleReserveButtons(getLayout());
    for (const [from, r] of [['left', left], ['right', right]] as const) {
      this.reserveButtons.set(from, new Button(this, r, RESERVE_FROM_LABEL[from], () => this.summon(from)).addTo(this.root));
    }
  }

  private giveOrder(kind: OrderKind): void {
    const t = this.selectedTarget;
    if (!t || !this.source || !this.source.canOrder(t, kind)) return;
    if (this.tutorial) {
      if (!tutorialAct({ type: 'order', kind })) return;
      // 号令は、止まっていた刻みの次の step に渡る（再開しても、まだ渡していない号令は残る）
      this.source.order(t, kind);
      resumeTutorialBattle();
      this.selectedTarget = null;
      this.refreshControls();
      return;
    }
    this.source.order(t, kind);
    this.selectedTarget = null;
    this.refreshControls();
  }

  /** 部隊を押している間だけ、その部隊の兵数と士気を出す */
  private onDown(pointer: Phaser.Input.Pointer, over: Phaser.GameObjects.GameObject[]): void {
    // チュートリアルでは、部隊の長押し（情報の箱）は効かない（押した瞬間の入口で止める。design §8.10-8）
    if (this.tutorial) return;
    if (this.inspect || over.length > 0 || !inRect(this.fv.uiBounds(this.area), pointer.x, pointer.y)) return;
    // 押した兵の絵の部隊（重なっていれば手前の兵）。なければ、部隊のまん中から 12px 以内でいちばん近い部隊（design §14.4）
    const live = this.interp.sample().filter((s) => s.view.status !== 'gone');
    const boxes = live.flatMap((s) => this.sprites.get(s.view.id)?.hitBoxes() ?? []);
    const centers = live.map((s) => ({ id: s.view.id, ...this.fv.toScreen(s.x, s.y) }));
    const id = pickSquad(boxes, centers, pointer.x, pointer.y);
    if (id !== null) this.inspect = { pointerId: pointer.id, unit: id };
  }

  /** 指を離したときも、タッチがキャンセルされたとき（Phaser は up として届ける）も、数字を消す */
  private onUp(pointer: Phaser.Input.Pointer): void {
    if (this.inspect && this.inspect.pointerId === pointer.id) this.inspect = null;
  }

  private refreshControls(): void {
    // まだ build していないときは何もしない
    if (!this.root) return;
    // チュートリアルの「飛ばす」は、決着のあとも押せる
    this.quitButton?.setEnabled(this.tutorial || !this.ended);
    this.speedButton?.setText(`${this.speed}倍`).setEnabled(!this.ended);
    const src = this.source;
    // チュートリアルでは、order の手順のときだけ「全軍」、押したあとは「突撃」だけが押せる
    const run = this.tutorial ? session.tutorial : null;
    const tutorialOrder = !this.tutorial || run?.step === 'order';
    for (const [t, b] of this.targetButtons) {
      // 相手は、どれかの号令がかかるときだけ選べる
      const any = !this.ended && !!src && tutorialOrder && (!this.tutorial || t === TUTORIAL_ORDER.target) && ORDER_KINDS.some((k) => src.canOrder(t, k));
      b.setEnabled(any).setSelected(this.selectedTarget === t);
      if (!any && this.selectedTarget === t) this.selectedTarget = null;
    }
    for (const [k, b] of this.orderButtons) {
      const t = this.selectedTarget;
      const ok = !this.tutorial || (!!run?.targetPicked && k === TUTORIAL_ORDER.kind);
      b.setEnabled(!this.ended && !!src && !!t && ok && tutorialOrder && src.canOrder(t, k));
    }
    // 遊軍：開戦 5 秒まで・呼んだあと・返事待ちの間・決着のあとは、押せない色（呼んだあとも出したまま）
    this.ensureReserveButtons();
    const summonable = !this.ended && !!src && src.canSummon();
    for (const b of this.reserveButtons.values()) b.setEnabled(summonable);
  }

  // ---- 描画 ----

  override update(_time: number, delta: number): void {
    if (!this.source && !this.summary) return;
    this.interp.advance(delta, this.speed);
    // リズムの時計は、実時間 × 倍速を足していく（倍速を切り替えても飛ばない。design §17.4）
    this.prevBeat = this.beat;
    this.beat += delta * this.speed;
    this.render();
    if (this.tutorial) {
      this.syncTutorial();
      this.blinkTutorial();
    }
  }

  private render(): void {
    const frame = this.interp.latest;
    if (!frame || !this.fv) return;
    const now = this.time.now;
    this.stepCamera(now);
    const tick = this.interp.tick;
    const samples = this.interp.sample();
    this.flushEvents(samples, now);
    const relations = this.findFights(samples, now);
    const striking = new Set<number>();
    for (const r of relations) striking.add(r.attacker);
    this.stepVolleys(samples, striking, now);
    // いま描いている部隊（全滅して消えた部隊を除く）
    const drawn: { id: number; x: number; y: number; s: UnitSample }[] = [];
    for (const s of samples) {
      const u = s.view;
      let sprite = this.sprites.get(u.id);
      if (!sprite) {
        // 戦闘の途中で増えた部隊（遊軍）は、その場で絵を作る（design §7.8。相手の遊軍も同じ）
        if (u.status === 'gone') continue;
        sprite = new SquadSprite(this, u.side === this.viewer ? 0 : 1, u.kind, u.id, this.soldierLayer, this.markLayer, this.fv, 'battle');
        this.sprites.set(u.id, sprite);
      }
      if (u.status === 'gone') {
        sprite.hide();
        continue;
      }
      let rout = 0;
      if (u.status === 'routing') {
        if (!this.routStart.has(u.id)) this.routStart.set(u.id, frame.tick);
        rout = Math.max(0.01, Math.min(1, (tick - (this.routStart.get(u.id) ?? tick)) / ROUT_TICKS));
      }
      const lost = sprite.apply({
        wx: s.x,
        wy: s.y,
        fx: s.fx,
        fy: s.fy,
        menRatio: u.men / u.maxMen,
        bar: true,
        rout,
        highlight: this.isTargeted(u),
        moving: s.moving,
        strike: striking.has(u.id),
        beat: this.beat,
        volleyAt: this.volleys.get(u.id)?.at ?? null,
        time: now,
        order: u.status === 'active' ? u.order : null,
        bounds: this.fv.uiBounds(this.area),
      });
      // 兵が減って体が消えたら、その場に倒れた兵を残す（design §17.8）
      if (lost.length > 0) this.effects?.fall(lost, u.side === this.viewer ? 0 : 1, now, 'loss');
      drawn.push({ id: u.id, x: s.x, y: s.y, s });
    }
    // 押している部隊の数字の箱（battle/inspect.ts）
    const follow = followInspect(this.inspect, drawn);
    this.inspect = follow.inspect;
    const inspected = follow.shown?.s ?? null;
    // 兵・木・棒を、前後の値の順（奥のものから）に並べ直す（毎コマ）
    this.soldierLayer.sort('depth');
    this.syncGate(now, true);
    this.effects?.update(now, this.fv);
    this.drawTime(frame);
    this.drawMarks(frame);
    this.drawAnnounce(now);
    this.drawReserveNotices(samples, now);
    this.drawInfo(inspected);
    if (this.summary && this.interp.caughtUp) this.showEnd(now);
  }

  /**
   * 場面の attacking（その刻みに実際に攻撃した相手）から、近接の攻めの関係（攻めた側 → 相手）を作る（design §17.4。battle/fight.ts）。
   * 攻撃された側は入れない（突くのは攻めた側だけ）。遠い相手への攻撃は弓なので、stepVolleys で矢を飛ばす。
   * 組ごとに火花と土煙と音を出す：出す番になったら、その組で攻めた側の兵が突き切ったコマに合わせて出す（design §17.7）
   */
  private findFights(samples: UnitSample[], now: number): Relation[] {
    const byId = this.sampleIndex(samples);
    const frame = this.interp.latest;
    if (!frame) return [];
    const gate = frame.view.gate ?? null;
    this.fightUnits.length = 0;
    this.fightById.clear();
    for (const s of samples) {
      const u: FightUnit = { id: s.view.id, x: s.x, y: s.y, status: s.view.status, attacking: s.view.attacking, order: s.view.order };
      this.fightUnits.push(u);
      this.fightById.set(u.id, u);
    }
    const relations = this.strikes.update(frame.view.tick, this.fightUnits, this.fightById, gate);
    // 突き切った回数（開発用の口）
    for (const r of relations) {
      const a = byId.get(r.attacker);
      if (a && unitStruck(r.attacker, countFor(a.view.men / a.view.maxMen), this.prevBeat, this.beat)) effectCounts.strike++;
    }
    if (this.ended) {
      this.sparkDue.clear();
      return relations;
    }
    // 組ごとの関係（どちら向きでも同じ組）
    const pairs = new Map<number, Relation[]>();
    for (const r of relations) {
      const key = pairKey(r.attacker, r.target);
      const list = pairs.get(key);
      if (list) list.push(r);
      else pairs.set(key, [r]);
    }
    // 関係がなくなった組の番は捨てる（攻める相手を替えたとき、古い組で出さない）
    for (const key of [...this.sparkDue.keys()]) if (!pairs.has(key)) this.sparkDue.delete(key);
    let clash = false;
    for (const [key, rels] of pairs) {
      if (!this.sparkDue.has(key)) {
        if (now < (this.nextSpark.get(key) ?? 0)) continue;
        this.sparkDue.set(key, this.beat);
      }
      // その組で攻めた側の、見えている体のどれかが、このコマで突き切ったか
      const struck = rels.some((r) => {
        const a = byId.get(r.attacker);
        return !!a && unitStruck(r.attacker, countFor(a.view.men / a.view.maxMen), this.prevBeat, this.beat);
      });
      const waited = this.beat - this.sparkDue.get(key)! >= SPARK_WAIT_MS;
      if (!struck && !waited) continue;
      this.sparkDue.delete(key);
      this.nextSpark.set(key, now + (350 + Math.random() * 500) / this.speed);
      if (struck) effectCounts.sparkOnStrike++;
      else effectCounts.sparkWaited++;
      const r0 = rels[0]!;
      const a = byId.get(r0.attacker);
      const b = r0.gate ? gate : byId.get(r0.target);
      if (!a || !b) continue;
      const pa = this.fv.toScreen(a.x, a.y);
      const pb = this.fv.toScreen(b.x, b.y);
      const mx = (pa.x + pb.x) / 2 + (Math.random() - 0.5) * 8;
      const my = (pa.y + pb.y) / 2 + (Math.random() - 0.5) * 8;
      if (Math.random() < 0.6) this.effects?.spark(mx, my, now);
      else this.effects?.dust(mx, my, now);
      clash = true;
    }
    // 同じコマで出す組がいくつあっても、音は 1 回
    if (clash) playClash();
    return relations;
  }

  private sampleIndex(samples: UnitSample[]): Map<number, UnitSample> {
    this.byId.clear();
    for (const s of samples) this.byId.set(s.view.id, s);
    return this.byId;
  }

  /**
   * 弓兵の一斉射（design §17.5）。場面の attacking が近接の距離より遠い部隊（弓兵）は、決めてから 0.4 秒引いてから、矢を 2 本放つ。
   * 予定・姿勢の窓・次に決める時刻は、リズムの時計の上に置く（倍速を切り替えても窓が飛ばない）。矢そのものは実時間で飛ばす
   */
  private stepVolleys(samples: UnitSample[], striking: ReadonlySet<number>, now: number): void {
    const byId = this.byId;
    for (const [id, v] of [...this.volleys]) {
      const s = byId.get(id);
      const t = byId.get(v.target);
      const tAlive = !!t && t.view.status !== 'gone';
      // 決着・敗走・全滅・後退・近接に移った・放つ時に相手が近接の距離にいる：予定と姿勢を一緒に捨てる
      const due = !v.fired && this.beat >= v.at;
      const close = due && !!s && tAlive && Math.hypot(t.x - s.x, t.y - s.y) <= MELEE_DIST;
      if (this.ended || !s || s.view.status !== 'active' || s.view.order === 'retreat' || striking.has(id) || close) {
        if (!v.fired) effectCounts.volleyCancel++;
        this.volleys.delete(id);
        continue;
      }
      if (due) {
        v.fired = true;
        effectCounts.volley++;
        const tx0 = tAlive ? t.x : v.tx;
        const ty0 = tAlive ? t.y : v.ty;
        // 山なりの矢（decisions §24）：放つ所は射手のまん中 ±4px の地面 + 10、落ちる所は相手のまん中 ±4px の地面 + 2
        for (let i = 0; i < 2; i++) {
          const j = (): number => ((Math.random() - 0.5) * 8) / CELL;
          const fx = s.x + j();
          const fy = s.y + j();
          const tx = tx0 + j();
          const ty = ty0 + j();
          const life = arrowLife(Math.hypot(tx - fx, ty - fy) * CELL, this.speed);
          this.effects?.arrow({ x: fx, y: fy, h: this.fv.ground(fx, fy) + 10 }, { x: tx, y: ty, h: this.fv.ground(tx, ty) + 2 }, now + (i * 60) / this.speed, life);
        }
        playArrow();
      }
      // 放つコマの窓（長くて放つ時刻 + 260）が過ぎたら捨てる
      if (v.fired && this.beat > v.at + LOOSE_JITTER_MS + LOOSE_MS) this.volleys.delete(id);
    }
    if (this.ended) return;
    for (const s of samples) {
      const u = s.view;
      const target = u.attacking;
      if (target === null || u.status !== 'active' || striking.has(u.id) || this.volleys.has(u.id)) continue;
      const t = byId.get(target);
      if (!t) continue;
      if (Math.hypot(t.x - s.x, t.y - s.y) <= MELEE_DIST) continue;
      if (this.beat < (this.nextShot.get(u.id) ?? -Infinity)) continue;
      this.nextShot.set(u.id, this.beat + 700 + Math.random() * 300);
      pushCapped(debug.arrows, [u.id, target], 50);
      this.volleys.set(u.id, { at: this.beat + DRAW_MS, target, tx: t.x, ty: t.y, fired: false });
    }
  }

  private isTargeted(u: UnitView): boolean {
    const t = this.selectedTarget;
    if (!t || u.side !== this.viewer || u.status !== 'active') return false;
    return t === 'all' || u.wing === t;
  }

  private drawTime(frame: BattleFrame): void {
    const left = Math.max(0, Math.ceil((frame.view.maxTicks - frame.view.tick) * DT - 1e-9));
    const m = Math.floor(left / 60);
    const s = left % 60;
    this.timeText.setText(`${m}:${String(s).padStart(2, '0')}`);
  }

  private drawMarks(frame: BattleFrame): void {
    if (!this.ordersShown) return;
    const left = frame.view.ordersLeft[this.viewer];
    // 回数が変わったときだけ描き直す
    if (left === this.lastMarksLeft) return;
    this.lastMarksLeft = left;
    const g = this.marks;
    g.clear();
    this.markRects.slice(0, this.totalOrders).forEach((r, i) => {
      // 残っている回数は金の塗り、使った分は暗い枠だけ
      g.fillStyle(COLOR.outline, 1);
      g.fillRect(r.x, r.y, r.w, r.h);
      g.fillStyle(i < left ? COLOR.gold : COLOR.dim, 1);
      g.fillRect(r.x + 2, r.y + 2, r.w - 4, r.h - 4);
      if (i >= left) {
        g.fillStyle(COLOR.panel, 1);
        g.fillRect(r.x + 4, r.y + 4, r.w - 8, r.h - 8);
      }
    });
  }

  private drawAnnounce(now: number): void {
    while (this.announceQueue.length > 0 && this.announceQueue[0]!.until !== 0 && this.announceQueue[0]!.until <= now) {
      this.announceQueue.shift();
    }
    const cur = this.endShownAt > 0 ? undefined : this.announceQueue[0];
    this.announceBox.clear();
    if (!cur) {
      this.announceText.setVisible(false);
      return;
    }
    if (cur.until === 0) cur.until = now + ANNOUNCE_MS;
    // 戦場の矩形の上の端から 8px
    const f = this.fv.rect;
    if (this.announceText.text !== cur.text) this.announceText.setText(cur.text);
    // 太鼓の絵（12px）+ 間 + 文字
    const w = Math.ceil(this.announceText.width / 2) * 2 + 12 + 6 + 24;
    const r = { x: Math.round((f.x + f.w / 2 - w / 2) / 2) * 2, y: f.y + 8, w, h: 32 };
    drawBox(this.announceBox, r);
    drawDrum(this.announceBox, r.x + 12, r.y + 11);
    this.announceText.setPosition(r.x + 12 + 12 + 6, Math.round(r.y + r.h / 2)).setVisible(true);
  }

  /**
   * 現れた遊軍の上に「遊軍」と出す（号令の知らせと同じ長さ）。部隊について動く（battle/reserveUi.ts）
   */
  private drawReserveNotices(samples: UnitSample[], now: number): void {
    this.noticeBox.clear();
    this.reserveNotices = this.reserveNotices.filter((n) => n.until === 0 || n.until > now);
    let used = 0;
    for (const n of this.reserveNotices) {
      const s = samples.find((v) => v.view.id === n.unit);
      // 場面に部隊がまだ来ていない（出来事が先に届いた）ときは、来てから時間を数え始める
      if (!s) continue;
      if (n.until === 0) n.until = now + ANNOUNCE_MS;
      if (this.endShownAt > 0 || s.view.status === 'gone') continue;
      let text = this.noticeTexts[used];
      if (!text) {
        text = addText(this, 0, 0, RESERVE_LABEL);
        this.root.addAt(text, this.root.getIndex(this.noticeBox) + 1);
        this.noticeTexts.push(text);
      }
      used++;
      // 箱の作りは、兵数と士気の箱と同じ
      const w = Math.ceil(text.width / 2) * 2 + 16;
      const h = Math.ceil(text.height / 2) * 2 + 12;
      const at = reserveNoticeAt(this.fv, this.area, s.x, s.y, w, h, this.liftOf(s));
      drawBox(this.noticeBox, { x: at.x, y: at.y, w, h });
      text.setPosition(at.x + 8, at.y + 6).setVisible(true);
    }
    for (let i = used; i < this.noticeTexts.length; i++) this.noticeTexts[i]!.setVisible(false);
  }

  private drawInfo(s: UnitSample | null): void {
    this.infoBox.clear();
    if (!s) {
      this.infoText.setVisible(false);
      return;
    }
    const u = s.view;
    const text = `兵 ${Math.ceil(u.men)}\n士気 ${Math.round(u.morale)}`;
    if (this.infoText.text !== text) this.infoText.setText(text);
    const w = Math.ceil(this.infoText.width / 2) * 2 + 16;
    const h = Math.ceil(this.infoText.height / 2) * 2 + 12;
    const f = this.fv.uiBounds(this.area);
    const p = this.fv.toScreen(s.x, s.y);
    // 部隊の上に出す高さは、その部隊のいま見えている兵の矩形のいちばん上の端（design §14.9）
    const lift = this.liftOf(s);
    // 指で隠れないよう部隊の上に出し、戦場の中に収める
    const { x, y } = unitBoxAt(f, p, w, h, lift);
    drawBox(this.infoBox, { x, y, w, h });
    this.infoText.setPosition(x + 8, y + 6).setVisible(true);
  }
  /** 部隊の足もとから、見えている兵の絵のいちばん上の端までの離れ（数字の箱を出す高さ。兵が見えていなければ 34） */
  private liftOf(s: UnitSample): number {
    const top = this.sprites.get(s.view.id)?.topY();
    if (top === null || top === undefined) return 34;
    return Math.max(0, this.fv.toScreen(s.x, s.y).y - top) + 2;
  }

  // ---- カメラ ----

  /** カメラが動いていれば、地面・木を描き直す（兵は毎コマ apply するので、そのまま付いてくる） */
  private stepCamera(now: number): void {
    const cam = this.camera.camAt(now, this.area, this.field);
    const last = this.lastCam;
    if (last && last.rot === cam.rot && last.k === cam.k) return;
    this.lastCam = cam;
    this.fv.setCam(cam);
    this.ground?.update();
    this.forest?.update();
    this.scenery?.update();
  }

  /** 門のマス。場面が届く前（最初の組み立て）は、城壁の行の切れ目から決める */
  private gateCell(): GateCell | null {
    const g = this.interp.latest?.view.gate;
    if (g) return { col: g.col, row: g.row };
    return gateFromWalls(this.field);
  }

  // ---- 門と霧（design §16.6・§16.7：門は立った絵、瓦礫と霧は地面に平たく描く） ----

  /** 門の様子（傷み具合の段と、破れたか）を、立った門の絵と地面（破れたあとの瓦礫）に当てる。破れた瞬間だけ（effect が true のとき）、崩れる演出と音を出す */
  private syncGate(now: number, effect: boolean): void {
    const g = this.interp.latest?.view.gate;
    if (!g || !this.ground) return;
    const ratio = g.men / g.maxMen;
    const stage: 0 | 1 | 2 = ratio > 2 / 3 ? 0 : ratio > 1 / 3 ? 1 : 2;
    const broken = g.status === 'gone';
    this.scenery?.setGate(stage, broken);
    const cells = this.ground.setGate(stage, broken);
    if (broken && !this.gateBroken) {
      this.gateBroken = true;
      if (!effect) return;
      for (const c of cells) {
        const p = this.fv.cellCenter(c.col, c.row);
        this.effects?.impact(p.x, p.y, now);
      }
      playGateBreak();
    }
  }

  /** 配置中に霧で隠していたマスを、開戦の瞬間だけ霧の絵で覆う（地面と同じ変換の入れ物に入れる） */
  private buildFog(): void {
    if (this.fogCleared || !this.ground) return;
    const imgs = this.ground.addFog(this.fog);
    // 晴れる演出：4回に分けて、霧のマスを少しずつ消す（なめらかに薄くせず、ドットらしく段で消す）
    this.fogCleared = true;
    playFogClear();
    const order = imgs.map((img, i) => ({ img, k: (i * 7) % 4 }));
    for (let step = 0; step < 4; step++) {
      this.time.delayedCall(150 + step * 150, () => {
        for (const o of order) if (o.k === step) o.img.destroy();
      });
    }
  }

  // ---- 視点（design §14.11） ----

  /** 盤の向きを 右斜め → 左斜め → 横 → 後ろ → 右斜め と回す。表示物は作り直さず、カメラを 1.1 秒で回す（戦いの中身は変わらない） */
  private toggleView(): void {
    // チュートリアルは右斜めに固定し、保存した向きを書き換えない
    if (this.tutorial) return;
    this.mode = nextView(this.mode);
    saveView(this.mode);
    this.camera.turnTo(this.mode, this.time.now, this.area, this.field);
    this.viewButton?.setText(viewLabel(this.mode));
  }
}

/**
 * 視点のボタンの文字。案（「視点：右斜め」）は、ボタン（104px）の枠の内側に収まらず、字が枠に触れたので（画像で確かめた）、
 * 短い案（「視点：右」など）にする（design §14.11）。文言はユーザーに確かめる
 */
export const USE_SHORT_VIEW_LABEL = true;
function viewLabel(m: ViewMode): string {
  return USE_SHORT_VIEW_LABEL ? VIEW_LABEL_SHORT[m] : VIEW_LABEL[m];
}

function inRect(r: Rect, x: number, y: number): boolean {
  return x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h;
}
