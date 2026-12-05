#!/usr/bin/env node
// Validates every week in study/app/weeks/*.json and rebuilds study/app/weeks/index.json.
// The key check is COVERAGE: every item inventoried from the sources must be taught in a
// lesson section AND practised by at least one flashcard or quiz question.
// Usage: node study/tools/validate.mjs   (exit code 1 on any error)
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "app", "weeks");
const errors = [];
const warn = [];
const index = [];

for (const file of readdirSync(dir).filter((f) => f.endsWith(".json") && f !== "index.json").sort()) {
  const where = (m) => errors.push(`${file}: ${m}`);
  let w;
  try { w = JSON.parse(readFileSync(join(dir, file), "utf8")); } catch (e) { where(`not valid JSON (${e.message})`); continue; }

  for (const k of ["id", "title", "dateAdded", "sources", "coverage", "lessons", "flashcards", "quiz"]) if (w[k] == null) where(`missing "${k}"`);
  if (w.id && file !== `${w.id}.json`) where(`file name must be ${w.id}.json`);
  if (w.id && !/^[a-z0-9-]+$/.test(w.id)) where(`id must be lowercase letters, digits and hyphens (used in the page's #links)`);
  const arr = (k) => (Array.isArray(w[k]) ? w[k] : []);

  const ids = new Set();
  const uniq = (id, what) => { if (!id) where(`${what} without id`); else if (ids.has(id)) where(`duplicate id ${id}`); else ids.add(id); };
  const srcIds = new Set(arr("sources").map((s) => s.id));
  arr("sources").forEach((s) => { uniq(s.id, "source"); if (!s.name) where(`source ${s.id} has no name`); });

  const cov = new Map();
  arr("coverage").forEach((c) => {
    uniq(c.id, "coverage item");
    if (!c.item) where(`coverage ${c.id} has no item text`);
    if (!srcIds.has(c.source)) where(`coverage ${c.id} cites unknown source ${c.source}`);
    cov.set(c.id, { taught: 0, practised: 0 });
  });
  const mark = (list, field, owner) => (list || []).forEach((id) => {
    if (!cov.has(id)) where(`${owner} covers unknown coverage id ${id}`); else cov.get(id)[field]++;
  });

  arr("lessons").forEach((l) => {
    uniq(l.id, "lesson");
    if (!l.title) where(`lesson ${l.id} has no title`);
    if (!Array.isArray(l.sections) || !l.sections.length) where(`lesson ${l.id} has no sections`);
    (l.sections || []).forEach((s, i) => {
      if (!s.heading || !s.body) where(`lesson ${l.id} section ${i + 1} needs heading and body`);
      if (!s.covers?.length) warn.push(`${file}: lesson ${l.id} section ${i + 1} covers nothing`);
      mark(s.covers, "taught", `lesson ${l.id} section ${i + 1}`);
      if (s.check && (!s.check.q || !s.check.a)) where(`lesson ${l.id} section ${i + 1} check needs q and a`);
    });
  });
  arr("flashcards").forEach((f) => { uniq(f.id, "flashcard"); if (!f.front || !f.back) where(`flashcard ${f.id} needs front and back`); mark(f.covers, "practised", `flashcard ${f.id}`); });
  arr("quiz").forEach((q) => {
    uniq(q.id, "quiz question");
    if (!q.q || !q.explain) where(`quiz ${q.id} needs q and explain`);
    if (q.type === "mcq") {
      if (!Array.isArray(q.options) || q.options.length < 2) where(`quiz ${q.id} needs options`);
      else if (!Number.isInteger(q.answer) || q.answer < 0 || q.answer >= q.options.length) where(`quiz ${q.id} answer must be an option index`);
    } else if (q.type === "short") { if (!q.answer) where(`quiz ${q.id} needs a model answer`); }
    else where(`quiz ${q.id} type must be mcq or short`);
    mark(q.covers, "practised", `quiz ${q.id}`);
  });

  for (const [id, n] of cov) {
    if (!n.taught) where(`coverage ${id} is never taught in a lesson section`);
    if (!n.practised) where(`coverage ${id} has no flashcard or quiz question`);
  }
  index.push({
    id: w.id, title: w.title, dateAdded: w.dateAdded, subjects: w.subjects || [], sample: !!w.sample,
    counts: { sources: arr("sources").length, items: cov.size, lessons: arr("lessons").length, cards: arr("flashcards").length, quiz: arr("quiz").length },
  });
}

index.sort((a, b) => (a.dateAdded < b.dateAdded ? 1 : -1));
warn.forEach((m) => console.warn("warning:", m));
if (errors.length) { errors.forEach((m) => console.error("error:", m)); console.error(`\n${errors.length} error(s); index.json not written.`); process.exit(1); }
writeFileSync(join(dir, "index.json"), JSON.stringify({ weeks: index }, null, 2) + "\n");
console.log(`OK: ${index.length} week(s); ${index.reduce((n, w) => n + w.counts.items, 0)} coverage items all taught and practised. index.json written.`);
