// 대본 세트 파일(`dev-tools/chat-eval/sets/<이름>.json`)을 읽고 검증한다.
//
// 세트는 `{ persona, resetBefore }` 의 순서 있는 목록이다. `resetBefore` 는 그 인물을 돌리기 전에
// QA 계정의 세션을 모두 비우는가다. 프로필 없는 인물(재개)은 바로 앞 인물의 세션을 이어 가므로,
// 그 앞에서 비우면 이을 세션이 없어 서버가 400 을 낸다. 이런 세트는 대화를 시작하기 전에 여기서 막는다.

import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

import {
  fail,
  isObject,
  type Json,
  loadPersona,
  type Persona,
  personasDir,
  rejectUnknown,
  requiredString,
} from "./persona.ts";

/** 기준선 전사의 `kind`. 긴 대본 인물은 이름이 `long-` 으로 시작한다. */
export type ScriptKind = "script" | "long";

export type SetEntry = {
  persona: Persona;
  resetBefore: boolean;
  kind: ScriptKind;
};

export type ScriptSet = {
  /** 파일 이름(확장자 뺀 것). `--set` 으로 고르는 이름이다. */
  name: string;
  entries: SetEntry[];
};

export function kindOf(persona: Persona): ScriptKind {
  return persona.name.startsWith("long-") ? "long" : "script";
}

/**
 * 세트 파일의 글을 검증해 읽는다. `findPersona` 는 인물 이름으로 인물을 주고, 없으면 `undefined` 를 준다.
 * 하나라도 틀리면 `<파일>: <칸> <이유>` 로 던진다.
 */
export function parseSet(file: string, text: string, findPersona: (name: string) => Persona | undefined): ScriptSet {
  let raw: Json;
  try {
    raw = JSON.parse(text) as Json;
  } catch (error) {
    throw new Error(`${file}: JSON 이 아닙니다 (${(error as Error).message})`);
  }
  if (!Array.isArray(raw) || raw.length === 0) throw new Error(`${file}: 빈 배열이 아닌 배열이 아닙니다`);
  const seen = new Set<string>();
  const entries = raw.map((item, index): SetEntry => {
    const at = `[${index}]`;
    if (!isObject(item)) fail(file, at, "는 객체입니다");
    rejectUnknown(file, item, ["persona", "resetBefore"], `${at}.`);
    const name = requiredString(file, item, "persona");
    if (typeof item.resetBefore !== "boolean") fail(file, `${at}.resetBefore`, "는 true 나 false 입니다");
    const resetBefore = item.resetBefore;
    if (!/^[a-z0-9-]+$/.test(name)) fail(file, `${at}.persona`, "는 영소문자, 숫자, - 로 된 인물 이름입니다");
    const persona = findPersona(name);
    if (persona === undefined) fail(file, `${at}.persona`, `(${name}) 인물 파일이 없습니다`);
    if (seen.has(name)) fail(file, `${at}.persona`, `(${name}) 가 두 번 나옵니다(전사 파일 이름이 겹칩니다)`);
    seen.add(name);
    if (index === 0 && !resetBefore)
      fail(file, `${at}.resetBefore`, "는 첫 항목에서 true 여야 합니다(이전 실행의 세션이 남습니다)");
    if (persona.profile === null && resetBefore) {
      fail(
        file,
        `${at}.resetBefore`,
        `(${name}) 는 프로필 없이 이전 세션을 잇는 인물이라 앞에서 비울 수 없습니다(400)`,
      );
    }
    return { persona, resetBefore, kind: kindOf(persona) };
  });
  return { name: basename(file).replace(/\.json$/, ""), entries };
}

/** 레포 루트에서 세트 폴더의 경로. */
export function setsDir(root: string): string {
  return join(root, "dev-tools", "chat-eval", "sets");
}

/** 레포의 세트 하나를 이름으로 읽는다. 인물은 `personasDir(root)` 에서 찾는다. */
export function loadSet(root: string, name: string): ScriptSet {
  const path = join(setsDir(root), `${name}.json`);
  if (!existsSync(path)) throw new Error(`${name}.json: 세트 파일이 없습니다 (${setsDir(root)})`);
  const dir = personasDir(root);
  const find = (persona: string): Persona | undefined => {
    const file = join(dir, `${persona}.json`);
    return existsSync(file) ? loadPersona(file) : undefined;
  };
  return parseSet(basename(path), readFileSync(path, "utf8"), find);
}
