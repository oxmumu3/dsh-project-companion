// The capsule, floating entry and native drawer must point to the exact same
// conversation. A desktop selection is independent of messaging bindings.
export function desktopRoute({sessions, workspaces, controller, cache, post}) {
  let opening;
  async function create() {
    const workspace = await workspaces?.initializeDefault?.();
    if (workspaces?.initializeDefault && !workspace?.workspaceId) return null;
    return sessions.create(workspace ? {workspaceId:workspace.workspaceId,agentPreset:'standard'} : {});
  }
  async function resolve() {
    const previous = cache.localConversation;
    if (previous) return await controller.resolve(previous);
    const restored = await controller.restore();
    if (restored) return restored;
    if (typeof sessions?.create !== 'function') return null;
    const id = await create();
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(id) || /^family[_-]/.test(id)) return null;
    const target = {sessionId:id, revision:'native:' + id};
    await controller.remember(id);
    return target;
  }
  const target = () => {
    if (!opening) opening = resolve().then(value => {
      if (value) cache.localConversation = value;
      return value;
    }).catch(() => null).finally(() => { opening = null; });
    return opening;
  };
  async function send(text, selected) {
    const id = selected?.sessionId;
    if (!id || cache.localConversation?.sessionId !== id) {
      return {ok:false,error:'主对话暂不可用，已保留草稿。'};
    }
    const result = await post('/api/project_companion/say', {desktopSessionId:id, text});
    if (!result?.ok) return {ok:false,error:result?.foregroundChanged
      ? '主对话已变化，请核对后再发送。草稿已保留。'
      : result?.error || '发送未确认，草稿已保留。'};
    if (result.sessionId !== id) return {ok:false,error:'发送结果待核对，请先查看主对话，避免重复发送。'};
    return result;
  }
  return {target, send, create};
}
