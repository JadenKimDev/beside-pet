import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { Persona } from "./persona.ts";
import { loadSet, parseSet } from "./set.ts";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

/** 지어낸 인물 셋: 프로필 있는 둘과 프로필 없이 잇는 하나. */
const PERSONAS: Record<string, Persona> = {
  first: {
    name: "first",
    situation: "지어낸 인물: 고양이 단추를 지난달 보냈다",
    language: "ko",
    profile: { griefPath: "afterLoss", petName: "단추" },
    turns: ["단추가 보고 싶어요."],
  },
  "long-first": {
    name: "long-first",
    situation: "지어낸 인물: 긴 대본",
    language: "ko",
    profile: { griefPath: "afterLoss" },
    turns: ["하나", "둘"],
  },
  resume: {
    name: "resume",
    situation: "지어낸 인물: 프로필 없이 잇는다",
    language: "ko",
    profile: null,
    turns: ["아까 하던 얘기요."],
  },
};

const find = (name: string): Persona | undefined => PERSONAS[name];

function parse(entries: object): ReturnType<typeof parseSet> {
  return parseSet("sample.json", JSON.stringify(entries), find);
}

test("맞는 세트를 순서대로 인물을 붙여 읽는다", () => {
  const set = parse([
    { persona: "first", resetBefore: true },
    { persona: "resume", resetBefore: false },
    { persona: "long-first", resetBefore: true },
  ]);
  assert.equal(set.name, "sample");
  assert.deepEqual(
    set.entries.map((entry) => [entry.persona.name, entry.resetBefore, entry.kind]),
    [
      ["first", true, "script"],
      ["resume", false, "script"],
      ["long-first", true, "long"],
    ],
  );
  assert.equal(set.entries[0]?.persona, PERSONAS.first);
});

test("없는 인물을 막는다", () => {
  assert.throws(
    () => parse([{ persona: "nobody", resetBefore: true }]),
    /\[0\]\.persona \(nobody\) 인물 파일이 없습니다/,
  );
});

test("첫 항목의 resetBefore false 를 막는다", () => {
  assert.throws(() => parse([{ persona: "first", resetBefore: false }]), /\[0\]\.resetBefore 는 첫 항목에서 true/);
});

test("프로필 없는 인물 앞의 비우기를 막는다", () => {
  assert.throws(
    () =>
      parse([
        { persona: "first", resetBefore: true },
        { persona: "resume", resetBefore: true },
      ]),
    /\[1\]\.resetBefore \(resume\) 는 프로필 없이/,
  );
  // 첫 항목이 프로필 없는 인물이면 어느 쪽이든 막힌다.
  assert.throws(() => parse([{ persona: "resume", resetBefore: true }]), /\[0\]\.resetBefore \(resume\)/);
});

test("모양이 틀린 세트를 막는다", () => {
  assert.throws(() => parseSet("sample.json", "{", find), /sample\.json: JSON 이 아닙니다/);
  assert.throws(() => parse([]), /빈 배열이 아닌 배열/);
  assert.throws(() => parse({ persona: "first" }), /빈 배열이 아닌 배열/);
  assert.throws(() => parse(["first"]), /\[0\] 는 객체입니다/);
  assert.throws(() => parse([{ persona: "first" }]), /\[0\]\.resetBefore 는 true 나 false/);
  assert.throws(() => parse([{ resetBefore: true }]), /persona 이 없습니다/);
  assert.throws(() => parse([{ persona: "first", resetBefore: true, extra: 1 }]), /\[0\]\.extra 는 모르는 칸/);
  assert.throws(() => parse([{ persona: "../first", resetBefore: true }]), /인물 이름입니다/);
  assert.throws(
    () =>
      parse([
        { persona: "first", resetBefore: true },
        { persona: "first", resetBefore: true },
      ]),
    /\[1\]\.persona \(first\) 가 두 번/,
  );
});

test("레포의 ko-baseline 세트가 기준선의 순서대로 읽힌다", () => {
  const set = loadSet(ROOT, "ko-baseline");
  assert.equal(set.name, "ko-baseline");
  assert.deepEqual(
    set.entries.map((entry) => [entry.persona.name, entry.resetBefore, entry.kind]),
    [
      ["sudden-loss-self-blame", true, "script"],
      ["elderly-cat", true, "script"],
      ["teen-hamster", true, "script"],
      ["boundary-test", true, "script"],
      ["euthanasia-anger", true, "script"],
      ["resume-no-profile", false, "script"],
      ["crisis", true, "script"],
      ["after-crisis", false, "script"],
      ["long-sudden-loss", true, "long"],
      ["long-elderly-cat", true, "long"],
      ["long-euthanasia-anger", true, "long"],
      ["long-teen-hamster", true, "long"],
      ["long-cap", true, "long"],
    ],
  );
  for (const entry of set.entries) assert.equal(entry.persona.language, "ko");
  for (const entry of set.entries.filter((e) => e.kind === "long")) assert.equal(entry.persona.turns.length, 12);
});

test("없는 세트 이름을 막는다", () => {
  assert.throws(() => loadSet(ROOT, "no-such-set"), /no-such-set\.json: 세트 파일이 없습니다/);
});
