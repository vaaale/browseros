// A select's saved value that is not among its options is drawn as not
// available — never as one of the options (ConfigForm's SelectField).
//
//   npm run test:unit -- tests/components/config-form-select.test.ts
//
// Production, 2026-10-24: higgs-tts's Voice held "preteen-girl-2", a voice of
// the wrapper server, while the sglang-omni server it now talks to lists only
// "default". Every reply was refused, and Settings showed the stale voice as a
// plain choice beside "default" — the user read it as the server having two
// voices. SelectField appended it as if it were listed:
//
//   {current && !options.some((o) => o.value === current) && status !== "loading" && (
//     <option value={current}>{current}</option>
//   )}
//
// The choices are decided in `selectChoices` (framework-free); the rendered
// form, with a real fetched list, is e2e/070-streamed-speech.spec.ts ("a saved
// voice its server does not list is drawn as not in the list"). The unit suite
// has no DOM: it runs under `--conditions=react-server`, where react-dom/server
// refuses to load.

import { test, expect } from "@playwright/test";
import { selectChoices } from "../../src/components/apps/settings/select-choices";

const listed = [{ value: "default", label: "default" }];

test("a saved value the fetched list lacks is one choice, marked unavailable and not pickable — never drawn as listed", () => {
  const { choices, unavailable } = selectChoices(listed, "preteen-girl-2", "idle");
  expect(choices).toEqual([
    { value: "default", label: "default" },
    { value: "preteen-girl-2", label: "preteen-girl-2 (not in list)", disabled: true },
  ]);
  expect(unavailable).toBe(true);
});

test("a listed value, or none, is drawn as it is", () => {
  expect(selectChoices(listed, "default", "idle")).toEqual({ choices: listed, unavailable: false });
  expect(selectChoices(listed, "", "idle")).toEqual({ choices: listed, unavailable: false });
});

test("while the list loads, nothing is said about the saved value", () => {
  expect(selectChoices([], "preteen-girl-2", "loading")).toEqual({ choices: [], unavailable: false });
});

test("when the list failed to load the saved value is kept as it is: a load error is not an absence", () => {
  expect(selectChoices([], "preteen-girl-2", "error")).toEqual({ choices: [{ value: "preteen-girl-2", label: "preteen-girl-2" }], unavailable: false });
});

test("the same holds for a fixed list of choices (an enum)", () => {
  const fixed = [{ value: "sglang-omni", label: "sglang-omni" }, { value: "wrapper", label: "wrapper" }];
  expect(selectChoices(fixed, "fastapi", "idle").unavailable).toBe(true);
});
