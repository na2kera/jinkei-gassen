// 近接の「攻めの関係」と、短い途切れの保ち（design §17.4）。Phaser を読まない（画面なしでテストする）。
// 場面の attacking の相手が近接の距離にいる active の部隊から、攻めた側 → 相手 の関係を作る。攻撃された側は入れない。
// attacking は刻みごとに決まり、1〜2 刻みだけ空になることがあるので、空の場面 1 枚までは、覚えた相手への関係が続いているものとする。

import type { OrderKind, UnitStatus } from '@jinkei/engine';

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

export class StrikeTracker {
  /** 部隊ごとの、最後に関係があった場面の刻みと、そのときの相手 */
  private readonly last = new Map<number, { tick: number; target: number; gate: boolean }>();

  /**
   * 最新の場面（刻み tick）の部隊から、いまの攻めの関係を返す。毎コマ呼んでよい（同じ場面なら同じ答え）。
   * byId は units を番号で引く表（呼ぶ側が持っているものを渡す）
   */
  update(tick: number, units: readonly FightUnit[], byId: ReadonlyMap<number, FightUnit>, gate: FightGate | null): Relation[] {
    const out: Relation[] = [];
    for (const u of units) {
      // 敗走・全滅したら、すぐに保たない
      if (u.status !== 'active') {
        this.last.delete(u.id);
        continue;
      }
      const t = u.attacking;
      if (t !== null) {
        const unit = byId.get(t);
        const isGate = !unit && !!gate && gate.id === t;
        const tx = unit ? unit.x : gate?.x;
        const ty = unit ? unit.y : gate?.y;
        // 最後の場面でその刻みに全滅した相手は、突き続けない
        const alive = isGate || (!!unit && unit.status !== 'gone');
        if ((unit || isGate) && alive && tx !== undefined && ty !== undefined && Math.hypot(u.x - tx, u.y - ty) <= (isGate ? GATE_MELEE_DIST : MELEE_DIST)) {
          this.last.set(u.id, { tick, target: t, gate: isGate });
          out.push({ attacker: u.id, target: t, gate: isGate });
          continue;
        }
      }
      // 短い途切れ：空の場面 1 枚までは、覚えた相手への関係が続いているものとする。後退の号令中・相手の全滅では保たない
      const m = this.last.get(u.id);
      if (!m) continue;
      const gone = !m.gate && (byId.get(m.target)?.status ?? 'gone') === 'gone';
      if (u.order === 'retreat' || tick - m.tick > HOLD_TICKS || gone) {
        this.last.delete(u.id);
        continue;
      }
      out.push({ attacker: u.id, target: m.target, gate: m.gate });
    }
    return out;
  }

  clear(): void {
    this.last.clear();
  }
}
