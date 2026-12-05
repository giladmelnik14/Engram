# Study notebook

A weekly school-learning loop:

1. **Upload**: put the week's school files in `study/inbox/` (on github.com: Add file → Upload files), or attach them to the weekly session.
2. **Weekly run**: a scheduled Claude session uses the `school-weekly` skill (`.claude/skills/school-weekly/SKILL.md`). It reads every page of every file, lists every fact as a coverage item, writes lessons, flashcards and a quiz, checks that nothing was skipped (`node study/tools/validate.mjs`), archives the files to `study/sources/`, and republishes the app.
3. **Learn**: open the app ([Weekly Study Notebook](https://claude.ai/artifact/AZSoaqiiCVhHVk3btdCbjp)). Each week has Learn, Flashcards (spaced repetition), Quiz, Cheat sheet and Coverage tabs, plus an AI tutor on every lesson section. Progress is saved with the app, and the next run turns your mistakes into a review lesson.

Run it by hand any time by telling Claude: "Run the school-weekly skill on this week's files."
