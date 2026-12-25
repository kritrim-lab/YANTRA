import assert from "node:assert/strict";
import { test } from "node:test";
import { format, Metrics, thin, ticks, type Point } from "./metrics.ts";
import { plain } from "./ui.ts";

const points = (m: Metrics, chart: string, split = "train") => m.charts.get(chart)?.series.get(split);

test("reads lines that arrive in pieces, among other output", () => {
  const m = new Metrics("");
  m.feed("epoch 1\r\n 50%|###  | [yantra] step=1 lo");
  assert.equal(m.charts.size, 0);
  m.feed("ss=0.5 lr=3e-05\n[yantra] step=2 loss=nan lr=-inf\nnot [yantra] at all\n");
  assert.deepEqual(points(m, "loss"), [[1, 0.5], [2, NaN]]);
  assert.deepEqual(points(m, "lr"), [[1, 3e-5], [2, -Infinity]]);
});

test("train, val and test share a chart", () => {
  const m = new Metrics("");
  m.feed("[yantra] step=1 train_loss=1 val_loss=2 test/loss=3 loss_scale=4 accuracy=5 eval_accuracy=6\n");
  assert.deepEqual([...m.charts.keys()].sort(), ["accuracy", "loss", "loss_scale"]);
  assert.deepEqual([...m.charts.get("loss")!.series.keys()], ["train", "val", "test"]);
  assert.deepEqual(points(m, "accuracy", "val"), [[1, 6]]);
});

test("a plain loss and a train_loss stay separate at every step", () => {
  const m = new Metrics("");
  for (const step of [1, 2, 3]) m.feed(`[yantra] step=${step} loss=1 train_loss=2\n`);
  assert.deepEqual(points(m, "loss"), [[1, 1], [2, 1], [3, 1]]);
  assert.deepEqual(points(m, "train_loss"), [[1, 2], [2, 2], [3, 2]]);
  const reversed = new Metrics("");
  for (const step of [1, 2, 3]) reversed.feed(`[yantra] step=${step} train_loss=2 loss=1\n`);
  assert.deepEqual([...reversed.charts.values()].flatMap((c) => [...c.series.values()].map((p) => p.length)), [3, 3]);
});

test("a new run replaces the old one, a validation pass doesn't", () => {
  const m = new Metrics("");
  m.feed("[yantra] step=1 loss=1\n[yantra] step=2 loss=2\n[yantra] step=1 val_loss=3\n");
  assert.equal(points(m, "loss")!.length, 2);
  m.feed("[yantra] step=1 loss=9\n");
  assert.deepEqual(points(m, "loss"), [[1, 9]]);
  m.begin();
  assert.equal(m.charts.size, 1, "kept until the new run logs something");
  m.feed("[yantra] step=5 other=1\n");
  assert.deepEqual([...m.charts.keys()], ["other"]);
});

test("long runs keep their recent points and stay bounded", () => {
  const m = new Metrics("");
  let text = "";
  for (let i = 1; i <= 100_000; i++) text += `[yantra] step=${i} loss=${i}\n`;
  m.feed(text);
  const kept = points(m, "loss")!;
  assert.ok(kept.length <= 20_001, String(kept.length));
  assert.deepEqual(kept.at(-1), [100_000, 100_000]);
  assert.ok(kept.every((p, i) => !i || p[0] > kept[i - 1][0]));
});

test("axes get round numbers inside the range", () => {
  assert.deepEqual(ticks(0.13, 0.93, 4), [0.2, 0.4, 0.6, 0.8]);
  assert.deepEqual(ticks(1, 60, 3), [20, 40, 60]);
  assert.deepEqual(ticks(-1e-4, 1e-4, 4), [-1e-4, -5e-5, 0, 5e-5, 1e-4]);
  assert.equal(format(3e-5), "3.00e-5");
  assert.equal(format(NaN), "NaN");
});

test("thinning keeps spikes", () => {
  const line: Point[] = Array.from({ length: 10_000 }, (_, i) => [i, i === 5005 ? 99 : 1]);
  const kept = thin(line, 100);
  assert.ok(kept.length <= 200);
  assert.ok(kept.some((p) => p[1] === 99));
});

test("terminal text loses colours and overdrawn progress", () => {
  assert.equal(plain("\x1b[31mred\x1b[0m\r\n10%\r20%\rdone\r\n"), "red\ndone\n");
});
