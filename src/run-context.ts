/**
 * The autopilot run this session is part of, shared between autopilot.ts (which sets it,
 * from --autopilot or /autopilot start) and team/team.ts (which keeps the team inside the
 * run's directory, so its cost counts against the run's budget). A module of its own
 * because autopilot.ts already imports team.ts.
 */
export const runContext: { dir: string | undefined } = { dir: undefined };
