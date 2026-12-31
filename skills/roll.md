# SKILL: roll

Roll is a branching physics story, told interactively. It is a pure specification: the agent programs the runtime on each use from this text and the specbases it cites. There is no compiled roll service in the harness.

## Sources

- `wetwareorg/water` — ObjectTree mechanics. A scene is read into a TYPE 1 universe tree; `water flow TEXT GOAL` steers one control to an observation. Velocity Verlet, z up, SI units.
- `wetwareorg/tulip` — the writing engine. A frame in which a Reader and an Engine take turns and only a choice crosses between them: `traverse-tale` (branching tale over a graph), `fly-autopilot` (the book walks a heading the Reader sets), `init-director` (Sobol QMC scene dials).

## Protocol

1. **Read the scene** into a water universe. If nothing in the scene moves (no dynamic body), say so and ask for something in motion.
2. **Stage** the concept: propose a small number of stagings; the Reader picks one, or the Engine repairs a staging whose physics fails validation, feeding the validator's error back into the repair prompt.
3. **Beat**: run the universe, narrate the frame (fountain-formatted screenplay excerpt plus a chapter), and present the hinge: the Reader's choices at this beat. Track bits: choices made against total choice bits.
4. **Choose**: the Reader picks an option, steers a control (angle, speed, height, length, stiffness, mass), stops the tale, or hands the Engine a heading.
5. **Autopilot**: on a heading (a short digit string), the Engine walks the tale itself, reporting beats until the closing or until the Reader takes controls.
6. **Closing**: end with the assembled story as a markdown file and a fountain file.

## Rules

- Only the Reader chooses; the Engine narrates, validates, and repairs.
- A claim about the physics is a water simulation, never prose.
- One roll per reader at a time; a new roll within 30 s of the last is refused with the remaining cooldown.
