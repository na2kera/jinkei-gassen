// 近接の「攻めの関係」と、短い途切れの保ち（design §17.4）。Phaser を読まない（画面なしでテストする）。
// 場面の attacking の相手が近接の距離にいる active の部隊から、攻めた側 → 相手 の関係を作る。攻撃された側は入れない。
// attacking は刻みごとに決まり、1〜2 刻みだけ空になることがあるので、空の場面 1 枚までは、覚えた相手への関係が続いているものとする。

import type { OrderKind, UnitStatus } from '@jinkei/engine';
import { DRAW_MS, LOOSE_JITTER_MS, LOOSE_MS } from '../art/stack/squad.ts';

/** 部隊なら 1.3、門なら 1.7（門は少し離れた所からも攻められる）まで近接とみなす */
export const MELEE_DIST = 1.3;
export const GATE_MELEE_DIST = 1.7;
/** 保つ長さ（場面の刻み）。場面は 2 刻みに 1 回届くので、空の場面 1 枚まで */
export const HOLD_TICKS = 2;
/** 火花の出す番になってから、攻めた側が突き切らなくても出すまでの長さ（リズムの時計のミリ秒。design §17.7） */
export const SPARK_WAIT_MS = 400;

/** 関係を決めるのに要る、部隊の中身（UnitSample の位置と、場面の UnitView の一部） */
export interface FightUnit {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly status: UnitStatus;
  readonly attacking: number | null;
  readonly order: OrderKind | null;
}

export interface FightGate {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly status: UnitStatus;
}

/** 攻めた側 → 相手（gate なら相手は門） */
export interface Relation {
  readonly attacker: number;
  readonly target: number;
  readonly gate: boolean;
}

/** 2 部隊の組の鍵（向きによらない） */
export function pairKey(a: number, b: number): number {
  return Math.min(a, b) * 1000 + Math.max(a, b);
}

/**
 * 近接の攻めの関係と、短い途切れの保ち（design §17.4）。
 * observe は場面が届くたびに 1 回（描く前に何枚もまとめて届いても、刻みを飛ばさないように）、relations は描くたびに呼ぶ
 */
export class StrikeTracker {
  /** 部隊ごとの、最後に近接の関係があった場面の刻みと、そのときの関係（関係の物は使い回す） */
  private readonly last = new Map<number, { tick: number; rel: Relation }>();

  /** 届いた場面（刻み tick。位置は場面の位置）で、近接の距離にいる相手を攻めた部隊の、刻みと相手を覚える */
  observe(tick: number, units: readonly FightUnit[], byId: ReadonlyMap<number, FightUnit>, gate: FightGate | null): void {
    for (const u of units) {
      // 敗走・全滅したら、すぐに保たない
      if (u.status !== 'active') {
        this.last.delete(u.id);
        continue;
      }
      const t = u.attacking;
      if (t === null) continue;
      const unit = byId.get(t);
      const isGate = !unit && !!gate && gate.id === t;
      const tgt = unit ?? (isGate ? gate : null);
      const m = this.last.get(u.id);
      // その刻みに全滅した相手・破れた門は、突き続けない
      if (tgt && tgt.status !== 'gone' && Math.hypot(u.x - tgt.x, u.y - tgt.y) <= (isGate ? GATE_MELEE_DIST : MELEE_DIST)) {
        if (m && m.rel.target === t && m.rel.gate === isGate) m.tick = tick;
        else this.last.set(u.id, { tick, rel: { attacker: u.id, target: t, gate: isGate } });
      } else if (m) {
        // 近接の距離の外の相手を攻めた（別の相手への矢、離れた同じ相手への矢など）：保ちは捨てる
        this.last.delete(u.id);
      }
    }
  }

  /**
   * 最新の場面（刻み tick）の部隊から、いまの攻めの関係を out に入れる（毎コマ呼んでよい。同じ場面なら同じ答え）。
   * その場面で近接の関係があった部隊と、空の場面 1 枚までの途切れ。攻撃された側は入れない。
   * 後退の号令で下がっている（engine は下がっている間は戦わない）・相手の全滅・門が破れた・別の相手を攻めたときは保たない
   */
  relations(tick: number, units: readonly FightUnit[], byId: ReadonlyMap<number, FightUnit>, gate: FightGate | null, out: Relation[]): void {
    out.length = 0;
    for (const u of units) {
      const m = this.last.get(u.id);
      if (!m) continue;
      if (u.status !== 'active') {
        this.last.delete(u.id);
        continue;
      }
      const r = m.rel;
      if (m.tick !== tick) {
        const gone = r.gate ? !gate || gate.id !== r.target || gate.status === 'gone' : (byId.get(r.target)?.status ?? 'gone') === 'gone';
        if (u.order === 'retreat' || tick - m.tick > HOLD_TICKS || gone || (u.attacking !== null && u.attacking !== r.target)) {
          this.last.delete(u.id);
          continue;
        }
      }
      out.push(r);
    }
  }

  clear(): void {
    this.last.clear();
  }
}

/** SparkCue.step の結果（毎コマ使い回す）。出す組の関係と、攻めた側が突き切ったコマか（false なら待ちの上限で出す） */
export interface SparkOut {
  readonly fire: Relation[];
  readonly onStrike: boolean[];
}

/**
 * 火花と音を、突きに合わせる（design §17.7）。組ごとに、次の時刻が来たら出す番にし、
 * その組で攻めた側の兵が突き切ったコマ（struck）か、番になってから SPARK_WAIT_MS（beat）たったコマに出す。
 * 次の時刻は、番になった時刻 + (350〜850) ÷ 倍速（待ったぶん間隔が延びないように。出す回数の決まりはいまのまま。decisions §26）。
 * 組の関係がなくなったら番を捨てる（攻める相手を替えたとき、古い組で出さない）
 */
export class SparkCue {
  /** 組 → 番になったときの beat と時刻（実時間） */
  private readonly due = new Map<number, { beat: number; now: number }>();
  /** 組 → 次に番にしてよい時刻（実時間） */
  private readonly next = new Map<number, number>();
  private readonly first = new Map<number, Relation>();
  private readonly struckPairs = new Set<number>();

  step(beat: number, now: number, speed: number, relations: readonly Relation[], struck: ReadonlySet<number>, rand: () => number, out: SparkOut): void {
    out.fire.length = 0;
    out.onStrike.length = 0;
    this.first.clear();
    this.struckPairs.clear();
    for (const r of relations) {
      const key = pairKey(r.attacker, r.target);
      if (!this.first.has(key)) this.first.set(key, r);
      // 別の相手を突いた体は合図にしない（その組で攻めた側の突きだけ）
      if (struck.has(r.attacker)) this.struckPairs.add(key);
    }
    for (const key of this.due.keys()) if (!this.first.has(key)) this.due.delete(key);
    for (const [key, r] of this.first) {
      let since = this.due.get(key);
      if (since === undefined) {
        if (now < (this.next.get(key) ?? 0)) continue;
        since = { beat, now };
        this.due.set(key, since);
      }
      const hit = this.struckPairs.has(key);
      if (!hit && beat - since.beat < SPARK_WAIT_MS) continue;
      this.due.delete(key);
      this.next.set(key, since.now + (350 + rand() * 500) / speed);
      out.fire.push(r);
      out.onStrike.push(hit);
    }
  }

  clear(): void {
    this.due.clear();
    this.next.clear();
  }
}

/** 一斉射で放つ矢の、射手と相手の位置（戦場の座標） */
export interface VolleyShot {
  readonly shooter: number;
  readonly target: number;
  readonly fx: number;
  readonly fy: number;
  readonly tx: number;
  readonly ty: number;
}

/** VolleyPlanner.step の結果（毎コマ使い回す） */
export interface VolleyOut {
  readonly fired: VolleyShot[];
  /** 予定を立てた組（射手・相手） */
  readonly planned: [number, number][];
  cancelled: number;
}

/**
 * 弓兵の一斉射の予定（design §17.5）。場面の attacking が近接の距離より遠い部隊（弓兵）は、決めてから DRAW_MS 引いてから放つ。
 * 予定・姿勢の窓・次に決める時刻は、リズムの時計（beat）の上に置く（倍速を切り替えても窓が飛ばない）。Phaser を読まない
 */
export class VolleyPlanner {
  private readonly plans = new Map<number, { at: number; target: number; tx: number; ty: number; fired: boolean }>();
  /** 次に一斉射を決める時刻（beat） */
  private readonly next = new Map<number, number>();

  /** 放つ時刻（beat）。予定がなければ null */
  at(id: number): number | null {
    return this.plans.get(id)?.at ?? null;
  }

  /**
   * beat の時点で、予定を進める・取り消す・立てる。striking は近接で突いている部隊、ended は決着したか、rand は 0 以上 1 未満の数。
   * out は空にしてから渡す
   */
  step(beat: number, units: readonly FightUnit[], byId: ReadonlyMap<number, FightUnit>, striking: ReadonlySet<number>, ended: boolean, rand: () => number, out: VolleyOut): void {
    for (const [id, p] of this.plans) {
      const s = byId.get(id);
      const t = byId.get(p.target);
      const tAlive = !!t && t.status !== 'gone';
      const due = !p.fired && beat >= p.at;
      const close = due && !!s && tAlive && Math.hypot(t.x - s.x, t.y - s.y) <= MELEE_DIST;
      // 決着・敗走・全滅・後退の号令で下がっている（攻撃していない）・近接に移った・放つ時に相手が近接の距離にいる：予定と姿勢を一緒に捨てる。
      // 後退の号令でも、奥の 2 行に着いて撃っている（attacking がある）なら捨てない（engine は堅守と同じく撃つ）
      if (ended || !s || s.status !== 'active' || (s.order === 'retreat' && s.attacking === null) || striking.has(id) || close) {
        if (!p.fired) out.cancelled++;
        this.plans.delete(id);
        continue;
      }
      if (due) {
        p.fired = true;
        out.fired.push({ shooter: id, target: p.target, fx: s.x, fy: s.y, tx: tAlive ? t.x : p.tx, ty: tAlive ? t.y : p.ty });
      }
      // 放つコマの窓（長くて放つ時刻 + 260）が過ぎたら捨てる
      if (p.fired && beat > p.at + LOOSE_JITTER_MS + LOOSE_MS) this.plans.delete(id);
    }
    if (ended) return;
    for (const u of units) {
      const target = u.attacking;
      if (target === null || u.status !== 'active' || striking.has(u.id) || this.plans.has(u.id)) continue;
      const t = byId.get(target);
      if (!t) continue;
      if (Math.hypot(t.x - u.x, t.y - u.y) <= MELEE_DIST) continue;
      if (beat < (this.next.get(u.id) ?? -Infinity)) continue;
      this.next.set(u.id, beat + 700 + rand() * 300);
      out.planned.push([u.id, target]);
      this.plans.set(u.id, { at: beat + DRAW_MS, target, tx: t.x, ty: t.y, fired: false });
    }
  }

  clear(): void {
    this.plans.clear();
    this.next.clear();
  }
}
