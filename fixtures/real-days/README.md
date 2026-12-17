# Real days

Tuning files exported from the phone go here, and the eval replays the
auto-edit on them:

```bash
cd apps/web && bun run eval -- --planner local --real
```

## Making one

On the phone, open a day in the editor, tap **Export**, then **Help tune the
auto-edit**. Rate the draft (1: unusable, 5: would post as it was), add a
note if something felt off, and tap **Make the tuning file**. Share or save
the `.json.gz` file it makes.

A file holds the day's transcript, small still frames from each clip (about
two a second, 256 px), the footage analysis, the matching model's numbers,
the draft, the cut as you left it, and your rating. It doesn't hold the
videos or your voice. A day with a few minutes of footage comes to a few MB.

## Privacy

The files show what you filmed and what you said. **This repository is
public**, so `.gitignore` keeps everything in this folder except this README
out of git. Don't force-add a file here unless the repository has been made
private first.

## What the eval reports

For each day: the planner replayed on it, the draft the phone made, and the
final cut. For each cut it reports:

- shots and their lengths
- quality of the footage on screen (0 to 1)
- seconds of poor or shaky footage
- stutters (replays plus jump cuts)
- scene changes inside shots
- clips used
- brightness change at cuts

It also shows how much of each cut matches the final one. When the phone made
the draft with the same model, the replay uses the phone's own numbers, so it
should match the phone's draft exactly. If it doesn't, the planner has changed
since.
