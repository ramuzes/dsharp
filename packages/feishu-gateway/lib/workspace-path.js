// lib/workspace-path.js
/**
 * A workspace's main directory on DSH 0.4+.
 *
 * `Workspace.path` was removed in 0.4.0-alpha.1: a workspace owns an
 * environment — an ordered list of `{ kind: 'dir', path }` resources — and its
 * new Sessions start in the main directory of its default environment
 * (docs/upgrade-guide/v0.4.0-alpha.1/workspace-environment;
 * packages/workspace/workspace/src/types.ts `Workspace.defaultEnvironmentId`,
 * environments.ts `mainDirectory`). Reading `ws.path` on 0.4.x yields
 * `undefined`, which the JSON store drops, and the next boot then refuses the
 * record when the domain parses every stored one (storage-domain/src/index.ts
 * `valueSchema.parse(raw)`) — the 2026-12-31 boot failure of 0.2.4.
 */

/**
 * The directory a new Session of this workspace starts in.
 * @param {{ environments: { mainDirectory(id: string): string } }} registry - The host's workspace registry.
 * @param {{ defaultEnvironmentId: string }} workspace - A workspace the registry lists.
 * @returns {string} Absolute main directory.
 */
export function workspaceMainDirectory(registry, workspace) {
  return registry.environments.mainDirectory(workspace.defaultEnvironmentId)
}

/**
 * The router's `pathOf` over a workspace registry: the main directory of the
 * workspace a binding names, or undefined when that workspace is gone (the
 * record then keeps its shape; the status card omits the path).
 * @param {{ list(): { id: string, defaultEnvironmentId: string }[], environments: { mainDirectory(id: string): string } }} registry
 * @returns {(workspaceId: string) => string | undefined}
 */
export function bindingPathOf(registry) {
  return (workspaceId) => {
    const workspace = registry.list().find(w => w.id === workspaceId)
    return workspace === undefined ? undefined : workspaceMainDirectory(registry, workspace)
  }
}
