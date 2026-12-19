import assert from "node:assert/strict"
import test from "node:test"
import { holidaySeason, newYear, showingTheme, switchState, themeOn } from "./holiday.ts"

test("Christmas runs December 1 to 25 and New Year on January 1 and 2, by local date", () => {
  assert.equal(holidaySeason(new Date(2026, 10, 30, 23, 59)), null)
  assert.equal(holidaySeason(new Date(2026, 11, 1, 0, 0)), "christmas")
  assert.equal(holidaySeason(new Date(2026, 11, 25)), "christmas")
  assert.equal(holidaySeason(new Date(2026, 11, 25, 23, 59)), "christmas")
  assert.equal(holidaySeason(new Date(2026, 11, 26)), null)
  assert.equal(holidaySeason(new Date(2027, 0, 1, 0, 0)), "new_year")
  assert.equal(holidaySeason(new Date(2027, 0, 2, 23, 59)), "new_year")
  assert.equal(holidaySeason(new Date(2027, 0, 3, 0, 0)), null)
  assert.equal(holidaySeason(new Date(2027, 6, 1)), null)
  assert.equal(newYear(new Date(2027, 0, 1)), 2027)
})

test("a switch with a value is followed all year; with none, its season decides", () => {
  const july = new Date(2027, 6, 4)
  const dec = new Date(2026, 11, 10)
  const jan = new Date(2027, 0, 1)
  assert.equal(switchState(undefined), null)
  assert.equal(switchState(null), null)
  assert.equal(switchState("enabled"), true)
  assert.equal(switchState("disabled"), false)
  assert.equal(switchState(false), false)
  assert.equal(themeOn("christmas", null, dec), true)
  assert.equal(themeOn("christmas", null, july), false)
  assert.equal(themeOn("christmas", "enabled", july), true, "Christmas in July")
  assert.equal(themeOn("new_year", "disabled", jan), false)
  assert.equal(showingTheme({ christmas: "disabled", new_year: null }, jan, null), "new_year",
    "turning Christmas off leaves New Year")
  assert.equal(showingTheme({ christmas: null, new_year: null }, july, null), null)
  assert.equal(showingTheme({ christmas: "enabled", new_year: null }, july, null), "christmas")
  assert.equal(showingTheme({ christmas: "enabled", new_year: "enabled" }, jan, null), "new_year", "the date's theme first")
  assert.equal(showingTheme({ christmas: null, new_year: "disabled" }, july, "new-year"), "new_year", "the preview link")
})
