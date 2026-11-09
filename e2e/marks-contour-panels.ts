import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  assertBehindUser,
  type BoardState,
  type Box,
  boardStatePath,
  call,
  centre,
  check,
  command,
  dir,
  inside,
  observeMarks,
  readBoard,
  until,
} from "./marks-runtime.js";

export async function runMarksContourPanels(app: string) {
  const keys = ["light-left", "light-right", "panel-left", "panel-right"];
  const read = async () =>
    (await readBoard()) as BoardState & { contourPanels?: Box[] };
  await command(boardStatePath, "show-contour-panels");
  try {
    const scene = await until(
      read,
      (value) =>
        value.contourPanels?.length === 2 &&
        value.controls.length === keys.length &&
        keys.every((key) =>
          value.controls.some((control) => control.key === key),
        ),
    );
    assert.ok(
      scene,
      "native contour panel fixture publishes independent geometry",
    );
    const first = await observeMarks(app, { marks: { level: "fast" } });
    const items = first.observation.marks?.items ?? [];
    const coverage = scene.controls.map((control) => ({
      key: control.key,
      marks: items.filter((mark) =>
        inside(control.rect, centre(mark.bounds), 0),
      ),
    }));
    const falseMarks = items.filter((mark) => {
      const point = centre(mark.bounds);
      return (
        scene.contourPanels?.some((panel) => inside(panel, point, 0)) &&
        !scene.controls.some((control) => inside(control.rect, point, 0))
      );
    });
    check(
      "marks contour panels: light children and ordinary panel controls remain unique",
      coverage.every((control) => control.marks.length === 1),
      coverage,
    );
    check(
      "marks contour panels: neither panel becomes a mark",
      falseMarks.length === 0,
      falseMarks,
    );
    const clicks = [];
    for (const control of scene.controls) {
      const fresh = await observeMarks(app, {
        marks: { annotate: false, level: "fast" },
      });
      const matches = (fresh.observation.marks?.items ?? []).filter((mark) =>
        inside(control.rect, centre(mark.bounds), 0),
      );
      const before = (await read()).clicks.length;
      if (matches.length === 1) {
        await call("macos_click", {
          observationId: fresh.observation.observationId,
          markId: matches[0].id,
        });
      }
      const after =
        matches.length === 1
          ? await until(read, (value) => value.clicks.length > before, 3000)
          : undefined;
      const actual = after?.clicks.at(-1)?.target;
      const passed =
        actual === control.key &&
        after?.clicks.length === before + 1 &&
        after?.clicks.at(-1)?.active !== true;
      clicks.push({
        key: control.key,
        marks: matches.map((mark) => mark.id),
        actual,
        passed,
      });
    }
    const final = await read();
    check(
      "marks contour panels: single-dispatch child click receipts",
      clicks.every((click) => click.passed) &&
        final.clicks.length === scene.clicks.length + keys.length,
      clicks,
    );
    assertBehindUser("after contour panel child clicks", [scene.pid]);
    await writeFile(
      resolve(dir, "marks-contour-panels.png"),
      Buffer.from(first.image?.data ?? "", "base64"),
    );
    await writeFile(
      resolve(dir, "marks-contour-panels.json"),
      JSON.stringify(
        { scene, marks: first.observation.marks, coverage, falseMarks, clicks },
        null,
        2,
      ),
    );
  } finally {
    await command(boardStatePath, "clear-contour-panels");
    assert.ok(
      await until(
        read,
        (value) =>
          value.contourPanels?.length === 0 && value.controls.length > 20,
      ),
      "restore the original board before the remaining marks scenarios",
    );
  }
}
