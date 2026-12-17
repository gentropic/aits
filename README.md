# aits

**Agent in the shell.** One command gives a model a Linux machine and a task: code mode, one sandbox, and a person
who can watch, interrupt and undo. Local-first (a small model on the laptop's NPU), with a stronger model as a coach.

An *ait* is a small island in a river: cut off, with the flow going around it. That's the sandbox.

Status: **design only, no code yet** (2026-12-16). See [DESIGN.md](DESIGN.md).

Lineage: grew out of the "unharness" experiments (unkernel as an agent sandbox, rounds 1-8: code mode vs classic
tools, memory, compaction, small models, coaching). Those live in a separate lab repo; the findings that shaped the
design are summarised in DESIGN.md.
