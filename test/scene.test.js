import test from "node:test";
import assert from "node:assert/strict";

import {
  namePermutationForTableName,
  namePermutationFrom,
  sceneIndexForTableName,
  sceneNameFromPermutation,
} from "../client/build/names.js";
import { sceneUrlFromPermutation } from "../client/build/environment.js";

test("a generated table name selects its exact GitHub scene", () => {
  const permutation = namePermutationForTableName("chilly attic");
  assert.equal(sceneNameFromPermutation(permutation), "chilly_attic.webp");
  assert.equal(
    sceneUrlFromPermutation(permutation),
    "https://media.githubusercontent.com/media/fartwhif/chess-scenes/main/images_small/chilly_attic.webp",
  );
});

test("all 10000 generated names select their own scene", () => {
  const scenes = new Set();
  for (let adjective = 0; adjective < 100; adjective++) {
    for (let place = 0; place < 100; place++) {
      const permutation = namePermutationFrom(new Uint8Array([0, adjective, 0, place]));
      const index = adjective * 100 + place;
      assert.equal(sceneIndexForTableName(permutation.name), index);
      assert.equal(sceneNameFromPermutation(permutation), `${permutation.name.replaceAll(" ", "_")}.webp`);
      scenes.add(sceneNameFromPermutation(permutation));
    }
  }
  assert.equal(scenes.size, 10_000);
});

test("empty and default table names use deterministic character sums", () => {
  const expected = [..."Table"].reduce((sum, character) => sum + character.charCodeAt(0), 0) % 10_000;
  assert.equal(sceneIndexForTableName(""), 0);
  assert.equal(sceneIndexForTableName("   "), 0);
  assert.equal(sceneIndexForTableName("Table"), expected);
});

test("unknown table names use the character sum modulo 10000", () => {
  const name = "my custom table";
  const expected = [...name].reduce((sum, character) => sum + character.charCodeAt(0), 0) % 10_000;
  assert.equal(sceneIndexForTableName(name), expected);
  assert.equal(sceneIndexForTableName(name), sceneIndexForTableName(name));
});
