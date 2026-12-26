# pi-lite-compact

Pi's native compaction, but summarized by a model you choose.

- **Custom summary model.** On `session_before_compact` it calls pi's own exported `compact()` with your model. You keep pi's prompt, cut point, split-turn handling and iterative previous summary.
- **Fallback models.** `model` can be a list. If a model is missing, its auth fails, the call errors (for example because its context is too small) or it takes longer than `timeoutSeconds`, the next one is tried.
- **Native fallback.** When every model has failed, the hook returns nothing and pi compacts natively with the session model.
- **Optional: no model at all.** With `anchors`, sessions that left enough checkpoints are compacted from those, instantly and for free. See [Anchors](#anchors).
- **Optional early trigger.** With `thresholdPercent`, it requests a compaction when an idle session's context reaches that percentage.
- **Summaries stay small.** Pi's prompt preserves everything, so long sessions carry an ever longer summary. The model is asked to stay under about 24,000 characters: finished work shrinks to one line per topic, while open work, your standing instructions and decisions in force are kept. This is a request, so some summaries come out longer, and old detail can be lost. The summary ends with a command that searches the earlier ones in the session file.
- **Checked commit hashes.** Models sometimes miscopy a hash, and later summaries repeat it. Every hash is looked up in the session: a miscopied one is corrected from its first 7 characters, or marked with `[check: ...]` when nothing matches. Full 40-character hashes are shortened to 8. No model is called for this.
- **Short file lists.** Only files touched since the last compaction, at most 40 modified and 10 read, without `/tmp`. The entry's `details` hold the full lists of that compaction.

Three small files, no runtime dependencies.

## Install

```bash
pi install npm:@ersintarhan/pi-lite-compact
# or: pi install git:github.com/ersintarhan/pi-lite-compact
```

## Config

Create `~/.pi/agent/lite-compact.json`. It is re-read on every event, so no reload is needed:

```json
{
  "model": "minimax/MiniMax-M3",
  "thresholdPercent": 60
}
```

With fallbacks:

```json
{
  "model": ["minimax/MiniMax-M3", "openrouter/qwen/qwen3"]
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `model` | unset: native compaction untouched | `provider/modelId` that writes the summary, or a list of them tried in order. Model ids may contain `/`. |
| `thresholdPercent` | unset: pi's own trigger only | Compact after the agent settles once context is at or above this percentage of the window. |
| `timeoutSeconds` | `600` | Time limit per model. Large contexts can legitimately take 5 minutes. Pi's native fallback is not limited. |
| `anchors` | `false` | Build the summary from the session's anchors when they cover it. |

The keep/reserve budgets are still controlled by pi's `compaction` settings (`keepRecentTokens`, `reserveTokens`, `modelOverrides`). `keepRecentTokens` (pi's default: 20,000) comes on top of the summary, so lower it for a smaller context after compaction.

`thresholdPercent` works even when `compaction.enabled` is `false`. It requests the same compaction that `/compact` does. `/compact [instructions]` also uses the configured model.

## Anchors

An anchor is a checkpoint the model writes while it works, with the `context` tool of [pi-toolkit](https://github.com/ersintarhan/pi-toolkit). With `"anchors": true`, compaction appends the new anchors and your messages to the previous summary word for word. No model is called, and old checkpoints are not summarized over and over. The last 10 anchors stay whole; older ones shrink to a name, an ID and one line, which keeps the context small. `recall` with that ID reads them in full (pi-toolkit 0.20 or later).

The configured models (then pi's native compaction) still write the summary when:

- there are fewer than 3 anchors since the last compaction,
- more than `keepRecentTokens` of work after the last anchor would be lost,
- the summary would still exceed 40,000 characters, or a fifth of the context. The model then condenses it,
- you ran `/compact` with instructions.

What no anchor mentions is not in the summary. It stays in the session file.

## Development

```bash
bun install
bun run check   # tsc + bun test
```
