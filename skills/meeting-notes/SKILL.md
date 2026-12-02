---
name: meeting-notes
description: Turn a meeting transcript or rough notes (any language, including Chinese and Japanese) into concise minutes with decisions, action items with owners and dates, and open questions. Use when asked to summarize a meeting, call, or discussion.
tags: [writing, summary, meetings, 会议纪要, 議事録]
version: "1.0"
---
# Meeting notes / 会议纪要 / 議事録

Write the minutes in the language the user asked for (default: the transcript's
language). Keep names exactly as written.

## Structure
1. **Header** — title, date, attendees (if known).
2. **TL;DR** — 2–3 bullets: what was decided and what happens next.
3. **Decisions** — numbered; each with the reason if it was stated.
4. **Action items** — table: owner · task · due date · status. Only items someone
   actually agreed to; "someone should…" goes to open questions.
5. **Open questions / risks** — unresolved points and who will follow up.
6. **Details** (optional) — brief notes per agenda topic.

## Rules
- Attribute decisions and actions to people only when the transcript supports it.
- Convert relative dates ("next Friday") to absolute dates when the meeting date
  is known; otherwise keep them relative and flag them.
- Remove small talk, repetition and filler; keep numbers, names and commitments.
- For bilingual meetings, keep technical terms in their original language.
