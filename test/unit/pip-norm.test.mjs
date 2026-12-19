// pip.js's name normalization (PEP 503), offline.
import "../helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { norm } from "../../src/core/pip.js";

test("norm lowercases and folds runs of - _ . into one -", () => {
  assert.equal(norm("Flask"), "flask");
  assert.equal(norm("scikit_learn"), "scikit-learn");
  assert.equal(norm("zope.interface"), "zope-interface");
  assert.equal(norm("Foo__Bar-.-baz"), "foo-bar-baz");
  assert.equal(norm("ruamel.yaml.clib"), "ruamel-yaml-clib");
  assert.equal(norm("typing-extensions"), norm("Typing_Extensions"));
});
