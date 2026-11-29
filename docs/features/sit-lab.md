# Sit lab

A dev-only harness for comparing ways of correcting a bad sitting pose (body sunk into the seat, feet through the chair front). It lives in `app/renderer/src/sit-lab/` (page `app/renderer/sit-lab.html`, served by `vite dev`, not part of the production build) and `experiments/sit-lab/` (Node driver, runbook, plans).

- The page builds the real room controller, physics, contact solver and joint limits, plans the sit with `planAction`, and steps frames at a fixed 1/30 s. `window.sitLab` has `load(spec)`, `runTrial(trial)`, `capture(view)` and `methods()`.
- Ten methods (`src/sit-lab/methods/`) each plan and/or correct a motion. They read the seat only through `Destination` (surface height, front edge, facing, foot floor), derived from the plan's seat geometry, so they are not sofa-specific.
- Metrics (`metrics.ts`) are pure and unit-tested; the pass criteria are in `PASS_LIMITS`.
- The motion service accepts a per-request `seed` (`services/motion/API.md`) and allows requests from localhost pages (CORS) so the page can call it directly.
- `ContactBody.capsulesNow` exists for the lab's measurements.

Run it with `experiments/sit-lab/RUNBOOK.md`.

## Results (410 trials, real ARDY)

Design doc: https://claude.ai/artifact/X5FWHyDKnT2P2LBb6jsQYF

- The knee and ankle `joint` targets the app used to send for a sit were followed only to about 15 cm, made ARDY turn the feet about 180 degrees (toes 120 to 170 degrees, sometimes the head) and caused most elbow twists. They are gone from `planSit`. Without them ARDY sinks the pelvis and folds the shins into the seat base (about 0.27 m end penetration).
- Only pose optimisation fixed that: end furniture penetration 0.054 m (armchair) and 0.072 m (sofa), feet in front of the seat 9 of 9, about 5 to 6 degrees mean shape change, best vision scores, and it looks natural. The old seat fit plus contact shift left 0.24 to 0.27 m.
- That solve is now the app's landing step (`rooms/seat-pose-solve.ts`, see the sitting section of [3d-rooms.md](3d-rooms.md)). The lab's `baseline` method runs the app pipeline, so it shows the solve; the report of each baseline trial carries the solve's trace snapshot. `poseOptimise` calls the same solve with its weights and blend as parameters. The shared pose maths, rig, measurement and destination code live in `rooms/` and the lab imports them, never the reverse.
- Lab runner: a start outside the room shell is an error for that trial only; the sofa three-quarter camera takes the side with a clear line to the legs (coffee table).
