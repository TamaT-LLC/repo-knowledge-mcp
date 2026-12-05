import { describe, expect, it } from "vitest";

import {
  assignEpisodes,
  characterTrigrams,
  clusterIdFor,
  clusteringCandidates,
  EpisodesFileRecordSchema,
  episodeId,
  isDistillableUtterance,
  jaccard,
  joinNewEpisodes,
  normalizeForSimilarity,
  SIMILARITY_THRESHOLD,
  type EpisodeRecord,
} from "../src/conversation-clustering.js";
import type { UtteranceRecord } from "../src/conversation-records.js";
import { at, utterance } from "./helpers/conversation-fixtures.js";

const ASK = "テストを必ず先に書いてから実装してください";
const PARAPHRASE = "テストを必ず先に書いてから直してください";
const OTHER = "コミットメッセージは英語で書くこと";

function candidates(...records: UtteranceRecord[]) {
  return new Map(records.map((record) => [record.utterance_id, record]));
}

describe("distillable utterances", () => {
  it.each<[string, Partial<UtteranceRecord>, boolean]>([
    ["high", { human_confidence: "high" }, true],
    [
      "medium from the SDK allowlist only",
      { human_confidence: "medium", human_reasons: ["H-SDK-ALLOWLISTED"] },
      true,
    ],
    [
      "medium for another reason",
      { human_confidence: "medium", human_reasons: ["H-DELEGATION"] },
      false,
    ],
    [
      "medium for the allowlist and another reason",
      {
        human_confidence: "medium",
        human_reasons: ["H-SDK-ALLOWLISTED", "H-FAST-LONG"],
      },
      false,
    ],
    [
      "low",
      { human_confidence: "low", human_reasons: ["H-SDK-ALLOWLISTED"] },
      false,
    ],
  ])("%s → %s", (_name, change, expected) => {
    expect(isDistillableUtterance(utterance(change))).toBe(expected);
  });

  it("leave out the history copy a transcript copy superseded", () => {
    const history = utterance({ source_origin: "history" });
    const transcript = utterance();
    const map = clusteringCandidates([
      history,
      transcript,
      {
        type: "superseded",
        superseded_by: transcript.utterance_id,
        utterance_id: history.utterance_id,
      },
      {
        type: "expired",
        project: { name_with_owner: null, path_prefix_hmacs: [] },
        session_id: "s",
        source: "codex",
        timestamp: at(0),
        utterance_id: utterance().utterance_id,
      },
    ]);
    expect([...map.keys()]).toEqual([transcript.utterance_id]);
  });
});

describe("similarity", () => {
  it("normalizes width, case, code, URLs, paths, and placeholders away", () => {
    expect(
      normalizeForSimilarity(
        "ＡＢＣ `npm test` を https://example.com/x と ~/work/app/src と src/a/b.ts で password=[REDACTED] ```\nrm -rf\n```",
      ),
    ).toBe("abc を と と で password=");
  });

  it("uses character 3-grams by code point", () => {
    expect([...characterTrigrams("あいうえ")]).toEqual(["あいう", "いうえ"]);
    expect(characterTrigrams("ab").size).toBe(0);
  });

  it.each<[string, string[], string[], number]>([
    ["identical", ["abc"], ["abc"], 1],
    ["disjoint", ["abc"], ["xyz"], 0],
    ["both empty", [], [], 0],
    ["one empty", ["abc"], [], 0],
    ["half", ["abc", "bcd"], ["abc", "xyz"], 1 / 3],
  ])("Jaccard of %s sets", (_name, left, right, expected) => {
    expect(jaccard(new Set(left), new Set(right))).toBeCloseTo(expected, 12);
  });
});

describe("episode joining", () => {
  it.each<[string, number, number]>([
    ["exactly 10 minutes apart", 10, 1],
    ["just over 10 minutes apart", 10 + 1 / 60_000, 2],
  ])("joins utterances %s into %s episode(s)", (_name, gap, count) => {
    const first = utterance({ timestamp: at(0) });
    const second = utterance({ timestamp: at(gap) });
    expect(joinNewEpisodes(candidates(first, second), new Set())).toHaveLength(
      count,
    );
  });

  it("chains gaps and keeps sessions and sources apart", () => {
    const a1 = utterance({ timestamp: at(0) });
    const a2 = utterance({ timestamp: at(9) });
    const a3 = utterance({ timestamp: at(18) });
    const otherSession = utterance({
      session_id: "session-b",
      timestamp: at(1),
    });
    const otherSource = utterance({ source: "codex", timestamp: at(2) });
    const episodes = joinNewEpisodes(
      candidates(a3, otherSession, a1, otherSource, a2),
      new Set(),
    );
    expect(episodes).toHaveLength(3);
    expect(episodes).toContainEqual(
      [a1, a2, a3].map((record) => record.utterance_id).sort(),
    );
  });

  it("never extends a stored episode", () => {
    const stored = utterance({ timestamp: at(0) });
    const late = utterance({ timestamp: at(1) });
    expect(
      joinNewEpisodes(candidates(stored, late), new Set([stored.utterance_id])),
    ).toEqual([[late.utterance_id]]);
  });
});

describe("cluster assignment", () => {
  it("is exactly at the 0.35 threshold inclusive", () => {
    // 7 shared 3-grams of 20 → 0.35 exactly.
    const left = new Set(Array.from({ length: 13 }, (_, i) => `a${String(i)}`));
    const right = new Set(
      Array.from({ length: 14 }, (_, i) => `a${String(i + 6)}`),
    );
    expect(jaccard(left, right)).toBe(SIMILARITY_THRESHOLD);
  });

  it("joins similar new episodes with union-find and names the cluster after the first", () => {
    const a = utterance({ session_id: "s1", text: ASK });
    const b = utterance({ session_id: "s2", text: PARAPHRASE });
    const c = utterance({ session_id: "s3", text: OTHER });
    const { clusters, newEpisodes } = assignEpisodes(candidates(a, b, c), []);
    expect(newEpisodes).toHaveLength(3);
    expect(clusters.size).toBe(2);
    const shared = newEpisodes.find(
      (episode) => episode.utterance_ids[0] === a.utterance_id,
    )!;
    const ids = [
      episodeId([a.utterance_id]),
      episodeId([b.utterance_id]),
    ].sort();
    expect(shared.cluster_id).toBe(clusterIdFor(ids[0]!));
    expect(clusters.get(shared.cluster_id)).toEqual(
      [a.utterance_id, b.utterance_id].sort(),
    );
    for (const episode of newEpisodes) {
      expect(EpisodesFileRecordSchema.parse(episode)).toEqual(episode);
    }
  });

  it("assigns a new episode to the most similar existing cluster without rebuilding it", () => {
    const old = utterance({ session_id: "s1", text: ASK });
    const unrelated = utterance({ session_id: "s2", text: OTHER });
    const first = assignEpisodes(candidates(old, unrelated), []);
    const late = utterance({ session_id: "s3", text: PARAPHRASE });
    const second = assignEpisodes(
      candidates(old, unrelated, late),
      first.newEpisodes,
    );
    const oldCluster = first.newEpisodes.find(
      (episode) => episode.utterance_ids[0] === old.utterance_id,
    )!.cluster_id;
    expect(second.newEpisodes).toEqual([
      expect.objectContaining({
        cluster_id: oldCluster,
        utterance_ids: [late.utterance_id],
      }),
    ]);
    expect(second.clusters.get(oldCluster)).toEqual(
      [old.utterance_id, late.utterance_id].sort(),
    );
  });

  it("keeps an unclosed code fence from hiding the next utterance of its episode", () => {
    const [fenced, plain] = [
      utterance({ session_id: "s1" }),
      utterance({ session_id: "s1" }),
    ]
      .sort((left, right) => (left.utterance_id < right.utterance_id ? -1 : 1))
      .map((record, index) => ({
        ...record,
        text: index === 0 ? "```\nnpm run build\nexit 1" : ASK,
      }));
    const other = utterance({ session_id: "s2", text: ASK });
    const { clusters } = assignEpisodes(candidates(fenced!, plain!, other), []);
    expect([...clusters.values()]).toEqual([
      [fenced!, plain!, other].map((record) => record.utterance_id).sort(),
    ]);
  });

  it("breaks a tie between existing clusters by the lower cluster ID", () => {
    const one = utterance({ session_id: "s1", text: ASK });
    const two = utterance({ session_id: "s2", text: ASK });
    const stored: EpisodeRecord[] = [
      {
        type: "episode",
        cluster_id: `cl_${"f".repeat(32)}`,
        episode_id: episodeId([one.utterance_id]),
        utterance_ids: [one.utterance_id],
      },
      {
        type: "episode",
        cluster_id: `cl_${"0".repeat(32)}`,
        episode_id: episodeId([two.utterance_id]),
        utterance_ids: [two.utterance_id],
      },
    ];
    const late = utterance({ session_id: "s3", text: ASK });
    expect(
      assignEpisodes(candidates(one, two, late), stored).newEpisodes[0]!
        .cluster_id,
    ).toBe(`cl_${"0".repeat(32)}`);
  });

  it("drops a stored episode whose members are no longer candidates", () => {
    const gone = utterance({ text: ASK });
    const stored: EpisodeRecord[] = [
      {
        type: "episode",
        cluster_id: `cl_${"1".repeat(32)}`,
        episode_id: episodeId([gone.utterance_id]),
        utterance_ids: [gone.utterance_id],
      },
    ];
    const late = utterance({ session_id: "s3", text: ASK });
    const result = assignEpisodes(candidates(late), stored);
    expect(result.clusters.has(`cl_${"1".repeat(32)}`)).toBe(false);
    expect(result.newEpisodes[0]!.cluster_id).not.toBe(`cl_${"1".repeat(32)}`);
  });

  it("M4-AC-031: gives the same episodes and clusters for the same input in any order", () => {
    const records = [
      utterance({ session_id: "s1", text: ASK }),
      utterance({ session_id: "s2", text: PARAPHRASE }),
      utterance({ session_id: "s3", text: OTHER }),
      utterance({ session_id: "s4", text: OTHER, timestamp: at(30) }),
    ];
    const forward = assignEpisodes(candidates(...records), []);
    const backward = assignEpisodes(candidates(...[...records].reverse()), []);
    expect(backward.newEpisodes).toEqual(forward.newEpisodes);
    expect([...backward.clusters]).toEqual([...forward.clusters]);
  });

  it("rejects an unknown episodes.jsonl record type", () => {
    expect(() =>
      EpisodesFileRecordSchema.parse({ type: "ClusterMerged" }),
    ).toThrow();
  });
});
