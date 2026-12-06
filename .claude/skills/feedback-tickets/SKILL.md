---
name: feedback-tickets
description: >
  Work a player feedback ticket written into the repo by the Discord triage.
  Use when the owner says "proceed with T-0012", "investigate T-0012.3", "work
  the feedback tickets", or pastes a T-#### id. The job is to reproduce or
  refute each issue from the recording, fix what is real, merge it into main
  and push, and record the verdict per issue in the ticket file.
---

# Player feedback tickets

Player reports arrive as files under `features/browser-play-feedback-<date>/`.
`README.md` indexes them; one file per report (`T-0012.md`).

- A **report** is one player's posting — their words, verbatim, with the
  recording they were looking at.
- Its **issues** are itemised underneath (`T-0012.1`, `T-0012.2`, …). Each is
  decided and fixed on its own.

## Proceed with a ticket

When the owner says *"proceed with T-0012"*, work the whole report. For
*"proceed with T-0012.3"*, work only that issue: read its bullet, its detail
line and any maintainer note, and ignore its siblings.

1. **Read the file first.** The "What they said" section is verbatim; that is the
   evidence, not the summary in the heading.
2. **Load the recording** named at the top (id like `5txd9vj8ap`) with the
   `replay-forensics` skill and go to the timestamp the player gave.
3. **Sort each issue into one bucket**, with evidence:
   - *not in the data* — the recorder never captured it;
   - *in the data, not drawn* — a viewer defect, fixable here;
   - *drawn fine* — the report is mistaken, say so plainly and show the frame.
4. **Fix only what reproduces**, on a branch `fix/<issue-id>`, one issue per
   branch (a worktree, so the main checkout's other sessions are untouched).
   Once the fix is verified (`./scripts/verify.sh`, with any failure shown to
   fail the same without it), merge the branch into `main` in the main
   checkout and `git push origin main`, without asking. Never force-push, and
   never stage or commit another session's uncommitted files.
5. **Record the verdict** at the bottom of the ticket file, under a new
   `## Findings` heading — one line per issue: bucket, evidence
   (`file:line`, timestamp), and commit if fixed. Append; do not rewrite the
   player's text or the issue list.
6. **Only ask the player** when a fact is genuinely theirs (what they saw, which
   side, which build) and the repo cannot answer it. Put those under
   `## Questions`, at most three, each saying what was already ruled out.

## Update the published child

A running investigation may have opened its ticket file before the owner published or split the issues.
Read the latest child list from the parent with `python3 ../bf42-feedback/bf42_feedback.py show <parent-id>`.
For each child you investigate, run `python3 ../bf42-feedback/bf42_feedback.py show <child-id>` and take the
public ID from its publication receipt. Check its symptom and current status with
`python3 ../bfstats-unreal/tools/bf1942-unreal/issues.py show <public-id>`. Merged observations can have
separate cards. Keep findings for children without their own published card in the ticket file.

Use the same tracker helper for each verified result. Use `note <public-id> --note "..."` for a finding,
`stage <public-id> --note "..."` for a verified game fix awaiting release, and
`close <public-id> --version <shipped-version>` once that fix ships. Preserve existing relevant maintainer
notes and read back the row after each change. Public wording describes the symptom, verified finding and
release timing. Keep private notes, player details, logs and report text in the handoff. Check an
already-fixed report against the fix commit and the version the player can download.

## Rules

- Report what was observed. Never restate a player's diagnosis as a finding.
- Name the bucket. "Couldn't reproduce" without evidence is not a result.
- A fix is only claimed with the check that proves it — the frame, the test, the
  bake output. A wrong "fixed" costs more than silence.
- If two issues turn out to be the same defect, fix it once and say so on both.
- Leave the ticket file in the working tree for the owner to read; do not commit
  it with the fix unless asked.
