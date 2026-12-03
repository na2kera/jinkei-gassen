// 戦う動き（design §17.4〜§17.8）の決まりを、画面なしで確かめる。
// node --experimental-strip-types --test で動かす。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HOLD_TICKS, pairKey, StrikeTracker, type FightUnit } from '../src/battle/fight.ts';
import { POSE } from '../src/art/stack/parts.ts';
import { bodyAct, DRAW_MS, hash01, inStrike, LOOSE_MS, lostSlots, phaseAt, rhythmOf, STRIKE_SHARE, struckBetween, unitStruck, type ActInput } from '../src/art/stack/squad.ts';

// ---- リズム ----

test('M1 リズム：長さは 0.8〜1.2 秒、ずれは体の番号 ÷ 3 から 0.25 の幅、同じ入力なら同じ答え', () => {
  for (let id = 0; id < 300; id++)
    for (let slot = 0; slot < 3; slot++) {
      const r = rhythmOf(id, slot);
      assert.ok(r.period >= 800 && r.period < 1200, `長さ ${r.period}`);
      const f = r.offset / r.period;
      // 体 0 は [0, 0.25)、体 1 は [1/3, 1/3 + 0.25)、体 2 は [2/3, 2/3 + 0.25)：同じ部隊の体どうしが、作りでそろわない
      const lo = slot / 3;
      assert.ok(f >= lo - 1e-9 && f < lo + 0.25 + 1e-9, `id ${id} 体 ${slot} ずれ ${f}`);
      assert.ok(r.jitter >= 0 && r.jitter < 60);
      assert.deepEqual(rhythmOf(id, slot), r);
    }
  for (let i = 0; i < 1000; i++) {
    const h = hash01(i, i % 3, i % 4);
    assert.ok(h >= 0 && h < 1);
  }
});

test('M2 構えと突きの割合は 8:2。位相は 0 以上 1 未満', () => {
  for (const [id, slot] of [
    [1, 0],
    [7, 1],
    [42, 2],
  ] as const) {
    const r = rhythmOf(id, slot);
    let strike = 0;
    const N = 20000;
    for (let i = 0; i < N; i++) {
      const beat = (i / N) * r.period * 10;
      const p = phaseAt(r, beat);
      assert.ok(p >= 0 && p < 1);
      if (inStrike(r, beat)) strike++;
    }
    assert.ok(Math.abs(strike / N - STRIKE_SHARE) < 0.002, `${strike / N}`);
  }
  // 負の時計でも位相は 0 以上
  assert.ok(phaseAt(rhythmOf(3, 0), -12345) >= 0);
});

test('M3 突き切った瞬間：位相が 0.8 をまたいだときだけ。またがずに突きに入っていたら数えない。1 周期をこえる間なら必ず', () => {
  const r = rhythmOf(5, 1);
  // 構えから突きに替わる時刻
  const edge = (1 - STRIKE_SHARE) * r.period - r.offset + r.period * 3;
  assert.equal(inStrike(r, edge - 1), false);
  assert.equal(inStrike(r, edge + 1), true);
  assert.equal(struckBetween(r, edge - 1, edge + 1), true);
  assert.equal(struckBetween(r, edge - 5, edge - 1), false);
  // 突きの途中から見始めても数えない
  assert.equal(struckBetween(r, edge + 1, edge + 30), false);
  assert.equal(struckBetween(r, edge + 1, edge + 1), false);
  assert.equal(struckBetween(r, 0, r.period * 1.01), true);
  // 1 コマ（16ms）ずつ進めると、1 周期にちょうど 1 回
  let n = 0;
  for (let t = 0; t < r.period * 20; t += 16) if (struckBetween(r, t, t + 16)) n++;
  assert.ok(n === 20 || n === 19 || n === 21, `${n}`);
  // 部隊：見えている体のどれか
  let any = 0;
  for (let t = 0; t < 5000; t += 16) if (unitStruck(9, 3, t, t + 16)) any++;
  assert.ok(any >= 12, `${any}`);
  for (let t = 0; t < 5000; t += 16) assert.equal(unitStruck(9, 0, t, t + 16), false);
});

// ---- どのコマを出すか（design §17.6） ----

const base: ActInput = { rout: 0, strike: false, volleyAt: null, beat: 0, walk: 2 };
const strikeBeat = (r: ReturnType<typeof rhythmOf>): number => (1 - STRIKE_SHARE / 2) * r.period - r.offset + r.period * 5;
const readyBeat = (r: ReturnType<typeof rhythmOf>): number => 0.3 * r.period - r.offset + r.period * 5;

test('M4 コマの順：敗走 → 突く → 一斉射 → いつも', () => {
  const r = rhythmOf(11, 0);
  // 敗走中はいつもの歩くコマ（突く部隊でも）
  assert.deepEqual(bodyAct('infantry', r, { ...base, rout: 0.3, strike: true, beat: strikeBeat(r) }), { frame: 2, lunge: false });
  // 突く：構え（コマ 4）・突き（コマ 5）。突きの間だけ踏み込む
  for (const m of ['infantry', 'shield', 'cavalry', 'general', 'generalF'] as const) {
    assert.deepEqual(bodyAct(m, r, { ...base, strike: true, beat: readyBeat(r) }), { frame: POSE.ready, lunge: false }, m);
    assert.deepEqual(bodyAct(m, r, { ...base, strike: true, beat: strikeBeat(r) }), { frame: POSE.strike, lunge: true }, m);
  }
  // 弓兵の近接は 振り上げ（6）・叩く（7）
  assert.deepEqual(bodyAct('archer', r, { ...base, strike: true, beat: readyBeat(r) }), { frame: POSE.raise, lunge: false });
  assert.deepEqual(bodyAct('archer', r, { ...base, strike: true, beat: strikeBeat(r) }), { frame: POSE.smash, lunge: true });
  // 幟の護衛は立った絵（コマ 0）のまま、踏み込みだけ
  for (const m of ['guardA', 'guardB'] as const) {
    assert.deepEqual(bodyAct(m, r, { ...base, strike: true, beat: readyBeat(r) }), { frame: 0, lunge: false });
    assert.deepEqual(bodyAct(m, r, { ...base, strike: true, beat: strikeBeat(r) }), { frame: 0, lunge: true });
  }
  // 突く部隊なら、一斉射の窓の中でも近接が先
  assert.equal(bodyAct('archer', r, { ...base, strike: true, volleyAt: 1000, beat: 900 }).frame >= POSE.raise, true);
  // いつも
  assert.deepEqual(bodyAct('infantry', r, base), { frame: 2, lunge: false });
});

test('M5 一斉射の姿勢：放つ 0.4 秒前から引く、体ごとのずれ（0〜60）のあと 0.2 秒放つ、それ以外はいつもの絵', () => {
  const R = 10000;
  for (let slot = 0; slot < 3; slot++) {
    const r = rhythmOf(21, slot);
    const at = (beat: number): number => bodyAct('archer', r, { ...base, volleyAt: R, beat }).frame;
    assert.equal(at(R - DRAW_MS - 1), 2);
    assert.equal(at(R - DRAW_MS), POSE.draw);
    assert.equal(at(R + r.jitter - 0.01), POSE.draw);
    assert.equal(at(R + r.jitter), POSE.loose);
    assert.equal(at(R + r.jitter + LOOSE_MS - 0.01), POSE.loose);
    assert.equal(at(R + r.jitter + LOOSE_MS), 2);
  }
  // 弓兵でなければ、一斉射の窓はない
  assert.equal(bodyAct('infantry', rhythmOf(21, 0), { ...base, volleyAt: R, beat: R }).frame, 2);
});

// ---- 兵が減ったときの倒れた兵（design §17.8） ----

test('M6 消える体：ふつうの部隊は前のまん中から、本陣は将を残して護衛から。0 になる・減らないときは空', () => {
  assert.deepEqual(lostSlots('infantry', 3, 2), [0]);
  assert.deepEqual(lostSlots('archer', 2, 1), [1]);
  assert.deepEqual(lostSlots('cavalry', 3, 1), [0, 2]);
  assert.deepEqual(lostSlots('infantry', 3, 0), []);
  assert.deepEqual(lostSlots('infantry', 2, 2), []);
  assert.deepEqual(lostSlots('infantry', 2, 3), []);
  // 本陣：3 体は 将（0）・護衛 B（1）・護衛 A（2）。2 体のときに護衛 A を使うなら、消えるのは護衛 B
  assert.deepEqual(lostSlots('hq', 3, 2, true), [1]);
  assert.deepEqual(lostSlots('hq', 3, 2, false), [2]);
  assert.deepEqual(lostSlots('hq', 2, 1), [1]);
  assert.deepEqual(lostSlots('hq', 3, 1), [1, 2]);
});

// ---- 攻めの関係と、途切れの保ち（design §17.4） ----

const unit = (id: number, x: number, y: number, attacking: number | null, extra: Partial<FightUnit> = {}): FightUnit => ({ id, x, y, status: 'active', attacking, order: null, ...extra });
const run = (tr: StrikeTracker, tick: number, units: FightUnit[], gate: { id: number; x: number; y: number } | null = null): string[] =>
  tr
    .update(tick, units, new Map(units.map((u) => [u.id, u])), gate)
    .map((r) => `${r.attacker}>${r.target}${r.gate ? 'g' : ''}`)
    .sort();

test('M7 攻めの関係：近接の距離（1.3）にいる相手を攻めた側だけ。攻撃された側・遠い相手（弓）・全滅した相手は入れない。門は 1.7', () => {
  const tr = new StrikeTracker();
  assert.deepEqual(run(tr, 10, [unit(1, 0, 0, 2), unit(2, 1, 0, null)]), ['1>2']);
  assert.deepEqual(run(new StrikeTracker(), 10, [unit(1, 0, 0, 2), unit(2, 1, 0, 1)]), ['1>2', '2>1']);
  assert.deepEqual(run(new StrikeTracker(), 10, [unit(1, 0, 0, 2), unit(2, 3, 0, null)]), []);
  assert.deepEqual(run(new StrikeTracker(), 10, [unit(1, 0, 0, 2), unit(2, 1, 0, null, { status: 'gone' })]), []);
  assert.deepEqual(run(new StrikeTracker(), 10, [unit(1, 0, 0, 99)], { id: 99, x: 1.6, y: 0 }), ['1>99g']);
  assert.deepEqual(run(new StrikeTracker(), 10, [unit(1, 0, 0, 99)], { id: 99, x: 1.8, y: 0 }), []);
  assert.equal(pairKey(3, 7), pairKey(7, 3));
});

test('M8 途切れの保ち：場面は 2 刻みごと。空の場面 1 枚までは保ち、2 枚続けば保たない。敗走・後退・相手の全滅では、すぐ保たない', () => {
  assert.equal(HOLD_TICKS, 2);
  const tr = new StrikeTracker();
  assert.deepEqual(run(tr, 10, [unit(1, 0, 0, 2), unit(2, 1, 0, null)]), ['1>2']);
  // 同じ場面を何コマ描いても同じ
  assert.deepEqual(run(tr, 10, [unit(1, 0, 0, 2), unit(2, 1, 0, null)]), ['1>2']);
  // 空の場面 1 枚（刻み 12）：保つ
  assert.deepEqual(run(tr, 12, [unit(1, 0, 0, null), unit(2, 1, 0, null)]), ['1>2']);
  // また攻める（刻み 14）
  assert.deepEqual(run(tr, 14, [unit(1, 0, 0, 2), unit(2, 1, 0, null)]), ['1>2']);
  // 空の場面 2 枚（刻み 16・18）：16 は保ち、18 で切れる
  assert.deepEqual(run(tr, 16, [unit(1, 0, 0, null), unit(2, 1, 0, null)]), ['1>2']);
  assert.deepEqual(run(tr, 18, [unit(1, 0, 0, null), unit(2, 1, 0, null)]), []);
  // 切れたあとは、空の場面が続いても戻らない
  assert.deepEqual(run(tr, 20, [unit(1, 0, 0, null), unit(2, 1, 0, null)]), []);
  // 後退の号令：すぐ切る
  const t2 = new StrikeTracker();
  run(t2, 10, [unit(1, 0, 0, 2), unit(2, 1, 0, null)]);
  assert.deepEqual(run(t2, 12, [unit(1, 0, 0, null, { order: 'retreat' }), unit(2, 1, 0, null)]), []);
  // 敗走：すぐ切る（その後 active に戻ることはない）
  const t3 = new StrikeTracker();
  run(t3, 10, [unit(1, 0, 0, 2), unit(2, 1, 0, null)]);
  assert.deepEqual(run(t3, 12, [unit(1, 0, 0, null, { status: 'routing' }), unit(2, 1, 0, null)]), []);
  // 相手の全滅：すぐ切る
  const t4 = new StrikeTracker();
  run(t4, 10, [unit(1, 0, 0, 2), unit(2, 1, 0, null)]);
  assert.deepEqual(run(t4, 12, [unit(1, 0, 0, null), unit(2, 1, 0, null, { status: 'gone' })]), []);
  // 2 倍速や描く回数に左右されない（刻みだけで決まる）：同じ刻みの場面を何回描いても保つ
  const t5 = new StrikeTracker();
  run(t5, 10, [unit(1, 0, 0, 2), unit(2, 1, 0, null)]);
  for (let i = 0; i < 30; i++) assert.deepEqual(run(t5, 12, [unit(1, 0, 0, null), unit(2, 1, 0, null)]), ['1>2']);
  t5.clear();
  assert.deepEqual(run(t5, 12, [unit(1, 0, 0, null), unit(2, 1, 0, null)]), []);
});
