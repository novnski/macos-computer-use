import type { FrameTree } from "./rust-browser-frame-types";

/**
 * Adds out-of-process frames, reported by their own targets, to the tab's frame tree. A subtree is
 * grafted at its node when the tab's tree lists that frame (filling only missing fields), otherwise
 * under its parent frame. Without this a cross-site frame could not be selected by name, URL or
 * owner. Subtrees whose parent is not (yet) known are retried until nothing more can be placed.
 */
export function graftFrameTrees(tree: FrameTree, subtrees: FrameTree[]) {
  const find = (id: string) => {
    const queue = [tree];
    while (queue.length) {
      const current = queue.pop();
      if (current?.frame.id === id) return current;
      queue.push(...(current?.childFrames ?? []));
    }
    return undefined;
  };
  const pending = subtrees.filter((subtree) => subtree?.frame?.id);
  for (let grafted = true; grafted && pending.length; ) {
    grafted = false;
    for (const subtree of [...pending]) {
      const own = find(subtree.frame.id);
      const parent =
        own || !subtree.frame.parentId
          ? undefined
          : find(subtree.frame.parentId);
      if (own) {
        own.frame = { ...subtree.frame, ...own.frame };
        own.childFrames = subtree.childFrames;
      } else if (parent)
        parent.childFrames = [...(parent.childFrames ?? []), subtree];
      else continue;
      pending.splice(pending.indexOf(subtree), 1);
      grafted = true;
    }
  }
}
