// Things handed in by the server shell (npm packages can't be imported from here directly,
// because this folder may live outside the install).
export let Vec3 = null;
export let goals = null;
export let Movements = null;
export let shellLog = () => {};
export let getBot = () => null;
export let registry = null; // the shell's tool registry (name -> { run })

export function setDeps(ctx) {
  Vec3 = ctx.deps.Vec3;
  const pf = ctx.deps.pathfinder;
  goals = pf.goals;
  Movements = pf.Movements;
  shellLog = ctx.log ?? (() => {});
  getBot = ctx.getBot ?? (() => null);
  registry = ctx.registry ?? null;
}
