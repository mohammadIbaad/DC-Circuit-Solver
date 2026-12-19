# DC Circuit Solver
Ibaad's Lab is a browser-based electrical circuit simulator built with HTML, CSS and JavaScript, inspired by professional tools such as Proteus.
Users build circuits by dragging components onto a grid workspace and wiring them together. The library includes sources, resistors, capacitors, inductors, diodes, lamps, switches and meters.
The simulation engine uses nodal analysis, with Newton-Raphson iteration for diodes and backward Euler time-stepping for capacitors, inductors and AC sources.
It reports node voltages, branch currents and power, shows live graphs, and detects errors such as a missing ground, floating nodes or shorted sources.
The interface has voltage-coloured wires, animated current flow, light and dark themes, saved projects, undo/redo and ready-made example circuits.
