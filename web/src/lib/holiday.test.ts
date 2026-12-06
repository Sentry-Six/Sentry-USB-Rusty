import assert from "node:assert/strict"
import test from "node:test"
import { holidayPrefOn, inHolidayWindow } from "./holiday.ts"

test("the holiday window runs from December 1 to January 1, by local date", () => {
  assert.equal(inHolidayWindow(new Date(2026, 10, 30, 23, 59)), false)
  assert.equal(inHolidayWindow(new Date(2026, 11, 1, 0, 0)), true)
  assert.equal(inHolidayWindow(new Date(2026, 11, 25)), true)
  assert.equal(inHolidayWindow(new Date(2026, 11, 31, 23, 59)), true)
  assert.equal(inHolidayWindow(new Date(2027, 0, 1, 23, 59)), true)
  assert.equal(inHolidayWindow(new Date(2027, 0, 2, 0, 0)), false)
  assert.equal(inHolidayWindow(new Date(2027, 6, 1)), false)
})

test("the theme is on unless switched off", () => {
  assert.equal(holidayPrefOn(undefined), true)
  assert.equal(holidayPrefOn(null), true)
  assert.equal(holidayPrefOn("enabled"), true)
  assert.equal(holidayPrefOn("disabled"), false)
  assert.equal(holidayPrefOn(false), false)
})
