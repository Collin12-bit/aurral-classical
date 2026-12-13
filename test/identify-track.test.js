// identifyTrack when MusicBrainz has no work for a WORK ID tag, or doesn't answer.
import assert from "node:assert/strict";
import test from "node:test";
import { identifyTrack } from "../src/model/runtime.js";

const ctxWith = (lastResult) => ({
  mb: {
    lastResult: "ok",
    async get() {
      this.lastResult = lastResult;
      return null;
    },
  },
  resolver: { resolve: async () => null },
});

test("identifyTrack: a work MusicBrainz no longer has is no match", async () => {
  const hints = { workId: "00000000-0000-0000-0000-000000000000", title: "Sextet: IV. Allegro vivace", composer: ["Felix Mendelssohn"] };
  assert.equal(await identifyTrack(ctxWith("missing"), hints), null);
});

test("identifyTrack: a work MusicBrainz didn't answer for is tried again later", async () => {
  const hints = { workId: "00000000-0000-0000-0000-000000000000", title: "Sextet: IV. Allegro vivace", composer: ["Felix Mendelssohn"] };
  await assert.rejects(identifyTrack(ctxWith("failed"), hints), /didn't answer/);
});
