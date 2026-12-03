// 戦う動き（design §17.4〜§17.8）の決まりを、画面なしで確かめる。
// node --experimental-strip-types --test で動かす。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HOLD_TICKS, pairKey, SPARK_WAIT_MS, SparkCue, StrikeTracker, VolleyPlanner, type FightGate, type FightUnit, type Relation, type SparkOut, type VolleyOut } from '../src/battle/fight.ts';
import { POSE } from '../src/art/stack/parts.ts';
import { bodyAct, DRAW_MS, hash01, inStrike, LossTracker, LOOSE_MS, lostSlots, phaseAt, rhythmOf, SeenCenters, STRIKE_SHARE, struckBetween, unitStruck, type ActInput } from '../src/art/stack/squad.ts';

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
/** 場面（刻み tick）が届いて、そのまま描く（observe → relations） */
const run = (tr: StrikeTracker, tick: number, units: FightUnit[], gate: FightGate | null = null): string[] => {
  const byId = new Map(units.map((u) => [u.id, u]));
  tr.observe(tick, units, byId, gate);
  return draw(tr, tick, units, gate);
};
/** 届いた場面を描くだけ（observe しない） */
const draw = (tr: StrikeTracker, tick: number, units: FightUnit[], gate: FightGate | null = null): string[] => {
  const out: Relation[] = [];
  tr.relations(tick, units, new Map(units.map((u) => [u.id, u])), gate, out);
  return out.map((r) => `${r.attacker}>${r.target}${r.gate ? 'g' : ''}`).sort();
};

test('M7 攻めの関係：近接の距離（1.3）にいる相手を攻めた側だけ。攻撃された側・遠い相手（弓）・全滅した相手は入れない。門は 1.7', () => {
  const tr = new StrikeTracker();
  assert.deepEqual(run(tr, 10, [unit(1, 0, 0, 2), unit(2, 1, 0, null)]), ['1>2']);
  assert.deepEqual(run(new StrikeTracker(), 10, [unit(1, 0, 0, 2), unit(2, 1, 0, 1)]), ['1>2', '2>1']);
  assert.deepEqual(run(new StrikeTracker(), 10, [unit(1, 0, 0, 2), unit(2, 3, 0, null)]), []);
  assert.deepEqual(run(new StrikeTracker(), 10, [unit(1, 0, 0, 2), unit(2, 1, 0, null, { status: 'gone' })]), []);
  assert.deepEqual(run(new StrikeTracker(), 10, [unit(1, 0, 0, 99)], { id: 99, x: 1.6, y: 0, status: 'active' }), ['1>99g']);
  assert.deepEqual(run(new StrikeTracker(), 10, [unit(1, 0, 0, 99)], { id: 99, x: 1.8, y: 0, status: 'active' }), []);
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
  // 別の相手を攻めた（相手を替えた）：遠い相手（弓）でも、古い相手への関係はすぐ捨てる（Codex の再現：刻み 10 で 1→2、刻み 12 で 1→3（距離 4））
  const t6 = new StrikeTracker();
  run(t6, 10, [unit(1, 0, 0, 2), unit(2, 1, 0, null), unit(3, 4, 0, null)]);
  assert.deepEqual(run(t6, 12, [unit(1, 0, 0, 3), unit(2, 2, 0, null), unit(3, 4, 0, null)]), []);
  assert.deepEqual(run(t6, 14, [unit(1, 0, 0, null), unit(2, 1, 0, null), unit(3, 4, 0, null)]), []);
  // 同じ相手でも、近接の距離の外から攻めた（離れて矢を射始めた）ら、すぐ捨てる（Fable の再レビュー）
  const t10 = new StrikeTracker();
  run(t10, 10, [unit(1, 0, 0, 2), unit(2, 1, 0, null)]);
  assert.deepEqual(run(t10, 12, [unit(1, 0, 0, 2), unit(2, 3, 0, null)]), []);
  // 後退の号令でも、奥の 2 行に着いて近接で攻めていれば突く（engine は堅守と同じく戦う）
  assert.deepEqual(run(new StrikeTracker(), 10, [unit(1, 0, 0, 2, { order: 'retreat' }), unit(2, 1, 0, null)]), ['1>2']);
  // 描く前に場面が 2 枚まとめて届いても（刻み 12 で攻め、14 で空）、刻みを飛ばさずに保つ（Fable の再現）
  const t7 = new StrikeTracker();
  run(t7, 10, [unit(1, 0, 0, 2), unit(2, 1, 0, null)]);
  t7.observe(12, [unit(1, 0, 0, 2), unit(2, 1, 0, null)], new Map([[1, unit(1, 0, 0, 2)], [2, unit(2, 1, 0, null)]]), null);
  assert.deepEqual(run(t7, 14, [unit(1, 0, 0, null), unit(2, 1, 0, null)]), ['1>2']);
  assert.deepEqual(run(t7, 16, [unit(1, 0, 0, null), unit(2, 1, 0, null)]), []);
  // 門：破れた門は突かない。保ちの間に門が破れた・なくなったら、すぐ保たない
  const gateAt = (status: 'active' | 'gone'): FightGate => ({ id: 99, x: 1.5, y: 0, status });
  assert.deepEqual(run(new StrikeTracker(), 10, [unit(1, 0, 0, 99)], gateAt('gone')), []);
  const t8 = new StrikeTracker();
  assert.deepEqual(run(t8, 10, [unit(1, 0, 0, 99)], gateAt('active')), ['1>99g']);
  assert.deepEqual(run(t8, 12, [unit(1, 0, 0, null)], gateAt('active')), ['1>99g']);
  assert.deepEqual(draw(t8, 12, [unit(1, 0, 0, null)], gateAt('gone')), []);
  const t9 = new StrikeTracker();
  run(t9, 10, [unit(1, 0, 0, 99)], gateAt('active'));
  assert.deepEqual(run(t9, 12, [unit(1, 0, 0, null)], null), []);
  // 2 倍速や描く回数に左右されない（刻みだけで決まる）：同じ刻みの場面を何回描いても保つ
  const t5 = new StrikeTracker();
  run(t5, 10, [unit(1, 0, 0, 2), unit(2, 1, 0, null)]);
  for (let i = 0; i < 30; i++) assert.deepEqual(draw(t5, 12, [unit(1, 0, 0, null), unit(2, 1, 0, null)]), ['1>2']);
  t5.clear();
  assert.deepEqual(run(t5, 12, [unit(1, 0, 0, null), unit(2, 1, 0, null)]), []);
});

// ---- 一斉射の予定（design §17.5） ----

const vout = (): VolleyOut => ({ fired: [], planned: [], cancelled: 0 });
const vstep = (vp: VolleyPlanner, beat: number, units: FightUnit[], striking: number[] = [], ended = false): VolleyOut => {
  const out = vout();
  vp.step(beat, units, new Map(units.map((u) => [u.id, u])), new Set(striking), ended, () => 0, out);
  return out;
};
const archer = (attacking: number | null, extra: Partial<FightUnit> = {}): FightUnit => unit(1, 0, 0, attacking, extra);
const foe = (x = 4, extra: Partial<FightUnit> = {}): FightUnit => unit(2, x, 0, null, extra);

test('M9 一斉射：決めてから 0.4 秒（beat）引いて放つ。次に決めるのは 0.7〜1.0 秒あと。放つ窓が過ぎたら予定を捨てる', () => {
  const vp = new VolleyPlanner();
  let o = vstep(vp, 1000, [archer(2), foe()]);
  assert.deepEqual(o.planned, [[1, 2]]);
  assert.equal(vp.at(1), 1000 + DRAW_MS);
  // 放つ時刻の前は出さない
  o = vstep(vp, 1399, [archer(2), foe()]);
  assert.equal(o.fired.length, 0);
  // 放つ時刻に、射手と相手のそのときの位置へ 1 回
  o = vstep(vp, 1400, [archer(2), foe(5)]);
  assert.deepEqual(o.fired, [{ shooter: 1, target: 2, fx: 0, fy: 0, tx: 5, ty: 0 }]);
  o = vstep(vp, 1420, [archer(2), foe(5)]);
  assert.equal(o.fired.length, 0);
  assert.equal(vp.at(1), 1400);
  // 放つ窓（放つ時刻 + 60 + 200）を過ぎたら捨てる
  vstep(vp, 1661, [archer(2), foe(5)]);
  assert.equal(vp.at(1), null);
  // 次に決めるのは 1000 + 700 から（rand は 0）
  assert.equal(vstep(vp, 1699, [archer(2), foe()]).planned.length, 0);
  assert.equal(vstep(vp, 1700, [archer(2), foe()]).planned.length, 1);
  // 近接の距離（1.3）の相手には矢を放たない（突く）
  assert.equal(vstep(new VolleyPlanner(), 0, [archer(2), foe(1)]).planned.length, 0);
  // 相手がもういないなら、予定を立てたときの位置へ
  const v2 = new VolleyPlanner();
  vstep(v2, 0, [archer(2), foe(4)]);
  assert.deepEqual(vstep(v2, 400, [archer(2), foe(6, { status: 'gone' })]).fired, [{ shooter: 1, target: 2, fx: 0, fy: 0, tx: 4, ty: 0 }]);
});

test('M10 一斉射の取り消し：決着・敗走・下がっている後退・近接に移った・放つ時に相手が近い。奥で撃っている後退は取り消さない', () => {
  const cases: [string, FightUnit[], number[], boolean][] = [
    ['決着', [archer(2), foe()], [], true],
    ['敗走', [archer(null, { status: 'routing' }), foe()], [], false],
    ['全滅', [foe()], [], false],
    ['後退で下がっている', [archer(null, { order: 'retreat' }), foe()], [], false],
    ['近接に移った', [archer(2), foe()], [1], false],
    ['放つ時に相手が近い', [archer(2), foe(1.2)], [], false],
  ];
  for (const [name, units, striking, ended] of cases) {
    const vp = new VolleyPlanner();
    vstep(vp, 0, [archer(2), foe()]);
    const o = vstep(vp, 400, units, striking, ended);
    assert.equal(o.fired.length, 0, name);
    assert.equal(o.cancelled, 1, name);
    assert.equal(vp.at(1), null, name);
  }
  // 後退の号令でも、奥の 2 行に着いて撃っている（attacking がある）なら、予定を立てて放つ
  const vp = new VolleyPlanner();
  assert.equal(vstep(vp, 0, [archer(2, { order: 'retreat' }), foe()]).planned.length, 1);
  assert.equal(vstep(vp, 400, [archer(2, { order: 'retreat' }), foe()]).fired.length, 1);
  // 決着のあとは、新しい予定も立てない
  assert.equal(vstep(new VolleyPlanner(), 0, [archer(2), foe()], [], true).planned.length, 0);
  // clear で予定も次の時刻も消える
  const v3 = new VolleyPlanner();
  vstep(v3, 0, [archer(2), foe()]);
  v3.clear();
  assert.equal(v3.at(1), null);
  assert.equal(vstep(v3, 10, [archer(2), foe()]).planned.length, 1);
});

// ---- 体の数の減りと、最後に見えていた位置（design §17.8） ----

test('M11 体の数の減り：前の数があり、敗走していないときだけ。初め・隠したあと・引っぱっている間・敗走の間は出さない', () => {
  const lt = new LossTracker();
  assert.deepEqual(lt.step('infantry', 3, 0, false, true), []);
  assert.deepEqual(lt.step('infantry', 3, 0, false, true), []);
  assert.deepEqual(lt.step('infantry', 2, 0, false, true), [0]);
  assert.deepEqual(lt.step('infantry', 1, 0, false, true), [1]);
  // 全滅（0）は出さない（destroyed の出来事が出す）
  assert.deepEqual(lt.step('infantry', 0, 0, false, true), []);
  // 隠したあとは前の数がない
  const l2 = new LossTracker();
  l2.step('hq', 3, 0, false, true);
  l2.reset();
  assert.deepEqual(l2.step('hq', 2, 0, false, true), []);
  // 本陣：3 → 1 は護衛 2 体
  l2.step('hq', 3, 0, false, true);
  assert.deepEqual(l2.step('hq', 1, 0, false, true), [1, 2]);
  // 敗走の間は出さず、前の数も持たない
  const l3 = new LossTracker();
  l3.step('archer', 3, 0, false, true);
  assert.deepEqual(l3.step('archer', 2, 0.2, false, true), []);
  assert.deepEqual(l3.step('archer', 1, 0.4, false, true), []);
  // 引っぱっている間も出さない
  const l4 = new LossTracker();
  l4.step('archer', 3, 0, false, true);
  assert.deepEqual(l4.step('archer', 2, 0, true, true), []);
  assert.deepEqual(l4.step('archer', 1, 0, false, true), []);
});

test('M12 隠す直前に見えていた位置：見えている体だけを覚える。1 つもなければ空。clear で消える。返すのは写し', () => {
  const body = (visible: boolean, x: number) => ({ img: { visible }, x, y: 100, up: 20, down: 2, left: 5, right: 6 });
  const sc = new SeenCenters();
  assert.deepEqual(sc.get(), []);
  sc.record([body(true, 10), body(true, 20), body(false, 30)]);
  assert.deepEqual(sc.get(), [
    { x: 10, y: 90, w: 11, h: 22 },
    { x: 20, y: 90, w: 11, h: 22 },
  ]);
  // 写しなので、書き換えても中は変わらない
  sc.get()[0]!.x = 999;
  assert.equal(sc.get()[0]!.x, 10);
  sc.record([body(true, 40), body(false, 0), body(false, 0)]);
  assert.deepEqual(sc.get().map((c) => c.x), [40]);
  // 敗走で兵が 0 になっていた（見えている体がない）：空
  sc.record([body(false, 11), body(false, 21), body(false, 31)]);
  assert.deepEqual(sc.get(), []);
  sc.record([body(true, 5), body(true, 6), body(true, 7)]);
  sc.clear();
  assert.deepEqual(sc.get(), []);
});

// ---- 火花を突きに合わせる（design §17.7） ----

test('M13 火花の番：時刻が来たら番にし、その組で攻めた側が突き切ったコマか、400ms（beat）待ったコマに出す。関係が消えたら番を捨てる', () => {
  const rel = (attacker: number, target: number): Relation => ({ attacker, target, gate: false });
  const fire = (cue: SparkCue, beat: number, now: number, rels: Relation[], struck: number[], speed = 1): SparkOut => {
    const out: SparkOut = { fire: [], onStrike: [] };
    cue.step(beat, now, speed, rels, new Set(struck), () => 0, out);
    return out;
  };
  const cue = new SparkCue();
  const r12 = rel(1, 2);
  // 番になったコマで、攻めた側が突き切っていれば、すぐ出す
  let o = fire(cue, 0, 0, [r12], [1]);
  assert.deepEqual(o.fire, [r12]);
  assert.deepEqual(o.onStrike, [true]);
  // 次に番にしてよいのは、いま + 350〜850 ÷ 倍速（rand は 0）
  assert.equal(fire(cue, 100, 349, [r12], [1]).fire.length, 0);
  // 番になっても、突き切るまで待つ
  assert.equal(fire(cue, 400, 350, [r12], []).fire.length, 0);
  // 別の相手を突いた体は合図にしない（部隊 3 が部隊 2 を攻めて突いても、組 1-2 の合図にはならない…3 は組 2-3）
  o = fire(cue, 500, 400, [r12, rel(3, 2)], [3]);
  assert.equal(o.fire.length, 1);
  assert.equal(o.fire[0]!.attacker, 3);
  // 攻めた側が突き切れば出す
  o = fire(cue, 600, 500, [r12], [1]);
  assert.deepEqual(o.onStrike, [true]);
  // 待ちの上限：番になってから 400（beat）たてば、突かなくても出す
  const c2 = new SparkCue();
  assert.equal(fire(c2, 1000, 0, [r12], []).fire.length, 0);
  assert.equal(fire(c2, 1000 + SPARK_WAIT_MS - 1, 10, [r12], []).fire.length, 0);
  o = fire(c2, 1000 + SPARK_WAIT_MS, 20, [r12], []);
  assert.deepEqual(o.onStrike, [false]);
  // 互いに攻めている組は 1 組（1 回）
  const c3 = new SparkCue();
  assert.equal(fire(c3, 0, 0, [r12, rel(2, 1)], [1, 2]).fire.length, 1);
  // 関係が消えたら番を捨てる：同じ組がまた攻めても、番は新しく数える（古い番の待ちを持ち越さない）
  const c4 = new SparkCue();
  fire(c4, 0, 0, [r12], []);
  assert.equal(fire(c4, 300, 10, [], []).fire.length, 0);
  assert.equal(fire(c4, 450, 20, [r12], []).fire.length, 0);
  assert.equal(fire(c4, 849, 30, [r12], []).fire.length, 0);
  assert.equal(fire(c4, 850, 40, [r12], []).fire.length, 1);
  // 次の時刻は、番になった時刻から数える（突きを待ったぶん、間隔は延びない）：番 1000・出す 1300 なら、次は 1000 + 350
  const c6 = new SparkCue();
  assert.equal(fire(c6, 0, 1000, [r12], []).fire.length, 0);
  assert.equal(fire(c6, 300, 1300, [r12], [1]).fire.length, 1);
  assert.equal(fire(c6, 340, 1349, [r12], [1]).fire.length, 0);
  assert.equal(fire(c6, 350, 1350, [r12], [1]).fire.length, 1);
  // 2 倍速では、次に番にしてよい時刻が半分
  const c5 = new SparkCue();
  fire(c5, 0, 0, [r12], [1], 2);
  assert.equal(fire(c5, 10, 174, [r12], [1], 2).fire.length, 0);
  assert.equal(fire(c5, 20, 175, [r12], [1], 2).fire.length, 1);
});
