import type { rustDocumentRuntime } from "./rust-browser-dom";
import { Refusal } from "./rust-browser-policy";
import type { Reply } from "./rust-browser-types";

type Runtime = Awaited<ReturnType<typeof rustDocumentRuntime>>;
type Point = { x: number; y: number };
// Resolve each visible frame owner from the actual hit/active element before dispatch. A DOM
// frame's URL and isolated-world policy are rechecked by child() at every descent.
export async function guardRustPoint(
  runtime: Runtime,
  point?: Point,
  depth = 0,
): Promise<Reply> {
  if (depth > 12) throw new Refusal("frame_depth_limit");
  const guard = await runtime.run("guard", point ? { point } : {});
  if (!guard.ok || !guard.data?.frameElement)
    return guard.ok
      ? {
          ...guard,
          data: {
            ...guard.data,
            frames: [runtime.frame.id],
            frameId: runtime.frame.id,
            point,
          },
        }
      : guard;
  for (const child of runtime.children) {
    const owner = await runtime.send("DOM.getFrameOwner", {
      frameId: child.frame.id,
    });
    const resolved = await runtime.send("DOM.resolveNode", {
      backendNodeId: owner.backendNodeId,
      executionContextId: runtime.world.context,
    });
    const objectId = (resolved.object as { objectId?: string })?.objectId;
    if (!objectId) continue;
    try {
      const response = await runtime.send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: `function(point){let hit=point?document.elementFromPoint(point.x,point.y):document.activeElement;while(hit?.shadowRoot){const inner=point?hit.shadowRoot.elementFromPoint(point.x,point.y):hit.shadowRoot.activeElement;if(!inner||inner===hit)break;hit=inner;}if(hit!==this)return null;const rect=this.getBoundingClientRect(),style=getComputedStyle(this);return {x:rect.x+this.clientLeft,y:rect.y+this.clientTop,valid:style.transform==='none'&&Math.abs(rect.width-this.offsetWidth)<1&&Math.abs(rect.height-this.offsetHeight)<1};}`,
        arguments: [{ value: point ?? null }],
        returnByValue: true,
      });
      const model = (
        response.result as { value?: { x: number; y: number; valid: boolean } }
      )?.value;
      if (!model) continue;
      if (!model.valid) throw new Refusal("frame_transform_unavailable");
      const result = await guardRustPoint(
        await runtime.child(child.frame.id),
        point ? { x: point.x - model.x, y: point.y - model.y } : undefined,
        depth + 1,
      );
      return result.ok
        ? {
            ...result,
            data: {
              ...result.data,
              frames: [
                runtime.frame.id,
                ...((result.data?.frames as string[]) ?? []),
              ],
            },
          }
        : result;
    } finally {
      await runtime.send("Runtime.releaseObject", { objectId }).catch(() => {});
    }
  }
  throw new Refusal("frame_not_found");
}
