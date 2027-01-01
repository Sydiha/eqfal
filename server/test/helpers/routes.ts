export type RouteDef = { method: string; path: string };
/** Every route registered in the Express application. */
export function collectRoutes(app: any): RouteDef[] {
  const out: RouteDef[] = [];
  const walk = (stack: any[], prefix: string) => {
    for (const layer of stack) {
      if (layer.route) for (const m of Object.keys(layer.route.methods)) out.push({ method: m.toUpperCase(), path: `${prefix}${layer.route.path}` });
      else if (layer.handle?.stack) {
        const mount = (layer.regexp?.source ?? '').match(/^\^\\\/([^\\?(]*)/);
        walk(layer.handle.stack, prefix + (mount ? `/${mount[1]!.replace(/\\\//g, '/')}` : ''));
      }
    }
  };
  walk(app._router.stack, '');
  return out;
}
