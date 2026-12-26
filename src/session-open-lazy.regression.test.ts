import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

// Source-structure regression guard for first-open latency: the sessions tab
// must not pull the whole chat barrel into first paint, and the heavy native
// pickers/clipboard must load on first use instead of at session-screen
// module load. Deliberately no router.prefetch here: in expo-router 6 it
// PRELOADs and mounts a hidden route instance, which leaks side effects.

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (rel: string) => readFileSync(path.join(here, rel), "utf8")

test("sessions tab imports only the directory components, not the chat barrel", () => {
  const index = read("../app/(tabs)/index.tsx")
  assert.doesNotMatch(index, /from "\.\.\/\.\.\/src\/components\/chat"/, "the barrel drags the full chat/markdown stack into the list tab")
  assert.match(index, /from "\.\.\/\.\.\/src\/components\/chat\/DirectorySwitcher"/)
  assert.match(index, /from "\.\.\/\.\.\/src\/components\/chat\/DirectoryBrowserSheet"/)
})

test("session screen avoids the chat barrel and loads heavy modules on demand", () => {
  const screen = read("../app/session/[id].tsx")
  assert.doesNotMatch(screen, /from "\.\.\/\.\.\/src\/components\/chat"/, "the session screen must import components directly")
  for (const mod of ["expo-image-picker", "expo-image-manipulator", "expo-clipboard"]) {
    assert.doesNotMatch(
      screen,
      new RegExp(`^import (?!type\\b)[^\\n]*from "${mod}"`, "m"),
      `${mod} must not be imported eagerly`,
    )
  }
  const picker = screen.indexOf('const ImagePicker = require("expo-image-picker")')
  assert.ok(picker > screen.indexOf("const pickFromLibrary"), "the picker loads inside the handler, not at module load")
  const manipulator = screen.indexOf('const ImageManipulator = require("expo-image-manipulator")')
  assert.ok(manipulator > screen.indexOf("async function toJpeg"), "the image manipulator loads inside the handler")
})

test("demo screen also avoids the chat barrel", () => {
  const demo = read("../app/demo.tsx")
  assert.doesNotMatch(demo, /from "\.\.\/src\/components\/chat"/, "demo must import components directly too")
})
