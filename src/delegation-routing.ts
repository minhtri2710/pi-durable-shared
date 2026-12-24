/** The one guideline every delegation tool (orchestrator_plan, teamwork_workflow, run_workflow, swarm) gives for choosing among them; Pi shows identical guidelines once. */
export const DELEGATION_ROUTING =
  "Pick the delegation tool by the shape of the work: none when you can make and verify the change yourself in a" +
    " few steps (plan mode's own rule comes first); orchestrator_plan for one change with ordered steps and checks, run by one executor;" +
    " teamwork_workflow for 1-8 tasks that each finish and report back once (single, parallel or chain), followed up" +
    " with teamwork_send; run_workflow for many agent steps (fan-out over a list, pipelines) whose results code" +
    " combines and validates; swarm for workers that keep running and talk over several rounds, signalled by a" +
    " verifier sending fix requests back to builders round after round, slices that must agree on a shared interface" +
    " while they work, or work that spans many turns while the user watches the board and steers through you. These signals decide" +
    " only about starting a swarm: without them start none, but give an existing swarm further work of its kind. Each accepts a level (easy, medium or hard) for the work's" +
    " difficulty when the user configured levels.";
