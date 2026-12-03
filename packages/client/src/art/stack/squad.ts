// 立体の部隊の、体の数・並び・型の選び方（design §14.8）。画面なしで確かめられるように、Phaser を読まない。
// 試作（proto17v2/main.js）の countFor・slotOffset・modelFor を写した。古い並び（art/formation.ts の slotsOf）は道具のために残す。

import type { Kind } from '@jinkei/engine';
import { POSE, POSE_FRAMES, type ModelId } from './parts.ts';

/** 兵の残りの割合 → 体の数（本陣も同じ） */
export function countFor(ratio: number): 0 | 1 | 2 | 3 {
  if (ratio > 0.66) return 3;
  if (ratio > 0.34) return 2;
  if (ratio > 0) return 1;
  return 0;
}

/**
 * 並び（[横, 前後]。前後は負が前＝敵の方）。単位は 1マス 36px で決めた試作の値で、使うときに 32/36 を掛ける。
 * 3 体：前のまん中、後ろの左右。2 体：横に並ぶ。1 体：まん中。
 */
const SLOTS: Record<1 | 2 | 3, readonly (readonly [number, number])[]> = {
  3: [
    [0, -7.5],
    [-8.5, 6.5],
    [8.5, 6.5],
  ],
  2: [
    [-6.5, 0],
    [6.5, 0],
  ],
  1: [[0, 0]],
};

/** 1マスの大きさ（盤の px） */
const CELL_PX = 32;

/**
 * n 体の部隊の slot 番目の兵の、部隊のまん中からの位置（盤の px。u 右・v 下）。heading は部隊の向き（ラジアン。0 が右、π/2 が下）。
 * spread は並びの間隔の倍率（敗走で広げる）。
 */
export function slotOffset(heading: number, slot: number, n: 1 | 2 | 3, spread = 1): { u: number; v: number } | null {
  const L = SLOTS[n][slot];
  if (!L) return null;
  const f = [Math.cos(heading), Math.sin(heading)] as const;
  const r = [-Math.sin(heading), Math.cos(heading)] as const;
  const q = (CELL_PX / 36) * spread;
  return { u: (L[0] * r[0] - L[1] * f[0]) * q, v: (L[0] * r[1] - L[1] * f[1]) * q };
}

/**
 * 兵の型。歩兵・盾兵・弓兵・騎兵は同じ型を並べる。
 * 本陣は、3 体なら 将（前）・幟の護衛 B（後ろの左）・幟の護衛 A（後ろの右）。
 * 2 体なら 将と、いまの向きで幟が広く見えるほうの護衛（guardAWider：焼いたときに数えた陣営の色の点の数で A が B 以上か）。
 * 1 体なら、旗を背負った将。
 */
export function modelFor(kind: Kind, n: 1 | 2 | 3, slot: number, guardAWider = true): ModelId {
  if (kind !== 'hq') return kind;
  if (n === 1) return 'generalF';
  if (n === 2) return slot === 0 ? 'general' : guardAWider ? 'guardA' : 'guardB';
  return (['general', 'guardB', 'guardA'] as const)[slot] ?? 'general';
}

// ---- 歩く動き（design §14.8） ----

/** 歩くコマを 1 つ進める距離（盤の px。試作の 3.2 × 32/36） */
export const WALK_STEP = 2.8;
/** 1 度にこれより多く動いたら、飛んだとみなす（マス） */
const JUMP_CELLS = 2;

/**
 * 部隊が動いた距離（盤の px）を、戦場の座標の差で積む（画面の px の差は使わない。盤が回ったり縮んだりするだけで、兵が歩いてしまうため）。
 * 初めて・作り直し・飛んだとき（1 度に 2 マスを超えて動いた）・隠したときに 0 に戻す
 */
export class WalkTracker {
  dist = 0;
  private last: { x: number; y: number } | null = null;

  /** wx, wy は戦場の座標（マス）。戦っている間の足踏みはやめた（design §17.4） */
  update(wx: number, wy: number): number {
    const prev = this.last;
    this.last = { x: wx, y: wy };
    if (!prev) {
      this.dist = 0;
      return this.dist;
    }
    const d = Math.hypot(wx - prev.x, wy - prev.y);
    // 飛んだ（1 度に 2 マスを超えて動いた）ときは、足さずに 0 に戻す（位置だけ覚える。design §14.8）
    if (d > JUMP_CELLS) {
      this.dist = 0;
      return this.dist;
    }
    this.dist += d * 32;
    return this.dist;
  }

  reset(): void {
    this.dist = 0;
    this.last = null;
  }
}

/** 兵ごとの歩くコマ（足なみをそろえない）。止まっていればコマ 0 */
export function walkFrame(dist: number, slot: number, seed: number, moving: boolean): number {
  if (!moving) return 0;
  return ((Math.floor(dist / WALK_STEP + slot * 1.7 + seed * 0.9) % 4) + 4) % 4;
}

// ---- 兵の残りの棒（decisions §24） ----

/** 満タンの長さと塗る長さ（px）。size は兵の大きさ（焼いた大きさ × 表示の倍率）。減っていれば 1px は残し、満タンの長さにはしない */
export function barLength(size: number, ratio: number): { len: number; fill: number } {
  const len = Math.max(6, Math.round(16 * size));
  const fill = Math.max(1, Math.min(len - 1, Math.round(len * ratio)));
  return { len, fill };
}

// ---- 戦う動き（design §17.4〜§17.8） ----

/** 1 回の動きのうち、突きのコマの割合（8 割構え・2 割突き） */
export const STRIKE_SHARE = 0.2;
/** 突きのコマの間の踏み込み（盤の px。部隊の向きへ） */
export const LUNGE_PX = 1.4;
/** 弓兵の一斉射：引き始めから放つまで・放つコマの長さ・体ごとのずれの上限（リズムの時計のミリ秒） */
export const DRAW_MS = 400;
export const LOOSE_MS = 200;
export const LOOSE_JITTER_MS = 60;

/**
 * 0 以上 1 未満の、決まった数（部隊の番号・体の番号・何番目の数か から。Math.random は使わない）。
 * 32 ビットの整数のかき混ぜ（lowbias32）
 */
export function hash01(id: number, slot: number, k: number): number {
  let h = (Math.imul(id | 0, 0x9e3779b1) ^ Math.imul(slot + 1, 0x85ebca77) ^ Math.imul(k + 1, 0xc2b2ae3d)) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b) >>> 0;
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** 兵 1 体のリズム（長さ・ずれはミリ秒。ずれは、同じ部隊の体どうしで 3 分の 1 ずつ離す） */
export interface Rhythm {
  readonly period: number;
  readonly offset: number;
  /** 弓兵の一斉射で放つ時刻の、体ごとのずれ（0〜60） */
  readonly jitter: number;
}

export function rhythmOf(id: number, slot: number): Rhythm {
  const period = 800 + 400 * hash01(id, slot, 1);
  const offset = period * ((slot / 3 + 0.25 * hash01(id, slot, 2)) % 1);
  return { period, offset, jitter: LOOSE_JITTER_MS * hash01(id, slot, 3) };
}

/** リズムの時計 beat での位相（0 以上 1 未満） */
export function phaseAt(r: Rhythm, beat: number): number {
  const t = (beat + r.offset) % r.period;
  return (t < 0 ? t + r.period : t) / r.period;
}

/** beat で突きのコマか */
export function inStrike(r: Rhythm, beat: number): boolean {
  return phaseAt(r, beat) >= 1 - STRIKE_SHARE;
}

/** 前のコマの beat（prev）から今の beat までの間に、構えから突きに替わったか（位相が 0.8 をまたいだか）。またがずに突きに入ったときは数えない */
export function struckBetween(r: Rhythm, prev: number, beat: number): boolean {
  if (!(beat > prev)) return false;
  const edge = (1 - STRIKE_SHARE) * r.period;
  return Math.floor((beat + r.offset - edge) / r.period) > Math.floor((prev + r.offset - edge) / r.period);
}

/** rhythmOf の覚え（部隊の番号 × 3 ＋ 体の番号。毎コマ作り直さない） */
const RHYTHMS = new Map<number, Rhythm>();

/** 部隊の見えている体（0..n−1）のどれかが、このコマで突き切ったか */
export function unitStruck(id: number, n: number, prev: number, beat: number): boolean {
  for (let slot = 0; slot < n; slot++) {
    const key = id * 3 + slot;
    let r = RHYTHMS.get(key);
    if (!r) RHYTHMS.set(key, (r = rhythmOf(id, slot)));
    if (struckBetween(r, prev, beat)) return true;
  }
  return false;
}

/** 兵 1 体のコマと踏み込み */
export interface BodyAct {
  readonly frame: number;
  readonly lunge: boolean;
}

export interface ActInput {
  /** 敗走の進み具合（0 は敗走していない） */
  readonly rout: number;
  /** 突く部隊か（design §17.4） */
  readonly strike: boolean;
  /** 弓兵の一斉射の放つ時刻（リズムの時計。予定がなければ null） */
  readonly volleyAt: number | null;
  readonly beat: number;
  /** いつもの歩くコマ（walkFrame） */
  readonly walk: number;
}

/** どのコマを出すか（design §17.6）：敗走 → 突く → 一斉射 → いつも */
export function bodyAct(model: ModelId, r: Rhythm, inp: ActInput): BodyAct {
  if (inp.rout > 0) return { frame: inp.walk, lunge: false };
  if (inp.strike) {
    const s = inStrike(r, inp.beat);
    // 幟の護衛は姿勢がないので、立った絵のまま踏み込むだけ
    if (POSE_FRAMES[model] === 0) return { frame: 0, lunge: s };
    if (model === 'archer') return { frame: s ? POSE.smash : POSE.raise, lunge: s };
    return { frame: s ? POSE.strike : POSE.ready, lunge: s };
  }
  if (inp.volleyAt !== null && model === 'archer') {
    const R = inp.volleyAt + r.jitter;
    if (inp.beat >= inp.volleyAt - DRAW_MS && inp.beat < R) return { frame: POSE.draw, lunge: false };
    if (inp.beat >= R && inp.beat < R + LOOSE_MS) return { frame: POSE.loose, lunge: false };
  }
  return { frame: inp.walk, lunge: false };
}

/**
 * 体の数が prev から next に減ったとき、消える体の番号（design §17.8）。0 になるとき・減っていないときは空。
 * 本陣は将（体 0）が最後まで残り、護衛が消える。3 → 2 は、2 体のときに選ばれなかった護衛（guardAWider なら護衛 A を使うので、護衛 B の体 1）
 */
export function lostSlots(kind: Kind, prev: number, next: number, guardAWider = true): number[] {
  if (next <= 0 || next >= prev) return [];
  if (kind === 'hq') {
    if (prev === 3 && next === 2) return [guardAWider ? 1 : 2];
    if (prev === 3 && next === 1) return [1, 2];
    return [1];
  }
  if (prev === 3 && next === 2) return [0];
  if (prev === 3 && next === 1) return [0, 2];
  return [1];
}

/**
 * 体の数の減りを見張る（design §17.8）。前の数を覚え、減って 0 にならなかったときだけ、消える体の番号を返す。
 * 初め・隠したあと（reset）・引っぱっている間・敗走の間は、前の数を持たない（出さない）
 */
export class LossTracker {
  private prev: number | null = null;

  step(kind: Kind, total: number, rout: number, dragging: boolean, guardAWider: boolean): number[] {
    const prev = this.prev;
    const live = rout === 0 && !dragging;
    this.prev = live ? total : null;
    return live && prev !== null ? lostSlots(kind, prev, total, guardAWider) : [];
  }

  reset(): void {
    this.prev = null;
  }
}

/** 体のまん中と絵の大きさ */
export interface BodyCenter {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * 隠す直前に見えていた兵の、体のまん中（design §17.8）。全滅の出来事を出す前に部隊の絵がもう隠れていることがあるので、そのときに使う。
 * 入れ物は使い回す
 */
export class SeenCenters {
  private readonly buf: BodyCenter[] = [0, 1, 2].map(() => ({ x: 0, y: 0, w: 0, h: 0 }));
  private n = 0;

  /** 体のうち、見えている体だけを覚える（1 つもなければ空。敗走で兵が 0 になっていたら、倒れた兵を出さない） */
  record(bodies: readonly { readonly img: { readonly visible: boolean }; readonly x: number; readonly y: number; readonly up: number; readonly down: number; readonly left: number; readonly right: number }[]): void {
    let n = 0;
    for (const b of bodies) {
      if (!b.img.visible || n >= this.buf.length) continue;
      const c = this.buf[n++]!;
      c.x = b.x;
      c.y = b.y - b.up / 2;
      c.w = b.left + b.right;
      c.h = b.up + b.down;
    }
    this.n = n;
  }

  clear(): void {
    this.n = 0;
  }

  /** 覚えている位置（写しを返す） */
  get(): BodyCenter[] {
    return this.buf.slice(0, this.n).map((c) => ({ ...c }));
  }
}
